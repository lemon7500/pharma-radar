import { z } from "zod";
import { sql, type Db } from "../db.ts";
import { loadAnalyzeInput, buildMaterial } from "../editorial/input.ts";
import { modelFor } from "../editorial/models.ts";
import { promptText, promptVersion } from "../editorial/prompts.ts";
import { chatJson } from "../providers/llm.ts";
import { BudgetExceededError, completeReceipt, ReceiptBusyError, ReceiptSupersededError, type ReceiptRef } from "../providers/receipts.ts";
import { readServiceBudget } from "../providers/budget.ts";
import { audit } from "../admin/auth.ts";
import { publishArticle } from "../publication/publish.ts";
import { normalizeBibliography, validateResearchExtraction } from "./profile.ts";
import { enrichResearchMaterial, reconcileResearchDoi } from "./enrich.ts";
import { RESEARCH_PROCESSING_VERSION, researchMaterialFingerprint } from "./material.ts";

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
  let processed = 0, failed = 0, waiting = 0, consecutiveFailures = 0;
  for (const row of rows) {
    if (await researchBackfillPaused()) break;
    if (options.deadline && Date.now() > options.deadline - 150_000) break;
    let claimedAt: Date | null = null;
    try {
      await (options.enrichMaterial ?? enrichResearchMaterial)(row.id);
      const input = await loadAnalyzeInput(row.id);
      if (!input) continue;
      const fingerprint = researchMaterialFingerprint(input);
      const [previous] = await sql`SELECT research_processing_version,research_material_fingerprint,research_profile,research_support,research_validation FROM articles WHERE id=${row.id}`;
      const unchanged = previous?.research_processing_version === RESEARCH_PROCESSING_VERSION && previous.research_material_fingerprint === fingerprint && previous.research_profile;
      const baseline = validateResearchExtraction(undefined,input);
      // Free material refresh does not reserve a daily model-processing slot.
      claimedAt = await claimResearchBackfillAt(row.id);
      if (!claimedAt) continue;
      let profile = unchanged ? previous.research_profile : baseline.profile, support = unchanged ? previous.research_support || {} : baseline.support, rejections = unchanged ? previous.research_validation || {} : baseline.rejections;
      let receipt: ReceiptRef | null = null;
      if (!unchanged && profile.status !== "insufficient" && process.env.MODEL_CALLS_ENABLED === "true") {
        const res = await chatJson({ model: await modelFor("structure"), purpose: "research_backfill", subject: `article:${row.id}@${input.revision}`,
          promptVersion: promptVersion("research-profile"), system: `${promptText("safety")}\n${promptText("rules-pharma")}\n${promptText("research-profile")}\n只返回 JSON 对象 {"research":研究结构对象}。`,
          user: buildMaterial(input), schema: z.object({ research: z.object({ areas:z.array(z.unknown()).max(8),foci:z.array(z.unknown()).max(8),evidenceStages:z.array(z.unknown()).max(8),claims:z.record(z.string(),z.unknown()) }).passthrough() }), temperature: 0.1, maxTokens: 3600,
        });
        ({ profile, support, rejections } = validateResearchExtraction(res.data.research, input));
        receipt = res;
      }
      await sql.begin(async tx => {
        const [current] = await tx`SELECT title,coalesce(research_abstract,body_text) AS "bodyText",excerpt,bibliography,research_material_kind AS "materialKind",revision FROM articles WHERE id=${row.id} FOR UPDATE`;
        // Read effective metadata after the article lock, matching the input and seeing corrections
        // committed while this transaction waited. A locking JOIN could keep an older snapshot.
        const [override] = current ? await tx`SELECT CASE WHEN jsonb_typeof(fields->'researchBibliography') = 'object'
          THEN fields->'researchBibliography' END AS bibliography FROM editorial_overrides WHERE article_id=${row.id}` : [];
        if (!current || current.revision !== input.revision || researchMaterialFingerprint({title:current.title,
          bodyText:current.bodyText,excerpt:current.excerpt,bibliography:normalizeBibliography(override?.bibliography ?? current.bibliography),
          materialKind:current.materialKind ?? undefined}) !== fingerprint) throw new Error("research material changed");
        const stored = await tx`UPDATE articles SET research_profile = ${tx.json(profile as never)}, research_support = ${tx.json(support)},
          research_revision = ${input.revision}, research_enriched_at = now(), research_retry_at = NULL,
          research_processing_version=${RESEARCH_PROCESSING_VERSION},research_material_fingerprint=${fingerprint},
          research_validation=${tx.json(rejections)},research_checked_at=now()
          WHERE id = ${row.id} AND revision = ${input.revision} RETURNING id`;
        if (!stored.count) throw new Error("research material changed");
        if (receipt) await completeReceipt(tx, receipt);
      });
      const aliases = await reconcileResearchDoi(row.id);
      for (const id of new Set([row.id, ...aliases])) await publishArticle(id);
      processed++;
      consecutiveFailures = 0;
    } catch (error) {
      if (error instanceof BudgetExceededError || error instanceof ReceiptBusyError) {
        // Only pre-admission deferrals are free. A superseded request still counts for 24 hours.
        if (claimedAt && !(error instanceof ReceiptSupersededError)) {
          const retryAt = error instanceof BudgetExceededError
            ? (await readServiceBudget(error.service)).retryAt ?? new Date(Date.now()+3_600_000)
            : new Date(Date.now()+60_000);
          await releaseResearchBackfillClaim(row.id, claimedAt, retryAt);
        }
        await publishArticle(row.id);
        waiting++;
        break;
      }
      // Keep the published paper readable. Provider details/URLs stay in private receipts.
      await sql`UPDATE articles SET research_retry_at = now() + interval '24 hours' WHERE id = ${row.id}`;
      // Trusted bibliography fetched before a model failure is still useful to readers.
      await publishArticle(row.id);
      failed++;
      consecutiveFailures++;
      if (researchPauseReason(0,consecutiveFailures)) {
        await pauseResearchBackfill("研究整理连续失败 3 次，已自动暂停旧稿整理；请核对任务和模型服务");
        break;
      }
    }
  }
  const [daily] = await sql<{ n:number }[]>`SELECT count(*)::int AS n FROM articles WHERE research_backfill_attempted_at >= now() - interval '24 hours'`;
  return { processed, failed, deferred: waiting, waiting: waiting > 0,
    ...(waiting ? {reason:"budget-or-receipt"} : {}), remainingDailyCapacity: Math.max(0, 20 - daily!.n) };
}

export function researchPauseReason(databaseBytes:number, consecutiveFailures:number) {
  return databaseBytes >= 400_000_000 || consecutiveFailures >= 3;
}
async function pauseResearchBackfill(reason:string) {
  await sql`INSERT INTO settings(key,value) VALUES('research.backfill.paused',${sql.json({paused:true,reason})})
    ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=now()`;
  await audit('research.backfill','research.backfill.pause','research.backfill',reason,{paused:false},{paused:true});
}

export async function researchBackfillPaused() {
  const [row] = await sql<{ value:{ paused?:boolean } }[]>`SELECT value FROM settings WHERE key='research.backfill.paused'`;
  return row?.value.paused === true;
}

/** Serialize the rolling daily cap across simultaneous batch/admin retries. */
export async function claimResearchBackfill(id: string): Promise<boolean> {
  return (await claimResearchBackfillAt(id)) !== null;
}
async function claimResearchBackfillAt(id: string): Promise<Date | null> {
  return sql.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('research_backfill_daily'))`;
    const [used] = await tx<{ n:number }[]>`SELECT count(*)::int AS n FROM articles WHERE research_backfill_attempted_at >= now() - interval '24 hours'`;
    if (used!.n >= 20) return null;
    const claimed = await tx<{at:Date}[]>`UPDATE articles SET research_backfill_attempted_at = date_trunc('milliseconds', now())
      WHERE id = ${id} AND (research_backfill_attempted_at IS NULL OR research_backfill_attempted_at < now() - interval '24 hours') RETURNING research_backfill_attempted_at AS at`;
    return claimed[0]?.at ?? null;
  });
}
/** Release only this run's claim; a later run's daily reservation must remain intact. */
export async function releaseResearchBackfillClaim(id: string, claimedAt: Date, retryAt: Date) {
  const rows = await sql`UPDATE articles SET research_backfill_attempted_at=NULL,research_retry_at=${retryAt}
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
