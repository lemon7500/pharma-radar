import { z } from "zod";
import { sql, type Db, type Tx } from "../db.ts";
import { loadAnalyzeInput, buildMaterial } from "../editorial/input.ts";
import { modelFor } from "../editorial/models.ts";
import { promptText, promptVersion } from "../editorial/prompts.ts";
import { isBackfillStreak, type BackfillStage } from "@aihot/contracts/research-wait";
import { chatJson, ModelOutputError } from "../providers/llm.ts";
import { BudgetExceededError, completeReceipt, ProviderRejectedError, ReceiptUnknownError, ReceiptBusyError, ReceiptSupersededError, type ReceiptRef } from "../providers/receipts.ts";
import { readServiceBudget } from "../providers/budget.ts";
import { audit } from "../admin/auth.ts";
import { publishArticle, publishArticleTx } from "../publication/publish.ts";
import { normalizeBibliography, validateResearchExtraction } from "./profile.ts";
import { enrichResearchMaterial, reconcileResearchDoiTx } from "./enrich.ts";
import { RESEARCH_PROCESSING_VERSION, researchMaterialFingerprint } from "./material.ts";

const FAILURE_PAUSE = "研究整理连续失败 3 次，已自动暂停旧稿整理；请核对任务和模型服务";

export interface ResearchBackfillResult {
  processed:number; failed:number; disabled?:boolean; waiting?:boolean; deferred?:number;
  reason?:string; remainingDailyCapacity?:number;
}
// Explicit retries become eligible independently of the weekly material review.
// Take one paper from each non-empty lane before its next paper. Compare oldest
// activity first within a round, even when only one slot is left. PostgreSQL
// GREATEST ignores nulls. This only orders candidates, it never reserves a slot.
export async function researchBackfillCandidates(limit: number, articleIds?: string[], db: Db = sql) {
  if (limit <= 0 || articleIds?.length === 0) return [];
  return db<{ id: string }[]>`WITH candidates AS (
    SELECT a.id,
      CASE WHEN a.research_retry_at IS NOT NULL THEN 'retry'
           WHEN a.research_enriched_at IS NULL OR a.research_revision IS DISTINCT FROM a.revision
             OR a.research_processing_version IS DISTINCT FROM ${RESEARCH_PROCESSING_VERSION} THEN 'waiting'
           ELSE 'routine' END AS lane,
      a.research_material_fingerprint IS NULL OR a.research_checked_at IS NULL
        OR a.research_checked_at < now() - interval '7 days' AS review_due,
      greatest(a.discovered_at, a.research_checked_at, a.research_backfill_attempted_at, a.research_retry_at) AS last_touch
    FROM articles a JOIN publications p ON p.article_id = a.id
    WHERE p.visibility = 'public' AND p.eligible AND a.canonical_article_id IS NULL AND a.processing_state='analyzed'
      ${articleIds ? db`AND a.id IN ${db(articleIds)}` : db``}
      AND (a.research_backfill_attempted_at IS NULL OR a.research_backfill_attempted_at < now() - interval '24 hours')
      AND (a.research_retry_at IS NULL OR a.research_retry_at <= now())
  )
  SELECT id FROM candidates WHERE lane <> 'routine' OR review_due
  ORDER BY row_number() OVER (PARTITION BY lane ORDER BY last_touch, id), last_touch, id LIMIT ${limit}`;
}

export async function backfillResearch(options: { limit?: number; deadline?: number; articleIds?: string[]; enrichMaterial?: typeof enrichResearchMaterial } = {}): Promise<ResearchBackfillResult> {
  if (process.env.RESEARCH_BACKFILL_ENABLED !== "true" || process.env.MODEL_CALLS_ENABLED !== "true" || await researchBackfillPaused()) return { processed: 0, failed: 0, disabled: true };
  const [storage] = await sql<{bytes:number}[]>`SELECT pg_database_size(current_database()) AS bytes`;
  if (researchPauseReason(Number(storage!.bytes),0)) {
    await pauseResearchBackfill("数据库接近免费容量上限（400 MB），已自动暂停旧稿整理");
    return {processed:0,failed:0,disabled:true};
  }
  const [used] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM articles WHERE research_backfill_attempted_at >= now() - interval '24 hours'`;
  const limit = Math.max(0, Math.min(options.limit ?? 20, 20 - used!.n));
  const rows = await researchBackfillCandidates(limit, options.articleIds);
  let processed = 0, failed = 0, waiting = 0;
  const failures: BackfillStage[] = [];
  let fallbackFailure: { error: unknown } | undefined;
  for (const row of rows) {
    if (await researchBackfillPaused()) break;
    if (options.deadline && Date.now() > options.deadline - 150_000) break;
    // Preserve microseconds on legacy timestamps. Another worker can reserve or
    // defer this paper while the free material refresh is in flight.
    const [before] = await sql<BackfillSnapshot[]>`
      SELECT revision, research_backfill_attempted_at::text AS attempt, research_retry_at::text AS retry
      FROM articles WHERE id=${row.id}
        AND (research_retry_at IS NULL OR research_retry_at <= now())
        AND (research_backfill_attempted_at IS NULL OR research_backfill_attempted_at < now() - interval '24 hours')`;
    if (!before) continue;
    let claimedAt: Date | null = null;
    let stage: BackfillStage = "material";
    try {
      // Only the guarded profile commit completes the weekly check. If we pause
      // after the free refresh, changed material must still be eligible on resume.
      await (options.enrichMaterial ?? enrichResearchMaterial)(row.id, { deferCheck: true });
      const input = await loadAnalyzeInput(row.id);
      if (!input || input.revision !== before.revision) continue;
      const fingerprint = researchMaterialFingerprint(input);
      const [previous] = await sql`SELECT research_processing_version,research_material_fingerprint,research_profile,research_support,research_validation FROM articles WHERE id=${row.id}`;
      const unchanged = previous?.research_processing_version === RESEARCH_PROCESSING_VERSION && previous.research_material_fingerprint === fingerprint && previous.research_profile;
      const baseline = validateResearchExtraction(undefined,input);
      // Free material refresh does not reserve a daily model-processing slot.
      const expected = { revision: input.revision, fingerprint };
      stage = "claim";
      claimedAt = await claimResearchBackfillAt(row.id, expected, before);
      if (!claimedAt) continue;
      const reservation = claimedAt;
      let profile = unchanged ? previous.research_profile : baseline.profile, support = unchanged ? previous.research_support || {} : baseline.support, rejections = unchanged ? previous.research_validation || {} : baseline.rejections;
      let receipt: ReceiptRef | null = null;
      if (!unchanged && profile.status !== "insufficient" && process.env.MODEL_CALLS_ENABLED === "true") {
        stage = "model";
        const res = await chatJson({ model: await modelFor("structure"), purpose: "research_backfill", reportCommittedUnknown: true, subject: `article:${row.id}@${input.revision}`,
          promptVersion: promptVersion("research-profile"), system: `${promptText("safety")}\n${promptText("rules-pharma")}\n${promptText("research-profile")}\n只返回 JSON 对象 {"research":研究结构对象}。`,
          user: buildMaterial(input), schema: z.object({ research: z.object({ areas:z.array(z.unknown()).max(8),foci:z.array(z.unknown()).max(8),evidenceStages:z.array(z.unknown()).max(8),claims:z.record(z.string(),z.unknown()) }).passthrough() }), temperature: 0.1, maxTokens: 3600,
        });
        stage = "validation";
        ({ profile, support, rejections } = validateResearchExtraction(res.data.research, input));
        receipt = res;
      }
      stage = "commit";
      // Persist the recovery time with the completed receipt. Even a crash before
      // publication must leave a due retry independent of the weekly review.
      const retry = await sql.begin(async tx => {
        if (!await matchesBackfillInput(tx, row.id, expected)) throw new Error("research material changed");
        const [stored] = await tx<{ retry: string }[]>`UPDATE articles SET research_profile = ${tx.json(profile as never)}, research_support = ${tx.json(support)},
          research_revision = ${input.revision}, research_enriched_at = now(), research_retry_at = now() + interval '24 hours',
          research_processing_version=${RESEARCH_PROCESSING_VERSION},research_material_fingerprint=${fingerprint},
          research_validation=${tx.json(rejections)},research_checked_at=now()
          WHERE id = ${row.id} AND revision = ${input.revision}
            AND research_backfill_attempted_at = ${reservation}
            AND research_retry_at IS NOT DISTINCT FROM ${before.retry}::text::timestamptz
          RETURNING research_retry_at::text AS retry`;
        if (!stored) throw new Error("research reservation changed");
        if (receipt) await completeReceipt(tx, receipt);
        return stored.retry;
      });
      stage = "publication";
      await sql.begin(async tx => {
        // Lock the DOI family in its usual order. A partial merge could turn the
        // only retryable paper into an alias excluded from the next scan.
        const aliases = await reconcileResearchDoiTx(tx, row.id);
        if (!await matchesBackfillInput(tx, row.id, expected)) throw new Error("research material changed");
        for (const id of new Set([row.id, ...aliases])) {
          if (!await publishArticleTx(tx, id)) throw new Error("research publication unavailable");
        }
        const cleared = await tx`UPDATE articles SET research_retry_at=NULL
          WHERE id=${row.id} AND revision=${input.revision} AND research_backfill_attempted_at=${reservation}
            AND research_retry_at=${retry}::text::timestamptz RETURNING id`;
        if (!cleared.count) throw new Error("research reservation changed");
      });
      processed++;
      failures.length = 0;
    } catch (error) {
      if (error instanceof BudgetExceededError || error instanceof ReceiptBusyError) {
        // Only pre-admission deferrals are free. A superseded request still counts for 24 hours.
        if (claimedAt && !(error instanceof ReceiptSupersededError)) {
          const retryAt = error instanceof BudgetExceededError
            ? (await readServiceBudget(error.service)).retryAt ?? new Date(Date.now()+3_600_000)
            : new Date(Date.now()+60_000);
          await releaseResearchBackfillClaim(row.id, claimedAt, retryAt, before);
        }
        await publishArticle(row.id);
        waiting++;
        break;
      }
      // Keep the published paper readable. Provider details/URLs stay in private receipts.
      // Only replace the schedule we observed or claimed, never a newer reservation.
      if (stage !== "publication") await sql`UPDATE articles SET research_retry_at = now() + interval '24 hours'
        WHERE id = ${row.id} AND revision = ${before.revision}
          AND research_backfill_attempted_at IS NOT DISTINCT FROM ${claimedAt?.toISOString() ?? before.attempt}::text::timestamptz
          AND research_retry_at IS NOT DISTINCT FROM ${before.retry}::text::timestamptz`;
      failed++;
      // A stage identifies where processing stopped, not whether a request was billed.
      if (stage === "model") {
        if (error instanceof ModelOutputError) stage = "model-output";
        else if (error instanceof ReceiptUnknownError) stage = "unknown-receipt";
        else if (error instanceof ProviderRejectedError) stage = "provider-rejected";
      }
      failures.push(stage);
      const stop = researchPauseReason(0, failures.length);
      if (stop) await pauseResearchBackfill(FAILURE_PAUSE, failures);
      // Keep trusted free updates readable on pre-publication failures, but never
      // retry a failed family publication as a single independent write.
      if (stage !== "publication") {
        try {
          if (!await publishArticle(row.id)) throw new Error("research publication unavailable");
        } catch (error) {
          // Count the paper only once, retain the primary stage, and report the
          // first fallback error after giving the safety stop a chance to run.
          fallbackFailure ??= { error };
        }
      }
      if (stop) break;
    }
  }
  if (fallbackFailure) throw fallbackFailure.error;
  const [daily] = await sql<{ n:number }[]>`SELECT count(*)::int AS n FROM articles WHERE research_backfill_attempted_at >= now() - interval '24 hours'`;
  return { processed, failed, deferred: waiting, waiting: waiting > 0,
    ...(waiting ? {reason:"budget-or-receipt"} : {}), remainingDailyCapacity: Math.max(0, 20 - daily!.n) };
}

export function researchPauseReason(databaseBytes:number, consecutiveFailures:number) {
  return databaseBytes >= 400_000_000 || consecutiveFailures >= 3;
}
// Claims and pause changes share one short lock, including the first insert.
export async function lockResearchBackfill(tx: Tx) {
  await tx`SELECT pg_advisory_xact_lock(hashtext('research_backfill_daily'))`;
}

async function pauseResearchBackfill(reason: string, stages?: BackfillStage[]) {
  const state = { paused: true, ...(isBackfillStreak(stages) ? { failureStages: stages } : {}) };
  const changed = await sql.begin("isolation level read committed", async tx => {
    await lockResearchBackfill(tx);
    if (await researchBackfillPaused(tx)) return false;
    await tx`INSERT INTO settings(key,value) VALUES('research.backfill.paused',${tx.json({ ...state, reason })})
      ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=now()`;
    return true;
  });
  // Persist a safety stop first, even if the audit insert fails or loses its connection.
  if (changed) await audit('research.backfill','research.backfill.pause','research.backfill',reason,{paused:false},state);
}

export async function researchBackfillState(db: Db = sql) {
  const [row] = await db<{ value:{ paused?: boolean; reason?: unknown; failureStages?: unknown } }[]>`SELECT value FROM settings WHERE key='research.backfill.paused'`;
  const reason = row?.value?.reason;
  const stages = row?.value?.failureStages;
  const paused = row?.value?.paused === true;
  return {
    paused,
    pauseReason: typeof reason === "string" && reason ? reason : null,
    ...(paused && reason === FAILURE_PAUSE && isBackfillStreak(stages) ? { failureStages: stages } : {}),
  };
}

export async function researchBackfillPaused(db: Db = sql) {
  return (await researchBackfillState(db)).paused;
}

/** Serialize the rolling daily cap across simultaneous batch/admin retries. */
export async function claimResearchBackfill(id: string): Promise<boolean> {
  return (await claimResearchBackfillAt(id)) !== null;
}
type BackfillSnapshot = { revision: number; attempt: string | null; retry: string | null };
type BackfillInput = { revision: number; fingerprint: string };

async function matchesBackfillInput(tx: Tx, id: string, expected: BackfillInput) {
  const [current] = await tx`SELECT title,coalesce(research_abstract,body_text) AS "bodyText",excerpt,bibliography,research_material_kind AS "materialKind",revision FROM articles WHERE id=${id} FOR UPDATE`;
  // Read effective metadata after the article lock, matching the input and seeing corrections
  // committed while this transaction waited. A locking JOIN could keep an older snapshot.
  const [override] = current ? await tx`SELECT CASE WHEN jsonb_typeof(fields->'researchBibliography') = 'object'
    THEN fields->'researchBibliography' END AS bibliography FROM editorial_overrides WHERE article_id=${id}` : [];
  return !!current && current.revision === expected.revision && researchMaterialFingerprint({title:current.title,
    bodyText:current.bodyText,excerpt:current.excerpt,bibliography:normalizeBibliography(override?.bibliography ?? current.bibliography),
    materialKind:current.materialKind ?? undefined}) === expected.fingerprint;
}

async function claimResearchBackfillAt(id: string, expected?: BackfillInput, before?: BackfillSnapshot): Promise<Date | null> {
  return sql.begin("isolation level read committed", async tx => {
    await lockResearchBackfill(tx);
    // A separate statement sees a pause committed while this transaction waited.
    if (await researchBackfillPaused(tx)) return null;
    const [used] = await tx<{ n:number }[]>`SELECT count(*)::int AS n FROM articles WHERE research_backfill_attempted_at >= now() - interval '24 hours'`;
    if (used!.n >= 20) return null;
    // Free refresh and DOI reconciliation can invalidate an earlier selection.
    // Publication writers lock the article first. Skip a busy paper and read the
    // committed projection in a fresh statement after taking that same lock.
    const [current] = await tx`SELECT id FROM articles WHERE id=${id}
      AND processing_state='analyzed' AND canonical_article_id IS NULL
      ${before ? tx`AND research_backfill_attempted_at IS NOT DISTINCT FROM ${before.attempt}::text::timestamptz
        AND research_retry_at IS NOT DISTINCT FROM ${before.retry}::text::timestamptz` : tx``}
      AND (research_retry_at IS NULL OR research_retry_at <= now())
      AND (research_backfill_attempted_at IS NULL OR research_backfill_attempted_at < now() - interval '24 hours')
      FOR UPDATE SKIP LOCKED`;
    if (!current) return null;
    // Recheck both the revision and the effective material before reserving a
    // daily slot. The same check still runs after the model request.
    if (expected && !await matchesBackfillInput(tx, id, expected)) return null;
    const claimed = await tx<{at:Date}[]>`UPDATE articles SET research_backfill_attempted_at = date_trunc('milliseconds', now())
      WHERE id = ${id} AND EXISTS (SELECT 1 FROM publications WHERE article_id=${id} AND visibility='public' AND eligible)
      RETURNING research_backfill_attempted_at AS at`;
    return claimed[0]?.at ?? null;
  });
}
/** Release only this run's claim; a later run's daily reservation must remain intact. */
export async function releaseResearchBackfillClaim(id: string, claimedAt: Date, retryAt: Date, before?: Pick<BackfillSnapshot, "revision" | "retry">) {
  // A pre-admission wait releases our unused slot, not a newer schedule.
  const rows = await sql`UPDATE articles SET research_backfill_attempted_at=NULL,
    research_retry_at=CASE WHEN ${before ? sql`revision=${before.revision}
      AND research_retry_at IS NOT DISTINCT FROM ${before.retry}::text::timestamptz` : sql`true`}
      THEN ${retryAt}::timestamptz ELSE research_retry_at END
    WHERE id=${id} AND research_backfill_attempted_at=${claimedAt} RETURNING id`;
  return rows.count > 0;
}
/** Free baseline projection for legacy items before their gradual model enrichment. */
export async function publishResearchBaseline() {
  const [state] = await sql`SELECT value FROM settings WHERE key='research.publication.version'`;
  const changed = state?.value?.version !== RESEARCH_PROCESSING_VERSION;
  const rows = await sql<{ article_id:string }[]>`SELECT article_id FROM publications WHERE research IS NULL OR ${changed}`;
  for (const row of rows) await publishArticle(row.article_id);
  if (changed) await sql`INSERT INTO settings(key,value) VALUES('research.publication.version',${sql.json({version:RESEARCH_PROCESSING_VERSION})})
    ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=now()`;
  return rows.length;
}
