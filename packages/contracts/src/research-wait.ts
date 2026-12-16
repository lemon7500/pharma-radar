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
