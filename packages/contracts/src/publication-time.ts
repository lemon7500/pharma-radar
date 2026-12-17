import { beijingDate, beijingTime, isValidDate } from "./time.ts";

export interface PublicationTime {
  date: string | null;
  time: string | null;
  precision: "day" | "time" | "unknown";
}

const MONTHS = ["january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december"];

function calendarDay(year: string, month: string, day: string): string {
  return [year, month.padStart(2, "0"), day.padStart(2, "0")].join("-");
}

/** Require the source to supply a real calendar day before Date can infer or roll one. */
export function parsePublicationSource(value: string): {
  at: Date;
  precision: "day" | "time";
  date: string;
  /** For matching legacy UTC imports only. Never display this as an instant. */
  wallUtc?: number;
} | null {
  if (typeof value !== "string" || value.length > 200) return null;
  const text = value.trim();
  const numeric = /^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})/.exec(text);
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(text);
  let day: string, rest: string;
  if (numeric) {
    day = calendarDay(numeric[1]!, numeric[3]!, numeric[4]!);
    rest = text.slice(numeric[0].length);
  } else if (us) {
    day = calendarDay(us[3]!, us[1]!, us[2]!);
    rest = text.slice(us[0].length);
  } else {
    // RSS feeds can include a weekday or use an English month before the day.
    const named = text.replace(/^(?:Mon(?:day)?|Tue(?:sday)?|Wed(?:nesday)?|Thu(?:rsday)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?|星期[一二三四五六日天])(?:,\s*|\s+)/i, "");
    const dmy = /^(\d{1,2})(?:\s+|-)([a-z]{3,9})(?:\s+|-)(\d{4}|\d{2})/i.exec(named);
    const mdy = /^([a-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})/i.exec(named);
    const match = dmy ?? mdy;
    if (!match) return null;
    const month = match[dmy ? 2 : 1]!.toLowerCase();
    const m = MONTHS.findIndex(s => s === month || s.slice(0, 3) === month || (month === "sept" && s === "september")) + 1;
    const y = match[3]!;
    const year = y.length === 2 ? (Number(y) < 50 ? "20" : "19") + y : y;
    day = calendarDay(year, String(m), match[dmy ? 1 : 2]!);
    rest = named.slice(match[0].length);
    // Some RSS feeds append a zone comment after the explicit time zone.
    rest = rest.replace(/([+-]\d{2}:?\d{2}|gmt|utc?|[ecmp][ds]t)\s+\([a-z]{2,8}\)$/i, "$1");
  }
  if (!isValidDate(day)) return null;
  // Check the entire suffix. Legacy Date parsing can silently ignore extra tokens or bad offsets.
  let zoned = false;
  let wallUtc: number | undefined;
  if (rest && !/^z$/i.test(rest)) {
    const clock = /^(?:t|\s+)([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.(\d+))?)?/i.exec(rest);
    if (!clock) return null;
    const zone = rest.slice(clock[0].length).trim();
    if (zone && !/^(?:z|utc?|gmt|[ecmp][ds]t|(?:gmt)?[+-](?:[01]\d|2[0-3])(?::?[0-5]\d)?)$/i.test(zone)) return null;
    zoned = !!zone;
    if (!zoned) {
      // Keep ISO's strict field widths. Do not ask Date to interpret the collector's local time.
      if (/^t/i.test(rest) && !/^\d{4}-\d{2}-\d{2}t\d{2}:/i.test(text)) return null;
      const [, h, m, s = "00", fraction = ""] = clock;
      wallUtc = Date.parse(day + "T" + h!.padStart(2, "0") + ":" + m + ":" + s + "." + fraction.padEnd(3, "0").slice(0, 3) + "Z");
    }
  }
  if (!zoned) return { at: new Date(day), precision: "day", date: day, wallUtc };
  const at = new Date(text);
  return Number.isFinite(at.getTime()) ? { at, precision: "time", date: beijingDate(at) } : null;
}

export function parsePublicationInstant(value: string): Date | null {
  return parsePublicationSource(value)?.at ?? null;
}

/** Bibliographic dates are calendar dates, not midnight instants. Never use arrival as publication. */
export function publicationTime(item: {
  publishedAt: string | null;
  research?: { bibliography: { publishedDate: string | null } } | null;
  publishedDate?: string | null;
  /** Server validates the original source value against the accepted instant before setting these. */
  sourcePrecision?: "day" | "time";
  sourceDate?: string | null;
}, now = new Date()): PublicationTime {
  const validDay = (value: string | null | undefined) => value && isValidDate(value) && value <= beijingDate(now) ? value : null;
  const day = validDay(item.publishedDate ?? item.research?.bibliography.publishedDate);
  const source = item.publishedAt ? parsePublicationSource(item.publishedAt) : null;
  const accepted = source && source.at <= now ? source.at : null;
  const localDay = source?.precision === "day" ? validDay(source.date) : accepted ? beijingDate(accepted) : null;
  // A bibliographic correction wins over a conflicting timestamp. Never splice its day with a clock.
  if (day && (!accepted || day !== localDay || item.sourcePrecision !== "time")) return { date: day, time: null, precision: "day" };
  if (accepted && item.sourcePrecision === "time" && source?.precision === "time") return { date: localDay, time: beijingTime(accepted), precision: "time" };
  const date = day ?? validDay(item.sourcePrecision === "day" ? item.sourceDate : null) ?? localDay;
  // Normalized legacy timestamps alone do not prove that the source provided a clock (including midnight).
  return date ? { date, time: null, precision: "day" } : { date: null, time: null, precision: "unknown" };
}

/** Compare calendar days only. Neither record supplies missing precision for the other. */
export function mergedPublicationNotice(date: string | null, mainDate?: string | null): string {
  const intro = "同一 DOI 的资料已归并，此处保留旧记录。";
  if (mainDate === undefined) return intro;
  if (!mainDate) return intro + "主记录的发表日期待确认。";
  if (!date) return intro + `主记录的发表日期为 ${mainDate}。`;
  return date === mainDate ? intro
    : intro + `两条记录的发表日期不同，主记录显示 ${mainDate}。请核对原文。`;
}

export function publicationLabel(value: PublicationTime): string {
  return value.date ? `${value.date}${value.time ? ` ${value.time} (UTC+08:00)` : ""}` : "发表时间待确认";
}
