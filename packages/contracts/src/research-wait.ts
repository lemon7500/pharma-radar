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

/** Last three failed papers in order. No messages, subjects or provider identifiers. */
export const backfillStages = [
  "material", "claim", "model", "provider-rejected", "unknown-receipt", "model-output",
  "validation", "commit", "publication",
] as const;
export type BackfillStage = typeof backfillStages[number];
export function isBackfillStreak(stages: unknown): stages is BackfillStage[] {
  return Array.isArray(stages) && stages.length === 3 &&
    [0, 1, 2].every(i => typeof stages[i] === "string" && backfillStages.some(stage => stage === stages[i]));
}
