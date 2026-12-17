import { sql, type Db } from "../db.ts";

const admission = "batch.admission";
const maintenance = "ops.retention";
// Ordered as in deploy/batch-worker.ts. A different sequence needs review.
const stages = [
  "publication.observe", "feedback.maintenance", "batch.recover", "sources.schedule",
  "content.sweep", "events.recover", "hot.rank", "hot.snapshot", "stories.status",
  "stories.links", "reports.catch-up", "research.backfill",
];
const minute = 60_000, hour = 60 * minute;
const limit = 640;
interface Entry {
  job: string; status: string; start_us: number; end_us: number | null;
  admitted: boolean | null; gate: string | null; next_gate: string | null;
  waiting: boolean | null; invalid: boolean;
}
function instant(value: string | null) {
  if (!value || value.length !== 24) return NaN;
  const t = Date.parse(value);
  return Number.isFinite(t) && new Date(t).toISOString() === value ? t : NaN;
}

// The only durable correlation key shared with the GitHub log is the gate
// timestamp. No job row carries the GitHub run ID. Never infer a run ID here.
export async function batchHistory(db: Db = sql) {
  // One statement snapshot. One extra hour guards the left boundary. Use
  // PostgreSQL microseconds for order/overlap, ISO milliseconds for display.
  // Use the workflow's 30-minute job bound only as an exclusion, not proof of completion.
  const rows = await db<(Entry & { checked: Date })[]>`SELECT date_trunc('milliseconds', now()) AS checked, recent.*
    FROM (VALUES (1)) anchor(n)
    LEFT JOIN (
      SELECT id, CASE WHEN job IN ${db([admission, ...stages, maintenance])} THEN job ELSE 'other' END AS job,
        status, (extract(epoch FROM started_at) * 1000000)::bigint AS start_us,
        CASE WHEN finished_at BETWEEN started_at AND now()
          THEN (extract(epoch FROM finished_at) * 1000000)::bigint END AS end_us,
        CASE WHEN job = 'batch.admission' AND jsonb_typeof(detail->'admitted') = 'boolean'
          THEN detail->'admitted' = 'true'::jsonb END AS admitted,
        CASE WHEN job = 'batch.admission' AND length(detail->>'admittedAt') = 24 THEN detail->>'admittedAt' END AS gate,
        CASE WHEN job = 'batch.admission' AND length(detail->>'nextEligibleAt') = 24 THEN detail->>'nextEligibleAt' END AS next_gate,
        CASE WHEN job = 'events.recover' AND detail #> '{deferred,waiting}' = 'true'::jsonb THEN true
          WHEN jsonb_typeof(detail->'waiting') = 'boolean' THEN detail->'waiting' = 'true'::jsonb END AS waiting,
        (status = 'running' AND finished_at IS NOT NULL) OR
          (job = 'events.recover' AND detail #> '{deferred,waiting}' IS NOT NULL
            AND jsonb_typeof(detail #> '{deferred,waiting}') <> 'boolean') OR
          coalesce(detail ? 'waiting' AND jsonb_typeof(detail->'waiting') IS DISTINCT FROM 'boolean', false) AS invalid
      FROM job_runs WHERE started_at >= date_trunc('milliseconds', now()) - interval '27 hours' AND started_at <= now()
      ORDER BY started_at, id LIMIT ${limit + 1}
    ) recent ON true ORDER BY start_us, id`;
  const at = rows[0].checked.getTime();
  const since = at - 26 * hour;
  const result = {
    checkedAt: new Date(at).toISOString(), from: new Date(since).toISOString(),
    truncated: rows.length > limit, skipped: 0, unmatched: 0, batches: [] as {
      admittedAt: string; endedAt: string | null; ok: number; waits: number;
      retention: boolean; state: "ordered" | "missing" | "failed" | "running" | "uncertain";
    }[],
  };
  if (result.truncated || rows[0].job == null) return result;

  let group: typeof result.batches[number] | undefined;
  let gate = -Infinity, lastEnd = -Infinity, count = 0, blockedUntil = -Infinity;
  for (const row of rows) {
    const visible = row.start_us >= since * 1000;
    if (row.job === admission) {
      const stamp = instant(row.gate);
      const valid = Number.isSafeInteger(row.start_us) && stamp <= Math.floor(row.start_us / 1000) && row.end_us === row.start_us && !row.invalid && row.waiting == null
        && instant(row.next_gate) === stamp + 55 * minute;
      if (valid && row.status === "skipped" && row.admitted === false && row.start_us - stamp * 1000 < 56 * minute * 1000) {
        if (visible) result.skipped++;
        // A skipped attempt can reveal a missing newer gate, even before the first visible group.
        blockedUntil = Math.max(blockedUntil, stamp + 55 * minute);
        if (group && stamp !== gate && Math.abs(stamp - gate) < 55 * minute) group.state = "uncertain";
        continue;
      }
      const overlapsPrevious = stamp < gate + 55 * minute || row.start_us < lastEnd;
      const close = overlapsPrevious || stamp < blockedUntil;
      if (!valid || row.status !== "ok" || !row.admitted || row.start_us - stamp * 1000 > minute * 1000) {
        if (visible) result.unmatched++;
        blockedUntil = row.start_us / 1000 + 55 * minute;
        if (group) group.state = "uncertain";
        group = undefined;
        continue;
      }
      if (overlapsPrevious && group) group.state = "uncertain";
      gate = stamp;
      if (close) blockedUntil = Math.max(blockedUntil, stamp + 55 * minute);
      count = 0;
      lastEnd = row.start_us;
      group = { admittedAt: row.gate!, endedAt: null, ok: 0, waits: 0, retention: false,
        state: close ? "uncertain" : "missing" };
      if (gate >= since) result.batches.push(group);
      continue;
    }
    if (!group || row.start_us >= (gate + 30 * minute) * 1000) {
      // Keep the admission for the next interval check, never attach these rows.
      if (visible) result.unmatched++;
      continue;
    }
    const expected = count === stages.length ? maintenance : stages[count];
    count++;
    if (!Number.isSafeInteger(row.start_us) || (row.end_us != null && !Number.isSafeInteger(row.end_us))
        || row.job !== expected || row.start_us < lastEnd || row.invalid
        || (group.state !== "missing" && group.state !== "ordered")
        || (row.end_us != null && row.end_us >= (gate + 30 * minute) * 1000)) {
      group.state = "uncertain";
      continue;
    }
    if (row.job === maintenance) group.retention = true;
    if (row.status === "running" && row.end_us == null) group.state = at >= gate + 30 * minute ? "uncertain" : "running";
    else if (row.end_us == null || (row.status !== "ok" && row.status !== "failed")) group.state = "uncertain";
    else {
      lastEnd = row.end_us;
      group.endedAt = new Date(Math.floor(lastEnd / 1000)).toISOString();
      if (row.status === "failed") group.state = "failed";
      else {
        if (row.waiting) group.waits++;
        if (!group.retention) group.ok++;
        if (group.ok === stages.length) group.state = "ordered";
      }
    }
  }
  result.batches.reverse();
  return result;
}
