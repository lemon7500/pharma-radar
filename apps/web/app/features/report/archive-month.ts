import type { ReportNavigationEntry } from "@aihot/contracts/site";
import { isValidDate } from "@aihot/contracts/time";

export type MonthChange = "loading" | "failed" | "cancelled" | ReportNavigationEntry[];
export type MonthUpdates = Record<string, {
  status: "ready" | "loading" | "failed" | "cancelled";
  entries: ReportNavigationEntry[];
}>;

export function updateMonth(index: ReportNavigationEntry[], updates: MonthUpdates, month: string, change: MonthChange): MonthUpdates {
  if (Array.isArray(change)) return { ...updates, [month]: { status: "ready", entries: change } };
  // While unverified keep dates navigable, without restoring old titles or removed days.
  const previous = updates[month]?.entries ?? index.filter((entry) => entry.key.slice(0, 7) === month);
  return { ...updates, [month]: { status: change, entries: previous.map(({ key }) => ({ key })) } };
}

// Replace a month as a unit. A null title, a dropped day and an empty month are all authoritative.
export function updatedIndex(index: ReportNavigationEntry[], updates: MonthUpdates): ReportNavigationEntry[] {
  if (!Object.keys(updates).length) return index;
  const seen = new Set<string>();
  return index.flatMap((entry) => {
    const month = entry.key.slice(0, 7);
    const result = updates[month];
    if (!result) return [entry];
    if (seen.has(month)) return [];
    seen.add(month);
    return result.entries;
  });
}

export async function loadDailyMonth(month: string, signal: AbortSignal): Promise<ReportNavigationEntry[]> {
  // Keep the deadline active while reading the body, even on browsers without AbortSignal.any.
  if (signal.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
  const request = new AbortController();
  const cancel = () => request.abort(signal.reason);
  signal.addEventListener("abort", cancel, { once: true });
  const deadline = setTimeout(() => request.abort(), 7_000);
  let items: unknown;
  try {
    const response = await fetch(`/api/site/reports/daily/months/${month}`, {
      cache: "no-cache", redirect: "error", signal: request.signal,
    });
    if (!response.ok) throw new Error("Daily archive unavailable");
    items = (await response.json())?.items;
    if (request.signal.aborted) throw request.signal.reason ?? new DOMException("Aborted", "AbortError");
  } finally {
    clearTimeout(deadline);
    signal.removeEventListener("abort", cancel);
  }
  if (!Array.isArray(items) || items.length > 31) throw new Error("Invalid archive");
  let previous: string | undefined;
  return items.map((item) => {
    if (typeof item?.key !== "string" || !isValidDate(item.key) || item.key.slice(0, 7) !== month || (previous !== undefined && item.key >= previous)
        || (item.title !== null && typeof item.title !== "string")
        || (item.count !== undefined && (!Number.isSafeInteger(item.count) || item.count < 0))
        || (item.hasPublicItems !== undefined && typeof item.hasPublicItems !== "boolean")) {
      throw new Error("Invalid daily issue");
    }
    previous = item.key;
    return { key: item.key, title: item.title, count: item.count, hasPublicItems: item.hasPublicItems };
  });
}
