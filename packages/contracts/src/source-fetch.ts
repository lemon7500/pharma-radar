// The runs overview gets an allowlist, never the original fetch error, URL,
// cursor, or provider detail. Absence is distinct from a completed empty run.
type Counts = { found: number; added: number };
type Outcome =
  | { state: "unfinished" | "skipped" | "budget" | "failed" | "unverified" }
  | { state: "partial"; counts: Counts }
  | { state: "ok"; counts: Counts; pending: boolean };

export type SourceFetch = { startedAt: string | null; finishedAt: string | null } & Outcome;
