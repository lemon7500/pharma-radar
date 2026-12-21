// Paid requests (models, SocialData, Jina, Dajiala) go through here.
//
// 1. A logical request has a stable key bound to task, input revision, provider, model, prompt and config.
// 2. Before calling, a placeholder row and an attempt row are persisted; budgets count attempts.
// 3. The raw response is saved before any business write; recovery reuses a received response.
// 4. A request whose outcome is unknown (timeout after sending, crash mid-flight) is not re-sent by the
//    caller. It stays blocked until an administrator checks billing and explicitly authorizes a retry.
import { sql, type Db, type Tx } from "../db.ts";
import { sha256, stableJson } from "../lib/ids.ts";
import { classifyRequestWorkload, readRequestReserve, readServiceBudget, type WorkloadClass } from "./budget.ts";

export class BudgetExceededError extends Error {
  readonly service: string;
  readonly retryAfterSeconds: number;
  readonly retryAt?: Date;
  constructor(service: string, window: string, retryAfterSeconds: number, retryAt?: Date) {
    super(`Budget for ${service} exhausted (${window})`);
    this.service = service;
    this.retryAfterSeconds = retryAfterSeconds;
    this.retryAt = retryAt;
  }
}

/** Expected waiting: background work cannot spend the allowance reserved for recent publication processing. */
export class BackgroundReserveExceededError extends BudgetExceededError {
  constructor(service: string, window: "hour" | "day", retryAfterSeconds: number, retryAt: Date | null) {
    super(service, `background-reserve:${window}`, retryAfterSeconds, retryAt ?? undefined);
    this.name = "BackgroundReserveExceededError";
  }
}

export class ReceiptBusyError extends Error {}
/** The answer cannot be used but the request has already been made. */
export class ReceiptSupersededError extends ReceiptBusyError {}

export class ReceiptUnknownError extends Error {
  readonly receiptId: number;
  constructor(receiptId: number, message: string) {
    super(message);
    this.receiptId = receiptId;
  }
}

/** Raised by a call when the provider clearly did not accept (and will not bill) the request. */
export class ProviderRejectedError extends Error {
  readonly status: number | null;
  readonly retryable: boolean;
  constructor(message: string, status: number | null, retryable: boolean) {
    super(message);
    this.status = status;
    this.retryable = retryable;
  }
}

export interface CallOutcome {
  response: unknown;
  requestId?: string | null;
  usage?: Record<string, unknown> | null;
  cost?: { amount: number; currency: string; basis: "actual" | "estimated" } | null;
}

/** Per-attempt diagnostics only; observing an ID never makes an unknown result retryable. */
export interface ProviderCallContext {
  observeRequestId(value: unknown): void;
}

export interface ReceiptRequest {
  service: string;
  model?: string | null;
  purpose: string;
  subject?: string | null;
  /** Everything that determines the output. Hashed into the logical key; only a redacted summary is stored. */
  identity: unknown;
  /** Stored for diagnosis; must not contain secrets. */
  requestSummary?: Record<string, unknown>;
  /** Distinguishes an explicit re-run (e.g. admin "re-evaluate") from recovery of the same request. */
  attemptTag?: string;
  /** Report a newly persisted unknown outcome separately. Does not affect billing or retry policy. */
  reportCommittedUnknown?: boolean;
}

export interface ReceiptRef {
  receiptId: number;
  attempt: number;
}

export interface ReceiptResult extends ReceiptRef {
  response: unknown;
  reused: boolean;
}

const PENDING_STALE_MS = 10 * 60 * 1000;

export function logicalKeyFor(req: ReceiptRequest): string {
  const identity = sha256(stableJson(req.identity));
  return [req.service, req.purpose, req.model ?? "-", identity, req.attemptTag ?? "0"].join(":");
}

interface ReceiptRow {
  id: number;
  attempts: number;
  status: string;
  response: unknown;
  created_at: Date;
  updated_at: Date;
}

async function checkBudget(tx: Db, req: ReceiptRequest): Promise<{ workload: WorkloadClass; tracking: boolean }> {
  const policy = await readRequestReserve(tx);
  const workload = policy.tracking ? await classifyRequestWorkload(req, tx) : "background";
  const budget = await readServiceBudget(req.service, tx, workload, policy);
  if (!budget.available) {
    const seconds = budget.retryAt ? Math.max(1, Math.ceil((budget.retryAt.getTime() - Date.now()) / 1000)) : 3600;
    if (budget.blockedReason === "background-reserve") throw new BackgroundReserveExceededError(req.service, budget.blockedWindow as "hour" | "day", seconds, budget.retryAt);
    throw new BudgetExceededError(req.service, budget.blockedWindow ?? "stopped", seconds, budget.retryAt ?? undefined);
  }
  return { workload, tracking: policy.tracking };
}

/**
 * Runs a paid request at most once per logical key and returns its raw response.
 * The caller parses the response and commits business results, then calls completeReceipt.
 */
export async function paidRequest(req: ReceiptRequest, call: (context: ProviderCallContext) => Promise<CallOutcome>): Promise<ReceiptResult> {
  const logicalKey = logicalKeyFor(req);

  const claimed = await sql.begin(async (tx) => {
    // Serialise budget checks per service so concurrent workers cannot overshoot.
    await tx`SELECT pg_advisory_xact_lock(hashtext(${"budget:" + req.service}))`;
    const [existing] = await tx<ReceiptRow[]>`
      SELECT id, attempts, status, response, created_at, updated_at FROM receipts WHERE logical_key = ${logicalKey} FOR UPDATE`;
    if (existing) {
      if (existing.status === "received" || existing.status === "completed") return { kind: "reuse" as const, row: existing };
      if (existing.status === "pending") {
        const cutoff = new Date(Date.now() - PENDING_STALE_MS);
        if (existing.updated_at >= cutoff || !await markUnknown(tx, existing, cutoff)) return { kind: "busy" as const, row: existing };
        return { kind: "unknown" as const, row: existing };
      }
      if (existing.status === "unknown") return { kind: "unknown" as const, row: existing };
      // failed: the provider did not take the request, or its answer was unusable; a new attempt is allowed.
      const admitted = await checkBudget(tx, req);
      const [r] = await tx<{ attempts: number }[]>`
        UPDATE receipts SET status = 'pending', attempts = attempts + 1, error = NULL, updated_at = now() WHERE id = ${existing.id} RETURNING attempts`;
      const attemptId = await startAttempt(tx, existing.id, r!.attempts, req, admitted);
      return { kind: "call" as const, id: existing.id, attemptId, attempt: r!.attempts };
    }
    const admitted = await checkBudget(tx, req);
    const [row] = await tx<{ id: number }[]>`
      INSERT INTO receipts (logical_key, service, model, purpose, subject, status, request, attempts)
      VALUES (${logicalKey}, ${req.service}, ${req.model ?? null}, ${req.purpose}, ${req.subject ?? null}, 'pending',
              ${tx.json((req.requestSummary ?? {}) as never)}, 1)
      RETURNING id`;
    const attemptId = await startAttempt(tx, row!.id, 1, req, admitted);
    return { kind: "call" as const, id: row!.id, attemptId, attempt: 1 };
  });

  if (claimed.kind === "reuse") return { receiptId: claimed.row.id, attempt: claimed.row.attempts, response: claimed.row.response, reused: true };
  if (claimed.kind === "busy") throw new ReceiptBusyError(`Receipt ${claimed.row.id} is in flight`);
  if (claimed.kind === "unknown") {
    throw new ReceiptUnknownError(claimed.row.id, `Receipt ${claimed.row.id} has an unknown outcome; retry blocked pending administrator billing review`);
  }

  const { id: receiptId, attemptId } = claimed;
  const started = Date.now();
  let observedRequestId: string | null = null;
  const context: ProviderCallContext = {
    observeRequestId(value) {
      // Keep one complete, bounded ID, never arbitrary headers or a truncated ID.
      if (observedRequestId === null && typeof value === "string"
          && value.length > 0 && value.length <= 256
          && /^[A-Za-z0-9]/.test(value) && !/[^A-Za-z0-9._:-]/.test(value)) {
        observedRequestId = value;
      }
    },
  };
  let outcome: CallOutcome;
  try {
    outcome = await call(context);
  } catch (error) {
    const status = error instanceof ProviderRejectedError ? "failed" : "unknown";
    // "unknown": the request may have reached the provider (timeout, reset): do not re-send automatically.
    const message = (error instanceof ProviderRejectedError ? error.message : String(error)).slice(0, 2000);
    const savedUnknown = await sql.begin(async (tx) => {
      // A late failure must not unlock a stale unknown or overwrite a newer attempt.
      const changed = await tx`UPDATE receipts SET status = ${status}, error = ${message}, updated_at = now()
        WHERE id = ${receiptId} AND status = 'pending'
          AND attempts = (SELECT attempt FROM receipt_attempts WHERE id = ${attemptId})`;
      if (changed.count !== 1) return false;
      // The receipt may still contain a preceding attempt's ID/response. Only this
      // attempt receives the observed ID. Preserve the original error by default.
      const recorded = await tx`UPDATE receipt_attempts SET status = ${status}, error = ${message}, request_id = ${observedRequestId}, latency_ms = ${Date.now() - started}, finished_at = now() WHERE id = ${attemptId}`;
      return status === "unknown" && recorded.count === 1;
    });
    if (savedUnknown && req.reportCommittedUnknown === true) {
      throw new ReceiptUnknownError(receiptId, `Receipt ${receiptId} has an unknown outcome; retry blocked pending administrator billing review`);
    }
    throw error;
  }

  // A valid late answer can still resolve this attempt, even after it was flagged unknown.
  // A newer claim owns the logical receipt. In that case keep only this attempt's usage evidence.
  const accepted = await sql.begin(async (tx) => {
    const changed = await tx`
      UPDATE receipts SET
        status = 'received', error = NULL,
        response = ${tx.json((outcome.response ?? null) as never)},
        request_id = ${outcome.requestId ?? null},
        usage = ${outcome.usage ? tx.json(outcome.usage as never) : null},
        cost = ${outcome.cost?.amount ?? null},
        currency = ${outcome.cost?.currency ?? null},
        cost_basis = ${outcome.cost?.basis ?? null},
        received_at = now(),
        updated_at = now()
      WHERE id = ${receiptId} AND status IN ('pending', 'unknown', 'failed')
        AND attempts = (SELECT attempt FROM receipt_attempts WHERE id = ${attemptId})`;
    await tx`
      UPDATE receipt_attempts SET
        status = 'received', error = NULL, request_id = ${outcome.requestId ?? null}, usage = ${outcome.usage ? tx.json(outcome.usage as never) : null},
        cost = ${outcome.cost?.amount ?? null}, currency = ${outcome.cost?.currency ?? null}, cost_basis = ${outcome.cost?.basis ?? null},
        latency_ms = ${Date.now() - started}, finished_at = now()
      WHERE id = ${attemptId}`;
    return changed.count === 1;
  });
  if (!accepted) throw new ReceiptSupersededError(`Receipt ${receiptId} attempt superseded`);
  return { receiptId, attempt: claimed.attempt, response: outcome.response, reused: false };
}

async function startAttempt(tx: Db, receiptId: number, attempt: number, req: ReceiptRequest, admitted: { workload: WorkloadClass; tracking: boolean }): Promise<number> {
  if (admitted.tracking) {
    const [row] = await tx<{ id: number }[]>`
      INSERT INTO receipt_attempts (receipt_id, attempt, service, model, status, workload_class) VALUES (${receiptId}, ${attempt}, ${req.service}, ${req.model ?? null}, 'pending', ${admitted.workload}) RETURNING id`;
    return row!.id;
  }
  const [row] = await tx<{ id: number }[]>`
    INSERT INTO receipt_attempts (receipt_id, attempt, service, model, status) VALUES (${receiptId}, ${attempt}, ${req.service}, ${req.model ?? null}, 'pending')
    RETURNING id`;
  return row!.id;
}

async function markUnknown(tx: Db, row: Pick<ReceiptRow, "id" | "attempts">, cutoff: Date): Promise<boolean> {
  const reason = "placeholder went stale without a recorded result";
  // Recheck under the write lock. The scan may have raced another sweep, a response or a new claim.
  const changed = await tx`UPDATE receipts SET status = 'unknown', error = ${reason}, updated_at = now()
    WHERE id = ${row.id} AND status = 'pending' AND attempts = ${row.attempts} AND updated_at < ${cutoff}`;
  if (!changed.count) return false;
  await tx`UPDATE receipt_attempts SET status = 'unknown', error = ${reason}, finished_at = now()
    WHERE receipt_id = ${row.id} AND attempt = ${row.attempts} AND status = 'pending'`;
  return true;
}

/**
 * Placeholders left behind by a process that stopped mid-request (crash, kill) become "unknown", so
 * they appear for administrator review even when nothing retries them.
 */
export async function markStalePendingReceipts(): Promise<number> {
  const cutoff = new Date(Date.now() - PENDING_STALE_MS);
  const stale = await sql<{ id: number; attempts: number }[]>`SELECT id, attempts FROM receipts WHERE status = 'pending' AND updated_at < ${cutoff}`;
  let marked = 0;
  for (const row of stale) if (await sql.begin((tx) => markUnknown(tx, row, cutoff))) marked++;
  return marked;
}

/** Consume only the exact answer used by this business write. Completed answers remain reusable. */
export async function completeReceipt(db: Db, { receiptId, attempt }: ReceiptRef): Promise<void> {
  const changed = await db`UPDATE receipts SET status = 'completed', completed_at = coalesce(completed_at, now()), updated_at = now()
    WHERE id = ${receiptId} AND attempts = ${attempt} AND status = 'received'`;
  if (changed.count) return;
  // A concurrent consumer may have completed the same answer while our UPDATE waited.
  const [done] = await db`SELECT 1 FROM receipts WHERE id = ${receiptId} AND attempts = ${attempt} AND status = 'completed'`;
  if (!done) throw new ReceiptSupersededError(`Receipt ${receiptId} answer no longer current`);
}

/** Keep a common lock order across consumers without changing the stored business order. */
export async function completeReceipts(tx: Tx, receipts: readonly ReceiptRef[]): Promise<void> {
  for (const receipt of [...receipts].sort((a, b) => a.receiptId - b.receiptId)) await completeReceipt(tx, receipt);
}

/** Marks a received response that could not be used (e.g. unparsable) so a fresh attempt can be made. */
export async function rejectReceivedResponse(receiptId: number, reason: string, attempt: number): Promise<void> {
  await sql`UPDATE receipts SET status = 'failed', error = ${reason.slice(0, 2000)}, updated_at = now()
    WHERE id = ${receiptId} AND status = 'received' AND attempts = ${attempt}`;
}
