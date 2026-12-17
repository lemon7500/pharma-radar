/** Mutually exclusive first unmet scan conditions for waiting OR retrying papers.
 * The separate routineCandidates count excludes that union. No per-paper data. */
export interface ResearchWait {
  both: number;
  retryDue: number;
  needsAnalysis: number;
  current: number;
  retryLater: number;
  recentlyClaimed: number;
  candidates: number;
  routineCandidates: number;
}

/** Counts of tasks started in the past 24 hours. The last two fields count
 * article outcomes reported by those tasks, including work before a deferral. */
export interface BackfillHistory {
  runs: number;
  priority: number;
  disabled: number;
  deferred: number;
  worked: number;
  empty: number;
  running: number;
  failed: number;
  skipped: number;
  unverified: number;
  processedItems: number;
  failedItems: number;
}
