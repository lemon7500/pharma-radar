type Windows = { minute: number; hour: number; day: number };

export interface ModelBudget {
  available: boolean;
  blockedWindow: string | null;
  retryAt: string | null;
  remaining: Windows | null;
  blockedReason?: "budget" | "background-reserve" | null;
  reserve?: {
    reserved: Windows;
    backgroundCaps: Windows;
    remainingBackground: Windows;
    blockedWindow: "hour" | "day" | null;
    retryAt: string | null;
    recentHours: number;
  };
}

export type BudgetTiming =
  | { state: "stopped" | "unreported" | "available" }
  | { state: "waiting"; sharedBlocked: boolean; sharedAt: string | null; backgroundAt: string | null };

export function budgetClock(at: string): string {
  const ms = Date.parse(at);
  if (!Number.isFinite(ms)) return "—";
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 19).replace("T", " ");
}

// The runs API takes a background snapshot. With both limits exhausted, its
// top-level retryAt describes the shared limit only. Neither estimate schedules a job.
export function budgetTiming(budget: ModelBudget): BudgetTiming {
  if (budget.blockedWindow === "stopped") return { state: "stopped" };
  if (!budget.remaining) return { state: "unreported" };
  const sharedBlocked = !budget.available && budget.blockedReason !== "background-reserve";
  const reserveBlocked = Boolean(budget.reserve?.blockedWindow) || budget.blockedReason === "background-reserve";
  if (!sharedBlocked && !reserveBlocked) return { state: "available" };

  const valid = (at: string | null | undefined) => at && Number.isFinite(Date.parse(at)) ? at : null;
  const sharedAt = sharedBlocked ? valid(budget.retryAt) : null;
  const reserveAt = reserveBlocked ? valid(budget.reserve ? budget.reserve.retryAt : budget.retryAt) : null;
  let backgroundAt = sharedAt ?? reserveAt;
  if (sharedBlocked && reserveBlocked) {
    backgroundAt = sharedAt && reserveAt
      ? (Date.parse(sharedAt) >= Date.parse(reserveAt) ? sharedAt : reserveAt)
      : null;
  }
  return { state: "waiting", sharedBlocked, sharedAt, backgroundAt };
}
