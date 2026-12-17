import { beijingDate } from "@aihot/contracts/time";
import { sql } from "../db.ts";
import { publicationTime, type PublicationTime } from "@aihot/contracts/publication-time";
import { storedSourcePublicationTime } from "../editorial/publication-time.ts";

/** The only source-aware public projection; neither raw source bytes nor private evidence are returned. */
export function publicPublicationTime(row: {
  published_at: Date | null;
  publication_date?: string | null;
  research?: { bibliography: { publishedDate: string | null } } | null;
  source_publication_time?: unknown;
}, now = new Date()): PublicationTime {
  const original = storedSourcePublicationTime(row.source_publication_time, row.published_at);
  return publicationTime({ publishedAt: row.published_at?.toISOString() ?? null,
    publishedDate: row.publication_date ?? row.research?.bibliography.publishedDate,
    sourcePrecision: original?.precision, sourceDate: original?.date }, now);
}

/** The original source is needed to distinguish a calendar day from an instant stored at midnight. */
function sourceClockEvidence() {
  const clock = sql`source_clock.raw->'publicationTime'`;
  const value = sql`${clock}->>'value'`;
  const provedClock = sql`CASE WHEN ${clock}->>'unit' IN ('epoch_s','epoch_ms') THEN
      CASE WHEN ${value} ~ '^[+-]?(\\d{1,16}(\\.\\d{1,6})?|\\.\\d{1,6})([eE][+-]?\\d{1,2})?$' AND pg_input_is_valid(${value},'numeric') THEN
        CASE WHEN abs((${value})::numeric)<=CASE WHEN ${clock}->>'unit'='epoch_s' THEN 8640000000000 ELSE 8640000000000000 END THEN
          trunc((${value})::numeric * CASE WHEN ${clock}->>'unit'='epoch_s' THEN 1000 ELSE 1 END)=extract(epoch FROM p.published_at)*1000
          ELSE false END
        ELSE false END
      WHEN ${clock}->>'unit' IS DISTINCT FROM 'yyyymmdd'
        AND ${value} ~* '\\d{1,2}:\\d{2}(:\\d{2}(\\.\\d+)?)?\\s*(z|utc?|gmt|[ecmp][ds]t|(gmt)?[+-]([01]\\d|2[0-3])(:?[0-5]\\d)?)(\\s+\\([a-z]{2,8}\\))?$' THEN
        CASE WHEN pg_input_is_valid(${value},'timestamp with time zone') THEN (${value})::timestamptz=p.published_at ELSE false END
      ELSE false END`;
  const utc = sql`(p.published_at AT TIME ZONE 'UTC')`;
  // A zone-less calendar value cannot prove a local clock. Normalize RSS, ISO and US input
  // before comparing the stored UTC fields, independent of the PostgreSQL session time zone.
  const bare = sql`regexp_replace(regexp_replace(${value},
    '^(mon(day)?|tue(sday)?|wed(nesday)?|thu(rsday)?|fri(day)?|sat(urday)?|sun(day)?|星期[一二三四五六日天])(,\\s*|\\s+)', '', 'i'),
    '\\s+', ' ', 'g')`;
  const calendar = sql`regexp_replace(regexp_replace(regexp_replace(${bare},
    '^(\\d{4})([-/.])(\\d{1,2})\\2(\\d{1,2})', '\\1-\\3-\\4'),
    '^(\\d{1,2})/(\\d{1,2})/(\\d{4})', '\\3-\\1-\\2'),
    '^(\\d{1,2}[ -][a-z]{3,9}[ -])(\\d{2})($| )', '\\1' || CASE WHEN ${bare} ~* '^[0-9]{1,2}[ -][a-z]{3,9}[ -][0-4][0-9]($| )' THEN '20' ELSE '19' END || '\\2\\3', 'i')`;
  const wall = sql`regexp_replace(regexp_replace(${calendar}, '(^[^:]+)z$', '\\1', 'i'),
      '(\\d{2}:\\d{2}\\.\\d{3})\\d+$', '\\1')`;
  const unzoned = sql`CASE
    WHEN ${clock}->>'unit' = 'yyyymmdd' THEN
      ${value} = to_char(${utc}, 'YYYYMMDD') AND ${utc} = date_trunc('day', ${utc})
    WHEN ${clock}->>'unit' IS NULL AND ${value} ~* '^.+(\\d|\\dZ)$' THEN
      (SELECT CASE WHEN v ~* '^(\\d{4}-\\d{1,2}-\\d{1,2}|\\d{1,2}[ -][a-z]{3,9}[ -]\\d{4}|[a-z]{3,9} \\d{1,2},? \\d{4})([T ]([01]?\\d|2[0-3]):[0-5]\\d(:[0-5]\\d(\\.\\d+)?)?)?$'
          AND pg_input_is_valid(v, 'timestamp') THEN
        CASE WHEN ${clock}->>'precision' = 'day' AND ${utc}=date_trunc('day', ${utc})
          THEN v::timestamp::date=${utc}::date
          ELSE v::timestamp=${utc} END
        ELSE false END FROM (VALUES (${wall})) AS normalized(v))
    ELSE false END`;
  const matched = sql`FROM articles source_clock WHERE source_clock.id=p.article_id
    AND jsonb_typeof(${clock})='object' AND jsonb_typeof(${clock}->'value') IN ('string','number')
    AND length(${value}) BETWEEN 1 AND 200
    AND ${clock}->>'at'=to_char(${utc},'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
  return { matched, provedClock, unzoned, utc };
}

/** RSS and v1 keep their original ordering key. A verified calendar day can already be
 * today in Beijing while its UTC midnight placeholder is still ahead of the clock. */
export function publishedWindow(start: Date, now: Date) {
  const at = sql`coalesce(p.published_at, p.discovered_at)`;
  const { matched, unzoned, utc } = sourceClockEvidence();
  return sql`${at} >= ${start} AND CASE
    WHEN ${at} <= ${now} THEN true
    WHEN p.published_at IS NOT NULL AND p.discovered_at <= ${now} AND ${utc}::date <= ${beijingDate(now)}::date
      THEN EXISTS (SELECT 1 ${matched} AND (${unzoned}))
    ELSE false END`;
}

/** Opt-in reader ordering. Original clock bytes are checked before a cast or within-day sort. */
export function publicationOrderAt(now: Date) {
  const date = sql`p.research->'bibliography'->>'publishedDate'`;
  const { matched, provedClock, unzoned, utc } = sourceClockEvidence();
  const provedInstant = sql`EXISTS (SELECT 1 ${matched} AND (${provedClock}))`;
  const bySource = sql`(SELECT CASE
      WHEN ${provedClock} THEN CASE WHEN p.published_at <= ${now} THEN p.published_at END
      WHEN ${unzoned} AND ${utc}::date <= ${beijingDate(now)}::date
        THEN date_trunc('day', ${utc}) AT TIME ZONE 'Asia/Shanghai'
    END ${matched})`;
  const instantDay = sql`date_trunc('day',p.published_at AT TIME ZONE 'Asia/Shanghai') AT TIME ZONE 'Asia/Shanghai'`;
  const sourceTime = sql`coalesce(${bySource}, CASE WHEN p.published_at <= ${now} THEN ${instantDay} END)`;
  return sql`coalesce(CASE WHEN ${date} ~ '^\\d{4}-\\d{2}-\\d{2}$' AND pg_input_is_valid(${date}, 'date') THEN
    CASE WHEN ${date} <= ${beijingDate(now)} THEN
      CASE WHEN p.published_at <= ${now} AND ${date}=to_char(p.published_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD')
        THEN CASE WHEN ${provedInstant} THEN p.published_at ELSE ${instantDay} END
        ELSE (${date})::date::timestamp AT TIME ZONE 'Asia/Shanghai' END
    END END, ${sourceTime})`;
}
