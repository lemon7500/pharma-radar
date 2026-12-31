// Runs view: task timeline, queue backlog, source lag, error classes, process
// heartbeats, and the receipts and deliveries whose outcome needs an operator.
import { checkEmptyPath, emptyPageCheck } from "@aihot/contracts/source-fetch";
import { sourceIssue } from "@aihot/contracts/source-issue";
import { sql } from "../db.ts";
import { audit } from "./auth.ts";
import { Conflict } from "./sources.ts";
import { failureGroupSql, queueProcessing, requeueFailed } from "../jobs/content.ts";
import { CAPABILITIES } from "../editorial/models.ts";
import { lockResearchBackfill, researchBackfillPaused, researchBackfillState } from "../research/backfill.ts";
import { RESEARCH_PROCESSING_VERSION } from "../research/material.ts";
import { readServiceBudget } from "../providers/budget.ts";
import { sourceFetch, type FetchEvidence } from "./source-fetch.ts";
import { researchOverview } from "./research-overview.ts";
import { publicationLatency } from "./publication-latency.ts";

const STALE_HEARTBEAT_MS = 3 * 60_000;

export async function runsOverview() {
  const [heartbeats, latest, timeline, queues, failedJobs, sourceRows, receipts, receiptIssues, deliveries, errors, ingest, leaderboard, latency] = await Promise.all([
    sql<{ key: string; value: Record<string, unknown>; updated_at: Date }[]>`SELECT key, value, updated_at FROM settings WHERE key LIKE 'heartbeat.%' ORDER BY key`,
    sql`
      WITH latest AS (
        SELECT DISTINCT ON (job) job, started_at, finished_at, status, left(error, 400) AS error,
          detail->>'waiting'='true' AS waiting, detail->>'reason' AS waiting_reason, detail->>'retryAt' AS retry_at,
          CASE WHEN job='research.backfill' THEN detail->'disabled' = 'true'::jsonb END AS backfill_disabled
        FROM job_runs ORDER BY job, started_at DESC, id DESC
      ), counts AS (
        SELECT job, count(*) FILTER (WHERE status = 'failed')::int AS failed_24h, count(*)::int AS runs_24h
        FROM job_runs WHERE started_at > now() - interval '24 hours' GROUP BY job
      )
      SELECT latest.*, coalesce(counts.failed_24h, 0) AS failed_24h, coalesce(counts.runs_24h, 0) AS runs_24h
      FROM latest LEFT JOIN counts USING (job) ORDER BY job`,
    sql`SELECT id, job, started_at, finished_at, status, left(error, 300) AS error,
      detail->>'waiting'='true' AS waiting, detail->>'reason' AS waiting_reason FROM job_runs ORDER BY started_at DESC LIMIT 80`,
    sql<{ name: string; state: string; n: number; oldest: Date }[]>`
      SELECT name, state, count(*)::int AS n, min(created_on) AS oldest FROM pgboss.job
      WHERE state IN ('created', 'retry', 'active') GROUP BY 1, 2 ORDER BY 1, 2`,
    sql`
      SELECT name, count(*)::int AS failed, max(completed_on) AS last, left((array_agg(output::text ORDER BY completed_on DESC))[1], 300) AS last_output
      FROM pgboss.job j WHERE state = 'failed' AND completed_on > now() - interval '24 hours'
        AND NOT EXISTS (SELECT 1 FROM event_job_deferral_imports i WHERE i.source_job_id=j.id)
      GROUP BY 1 ORDER BY 2 DESC`,
    sql<({
      id: string; name: string; kind: string; health: string; fail_count: number; interval_minutes: number;
      last_ok_at: Date | null; last_fetch_at: Date | null; next_fetch_at: Date | null; last_error: string | null;
      attention: boolean; overdue: boolean; stale: boolean; source_total: number; attention_total: number;
      empty_page: unknown; empty_path: unknown;
    } & (FetchEvidence | { status: null }))[]>`
      WITH active_sources AS (
        SELECT id, name, kind, health, fail_count, last_ok_at, last_fetch_at, next_fetch_at, interval_minutes,
          last_error, kind = 'json_list' AND coalesce(config->>'url', '') ~
            '^https://www[.]ebi[.]ac[.]uk/europepmc/webservices/rest/search([?]|$)' AS pmc,
          coalesce(next_fetch_at < now() - interval '30 minutes', false) AS overdue,
          coalesce(last_ok_at < now() - make_interval(mins => greatest(interval_minutes * 6, 360)), false) AS stale
        FROM sources WHERE enabled AND kind NOT IN ('mp_account', 'external')
      ), checks AS (
        SELECT *, (health <> 'ok' OR fail_count > 0 OR coalesce(last_error, '') <> ''
          OR last_ok_at IS NULL OR last_fetch_at IS NULL OR next_fetch_at IS NULL OR overdue OR stale) AS attention
        FROM active_sources
      ), limited AS (
        SELECT *, (count(*) OVER ())::int AS source_total,
          (count(*) FILTER (WHERE attention) OVER ())::int AS attention_total
        FROM checks ORDER BY attention DESC, health = 'failing' DESC, health = 'degraded' DESC,
          next_fetch_at NULLS FIRST, id LIMIT 60
      )
      SELECT s.id, s.name, s.kind, s.health, s.fail_count, s.last_ok_at, s.last_fetch_at, s.next_fetch_at, s.interval_minutes,
        s.attention, s.overdue, s.stale, s.source_total, s.attention_total,
        CASE WHEN length(s.last_error) > 200 THEN 'hidden' ELSE s.last_error END AS last_error,
        CASE WHEN s.pmc AND f.status = 'failed' AND f.error ~ '^Europe PMC · 第 [23] 次请求（固定窗口）· '
          AND (NOT (f.detail ? 'provider') OR f.detail->>'provider' = 'europe-pmc')
          AND NOT (f.detail ? 'emptyPath')
          AND jsonb_typeof(f.detail->'savedEmpty') = 'object' AND length((f.detail->'savedEmpty')::text) <= 256
          THEN f.detail->'savedEmpty' END AS empty_page,
        CASE WHEN s.pmc AND f.status = 'failed'
          AND f.error = 'Europe PMC · 第 2 次请求（固定窗口）· 未读完却返回空页'
          AND jsonb_typeof(f.detail->'emptyPath') = 'object' AND length((f.detail->'emptyPath')::text) <= 96
          AND ((f.detail = jsonb_build_object('emptyPath', f.detail->'emptyPath') AND f.found_count = 0 AND f.new_count = 0)
            OR f.detail = jsonb_build_object('emptyPath', f.detail->'emptyPath', 'partialLatest', true)
            OR (f.detail = jsonb_build_object('emptyPath', f.detail->'emptyPath', 'partialLatest', true,
                  'bibliographyConflicts', f.detail->'bibliographyConflicts')
              AND jsonb_typeof(f.detail->'bibliographyConflicts') = 'number'
              AND f.detail->>'bibliographyConflicts' ~ '^([1-9]|1[0-5])$'
              AND f.detail->'bibliographyConflicts' <= to_jsonb(f.found_count::bigint - f.new_count)))
          THEN f.detail->'emptyPath' END AS empty_path,
        f.status, f.started_at AS started, f.finished_at AS finished,
        f.found_count AS found, f.new_count AS added,
        isfinite(f.started_at) AND f.started_at <= statement_timestamp() AND (f.finished_at IS NULL OR
          f.finished_at BETWEEN f.started_at AND statement_timestamp()) AS valid_time,
        CASE WHEN f.status = 'ok' THEN
          s.health = 'ok' AND s.fail_count = 0 AND s.last_error IS NULL AND f.error IS NULL
          AND s.last_ok_at = s.last_fetch_at AND s.last_fetch_at BETWEEN f.started_at AND f.finished_at
          AND (s.kind = 'x_search' OR s.last_fetch_at = f.finished_at)
        WHEN f.status = 'failed' THEN
          s.last_fetch_at BETWEEN f.started_at AND f.finished_at AND s.last_error = f.error
          AND f.error <> ''
          AND (s.last_ok_at IS NULL OR s.last_ok_at < s.last_fetch_at)
          AND (b.waiting OR (s.fail_count > 0 AND s.health IN ('degraded', 'failing')))
        END AS matches_source,
        b.waiting AS budget_wait,
        CASE
          WHEN f.detail->'partialLatest' = 'true'::jsonb AND s.pmc
            AND f.status = 'failed' AND f.error ~ '^Europe PMC · 第 [23] 次请求（固定窗口）· '
            AND (NOT (f.detail ? 'provider') OR f.detail->>'provider' = 'europe-pmc') THEN 'partial'
          WHEN f.detail ? 'partialLatest' AND f.detail->'partialLatest' <> 'false'::jsonb THEN 'invalid'
          WHEN s.pmc AND f.status = 'ok' THEN CASE
            WHEN f.detail->>'provider' IS DISTINCT FROM 'europe-pmc'
              OR NOT coalesce(f.detail->'pages' IN ('1'::jsonb, '2'::jsonb, '3'::jsonb), false)
              OR jsonb_typeof(f.detail->'pendingWindows') IS DISTINCT FROM 'array' THEN 'invalid'
            WHEN f.detail->'truncated' = 'true'::jsonb AND f.detail->'pendingWindows' <> '[]'::jsonb THEN 'pending'
            WHEN f.detail->'truncated' = 'false'::jsonb AND f.detail->'pendingWindows' = '[]'::jsonb THEN 'normal'
            ELSE 'invalid' END
          WHEN f.detail->>'provider' = 'europe-pmc' OR f.detail ? 'pendingWindows' THEN 'invalid'
          ELSE 'normal'
        END AS progress
      FROM limited s
      LEFT JOIN LATERAL (
        SELECT started_at, finished_at, status, found_count, new_count, error, detail
        FROM fetch_runs WHERE source_id = s.id ORDER BY started_at DESC, id DESC LIMIT 1
      ) f ON true
      CROSS JOIN LATERAL (SELECT coalesce(f.error = 'Europe PMC · 预算等待'
        OR f.error ~ '^Budget for (jina|socialdata) exhausted [(](minute|hour|day|stopped)[)]$', false) AS waiting) b
      ORDER BY s.attention DESC, s.health = 'failing' DESC, s.health = 'degraded' DESC,
        s.next_fetch_at NULLS FIRST, s.id`,
    sql<{ status: string; n: number }[]>`SELECT status, count(*)::int AS n FROM receipts WHERE created_at > now() - interval '7 days' GROUP BY 1`,
    sql`
      SELECT r.*, a.started_at AS attempt_started_at,
             nullif(btrim(a.request_id), '') IS NOT NULL AS has_request_id
      FROM (
        SELECT id, service, model, purpose, subject, status, attempts, left(error, 240) AS error, created_at, updated_at,
               (count(*) FILTER (WHERE status = 'unknown') OVER ())::int AS unknown_total
        FROM receipts
        WHERE status = 'unknown' OR (status = 'failed' AND updated_at > now() - interval '3 days') OR (status = 'pending' AND updated_at < now() - interval '15 minutes')
        ORDER BY status = 'unknown' DESC, updated_at DESC, id DESC LIMIT 40
      ) r
      LEFT JOIN receipt_attempts a ON a.receipt_id = r.id AND a.attempt = r.attempts
      ORDER BY r.status = 'unknown' DESC, r.updated_at DESC, r.id DESC`,
    sql`
      SELECT id, target_key, subject_kind, subject_id, status, attempts, left(response, 240) AS response, created_at, updated_at FROM deliveries
      WHERE status IN ('unknown', 'failed') OR (status = 'sending' AND updated_at < now() - interval '15 minutes')
      ORDER BY status = 'unknown' DESC, updated_at DESC LIMIT 40`,
    sql`
      SELECT ${failureGroupSql()} AS error, count(*)::int AS n, max(discovered_at) AS last,
             (array_agg(id ORDER BY discovered_at DESC))[1] AS example
      FROM articles WHERE processing_state = 'failed' AND discovered_at > now() - interval '30 days' GROUP BY 1 ORDER BY 2 DESC LIMIT 20`,
    sql`SELECT client, kind, status, left(error, 200) AS error, summary, created_at FROM ingest_events ORDER BY created_at DESC LIMIT 20`,
    sql<{ value: { at: string; sources: Record<string, { ok: boolean; at: string; lastOkAt: string | null; changed?: boolean; rows?: number; error?: string }> } }[]>`
      SELECT value FROM settings WHERE key = 'leaderboard.fetch'`,
    publicationLatency(),
  ]);
  // Articles waiting to retry after a passing provider problem (they are not failed).
  const [retrying] = await sql<{ n: number; next: Date | null }[]>`
    SELECT count(*)::int AS n, min(processing_retry_at) AS next FROM articles WHERE processing_state = 'new' AND processing_attempts > 0`;
  const rows = sourceRows.map(s => {
    const latestFetch = sourceFetch(s.status === null ? null : s);
    const issue = sourceIssue(s.last_error);
    return {
      id: s.id, name: s.name, kind: s.kind, health: s.health, fail_count: s.fail_count, interval_minutes: s.interval_minutes,
      last_ok_at: s.last_ok_at, last_fetch_at: s.last_fetch_at, next_fetch_at: s.next_fetch_at,
      last_error: issue, attention: s.attention, overdue: s.overdue, stale: s.stale,
      emptyPath: checkEmptyPath(s.empty_path, latestFetch, issue, s.empty_page),
      latestFetch, emptyPage: emptyPageCheck(s.empty_page, latestFetch, issue),
    };
  });
  const now = Date.now();
  const research = await researchOverview();
  const [modelUsage] = await sql<{requests:number;cost:string|null}[]>`SELECT count(*)::int AS requests,sum(a.cost) AS cost FROM receipt_attempts a JOIN receipts r ON r.id=a.receipt_id WHERE r.purpose='research_backfill' AND a.started_at >= now()-interval '24 hours'`;
  const rejectedFields = await sql`SELECT e.value AS reason,count(*)::int AS count FROM articles a CROSS JOIN LATERAL jsonb_each_text(a.research_validation) e GROUP BY e.value ORDER BY count(*) DESC LIMIT 12`;
  const deferredEvents = await sql<{queue:string;reason:string;service:string|null;n:number;next:Date;oldest:Date}[]>`
    SELECT queue,reason,service,count(*)::int AS n,min(next_retry_at) AS next,min(created_at) AS oldest
    FROM event_job_deferrals GROUP BY queue,reason,service ORDER BY next`;
  return {
    publicationLatency: latency,
    deferredEvents,
    modelBudget: await readServiceBudget('llm'),
    research:{...research,...modelUsage!,rejectedFields,processingVersion:RESEARCH_PROCESSING_VERSION,...await researchBackfillState()},
    checkedAt: new Date(now).toISOString(),
    processes: heartbeats.map((h) => ({
      role: h.key.slice("heartbeat.".length),
      ...h.value,
      at: h.updated_at,
      alive: now - h.updated_at.getTime() < STALE_HEARTBEAT_MS,
    })),
    jobs: latest,
    timeline,
    queues,
    failedJobs,
    sourceChecks: { total: sourceRows[0]?.source_total ?? 0, attention: sourceRows[0]?.attention_total ?? 0, rows },
    lagging: rows.filter(s => s.attention),
    receipts: {
      counts: Object.fromEntries(receipts.map((r) => [r.status, r.n])),
      unknownTotal: receiptIssues[0]?.unknown_total ?? 0,
      issues: receiptIssues.map(({ unknown_total, ...issue }) => issue),
    },
    deliveries,
    errors,
    retrying: { count: retrying?.n ?? 0, next: retrying?.next ?? null },
    ingest,
    leaderboard: leaderboard[0]
      ? { at: leaderboard[0].value.at, sources: Object.entries(leaderboard[0].value.sources).map(([key, v]) => ({ key, ...v })).sort((a, b) => Number(a.ok) - Number(b.ok) || a.key.localeCompare(b.key)) }
      : null,
  };
}

export async function setResearchBackfillPaused(paused:boolean,reason:string,actor:string) {
  if (typeof reason !== "string" || !reason.trim()) throw Object.assign(new Error('reason is required'),{statusCode:400});
  return sql.begin("isolation level read committed", async tx => {
    await lockResearchBackfill(tx);
    const before = await researchBackfillPaused(tx);
    await tx`INSERT INTO settings(key,value) VALUES('research.backfill.paused',${tx.json({paused,reason})})
      ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=now()`;
    await audit(actor,'research.backfill.pause','research.backfill',reason,{paused:before},{paused},undefined,tx);
    return { paused };
  });
}

const ARTICLE_STEPS = new Set([
  ...(["prefilter", "score", "understand", "summarize", "structure"] as const).flatMap((step) => CAPABILITIES[step].purposes),
  "body_fallback", "x_article",
]);

/** Only the authenticated runs action may release an unknown payment after checking the bill. */
export async function releaseReceipt(id: number, input: { billed: boolean; note: string; attempt?: number }, actor: string) {
  if (typeof input?.billed !== "boolean" || typeof input.note !== "string" || !input.note.trim()) {
    throw Object.assign(new Error("请先核对供应商账单，选择是否计费并填写说明"), { statusCode: 400 });
  }
  const note = input.note.trim();
  const error = `人工核对：${input.billed ? "供应商已计费但结果未取回" : "供应商未计费"}。${note}`;
  return sql.begin(async (tx) => {
    const [before] = await tx<{ status: string; attempts: number; subject: string | null; purpose: string }[]>`
      SELECT status, attempts, subject, purpose FROM receipts WHERE id = ${id} FOR UPDATE`;
    if (!before) return null;
    // Older clients did not send an attempt number. They can only review a first attempt.
    if (before.status !== "unknown" || (input.attempt === undefined ? before.attempts !== 1 : input.attempt !== before.attempts)) {
      throw new Conflict("回执状态或请求次数已变更，请刷新后重新核对");
    }
    await tx`UPDATE receipts SET status = 'failed', error = ${error}, updated_at = now() WHERE id = ${id}`;
    await tx`UPDATE receipt_attempts SET status = 'failed', error = ${error} WHERE receipt_id = ${id} AND status = 'unknown' AND attempt = ${before.attempts}`;
    const article = ARTICLE_STEPS.has(before.purpose) ? /^article:([^@:#]+)/.exec(before.subject ?? "")?.[1] : undefined;
    let requeued = false;
    if (article) {
      const [a] = await tx`UPDATE articles SET processing_state = 'new', processing_attempts = 0, processing_retry_at = NULL, processing_error = NULL
                            WHERE id = ${article} AND processing_state = 'failed' RETURNING id`;
      if (a) requeued = !!(await queueProcessing(article, { db: tx }));
    }
    await audit(actor, "receipt.release", `receipt:${id}`, note, { status: "unknown", attempt: before.attempts },
      { status: "failed", billed: input.billed, requeued }, undefined, tx);
    return { id, status: "failed", subject: before.subject, purpose: before.purpose, requeued };
  });
}

/** Failed articles (one failure group, or all of the last 30 days) back into processing. */
export async function requeueFailedArticles(input: { group: string | null; reason: string }, actor: string) {
  if (!input.reason?.trim()) throw new Error("reason is required");
  const result = await requeueFailed(input.group);
  await audit(actor, "processing.requeue", input.group ? `failure:${input.group.slice(0, 80)}` : "failure:all", input.reason, null, result);
  return result;
}

/** An in-doubt delivery: confirmed as arrived, given up, or sent again after checking the group. */
export async function resolveDelivery(id: number, input: { outcome: "sent" | "drop" | "resend"; note: string }, actor: string) {
  if (!input.note?.trim()) throw new Error("note is required");
  const [before] = await sql<{ status: string; version: string }[]>`SELECT status, updated_at::text AS version FROM deliveries WHERE id = ${id}`;
  if (!before) return null;
  if (before.status !== "unknown" && before.status !== "failed") throw new Conflict("这条投递不需要处理");
  let status: string;
  if (input.outcome === "sent") {
    const changed = await sql`UPDATE deliveries SET status = 'sent', sent_at = coalesce(sent_at, now()), response = ${`人工确认已送达：${input.note}`}, updated_at = now()
      WHERE id = ${id} AND status IN ('unknown', 'failed') AND updated_at::text = ${before.version}`;
    if (!changed.count) throw new Conflict("这条投递已被其他操作处理，请刷新后重试");
    status = "sent";
  } else if (input.outcome === "drop") {
    const changed = await sql`UPDATE deliveries SET status = 'failed', response = ${`人工放弃：${input.note}`}, updated_at = now()
      WHERE id = ${id} AND status IN ('unknown', 'failed') AND updated_at::text = ${before.version}`;
    if (!changed.count) throw new Conflict("这条投递已被其他操作处理，请刷新后重试");
    status = "failed";
  } else {
    const { resendDelivery } = await import("../notify/deliver.ts");
    status = (await resendDelivery(id, before.version)).status;
  }
  await audit(actor, `delivery.${input.outcome}`, `delivery:${id}`, input.note, { status: before.status }, { status });
  return { id, status };
}
