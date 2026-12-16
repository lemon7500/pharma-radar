import type { SourceFetch } from "@aihot/contracts/source-fetch";

export interface FetchEvidence {
  status: "running" | "skipped" | "ok" | "failed";
  started: Date;
  finished: Date | null;
  valid_time: boolean;
  matches_source: boolean | null;
  budget_wait: boolean;
  found: number;
  added: number;
  progress: "partial" | "pending" | "invalid" | "normal";
}

// Compare timestamps at database precision in the query. JS Date alone would
// make events within the same millisecond look like the same transaction.
export function sourceFetch(f: FetchEvidence | null): SourceFetch | null {
  if (!f) return null;
  if (!(f.started instanceof Date) || !Number.isFinite(f.started.getTime())
    || (f.finished !== null && (!(f.finished instanceof Date) || !Number.isFinite(f.finished.getTime())))) {
    return { state: "unverified", startedAt: null, finishedAt: null };
  }
  const time = { startedAt: f.started.toISOString(), finishedAt: f.finished?.toISOString() ?? null };
  const review = { ...time, state: "unverified" as const };
  if (!f.valid_time) return review;
  if (f.status === "running") return f.finished ? review : { ...time, state: "unfinished" };
  if (!f.finished) return review;
  if (f.status === "skipped") return { ...time, state: f.budget_wait ? "budget" : "skipped" };
  if (!f.matches_source || f.progress === "invalid") return review;
  const counts = { found: f.found, added: f.added };
  const valid = Number.isSafeInteger(f.found) && Number.isSafeInteger(f.added) && f.added >= 0 && f.added <= f.found;
  if (f.status === "failed") {
    if (f.progress === "partial") {
      return valid && f.found >= 1 && f.found <= 15 && !f.budget_wait ? { ...time, state: "partial", counts } : review;
    }
    return { ...time, state: f.budget_wait ? "budget" : "failed" };
  }
  if (f.status !== "ok" || !valid || f.budget_wait || f.progress === "partial") return review;
  return { ...time, state: "ok", counts, pending: f.progress === "pending" };
}
