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
export function parsePublicationInstant(value: string): Date | null {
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
  if (rest && !/^z$/i.test(rest)) {
    const clock = /^(?:t|\s+)(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?/i.exec(rest);
    if (!clock) return null;
    const zone = rest.slice(clock[0].length).trim();
    if (zone && !/^(?:z|utc?|gmt|[ecmp][ds]t|(?:gmt)?[+-](?:[01]\d|2[0-3])(?::?[0-5]\d)?)$/i.test(zone)) return null;
  }
  const at = new Date(text);
  return Number.isFinite(at.getTime()) ? at : null;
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
  const instant = item.publishedAt ? parsePublicationInstant(item.publishedAt) : null;
  const accepted = instant && Number.isFinite(instant.getTime()) && instant <= now ? instant : null;
  const localDay = accepted ? beijingDate(accepted) : null;
  // A bibliographic correction wins over a conflicting timestamp. Never splice its day with a clock.
  if (day && (!accepted || day !== localDay || item.sourcePrecision !== "time")) return { date: day, time: null, precision: "day" };
  if (accepted && item.sourcePrecision === "time" && /\d{1,2}:\d{2}/.test(item.publishedAt!)) return { date: localDay, time: beijingTime(accepted), precision: "time" };
  const date = day ?? validDay(item.sourcePrecision === "day" ? item.sourceDate : null) ?? localDay;
  // Normalized legacy timestamps alone do not prove that the source provided a clock (including midnight).
  return date ? { date, time: null, precision: "day" } : { date: null, time: null, precision: "unknown" };
}

export function publicationLabel(value: PublicationTime): string {
  return value.date ? `${value.date}${value.time ? ` ${value.time} (UTC+08:00)` : ""}` : "发表时间待确认";
}
