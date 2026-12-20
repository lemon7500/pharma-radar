import { sql, type Db } from "../db.ts";
import { RESEARCH_PROCESSING_VERSION } from "../research/material.ts";
import type { BackfillHistory, ResearchWait } from "@aihot/contracts/research-wait";

// Keep the original public-canonical totals. Mirror the automatic scan in research/backfill.ts
// at ONE database instant. These are observable conditions, not historical failure causes.
// The rolling claim count includes all articles (even those no longer in the public pool).
export async function researchOverview(db: Db = sql) {
  const [row] = await db<{
    total: number; ready: number; insufficient: number; waiting: number; rejected: number;
    retrying: number; attempted: number; database_bytes: number; breakdown: ResearchWait; history: BackfillHistory;
  }[]>`WITH scope AS (
    SELECT p.research->>'status' AS status, a.processing_state,
      a.research_enriched_at IS NULL OR a.research_processing_version IS DISTINCT FROM ${RESEARCH_PROCESSING_VERSION}
        OR a.research_revision IS DISTINCT FROM a.revision AS waiting,
      a.research_validation <> '{}'::jsonb AS rejected,
      a.research_retry_at IS NOT NULL AS retrying,
      a.research_retry_at > now() AS future_retry,
      a.research_backfill_attempted_at >= now() - interval '24 hours' AS recent_claim,
      a.research_material_fingerprint IS NULL OR a.research_checked_at IS NULL
        OR a.research_checked_at < now() - interval '7 days' AS review_due
    FROM articles a JOIN publications p ON p.article_id = a.id
    WHERE p.visibility = 'public' AND p.eligible AND a.canonical_article_id IS NULL
  ), classified AS (
    SELECT *, waiting OR retrying AS tracked,
      CASE WHEN processing_state IS DISTINCT FROM 'analyzed' THEN 'analysis'
           WHEN NOT (waiting OR retrying OR review_due) THEN 'current'
           WHEN future_retry THEN 'retry'
           WHEN recent_claim THEN 'claimed'
           ELSE 'candidate' END AS gate
    FROM scope
  ), backfill AS (
    SELECT status, finished_at, started_at, detail,
      CASE WHEN jsonb_typeof(detail->'processed') = 'number' AND detail->>'processed' ~ '^([0-9]|1[0-9]|20)$'
        THEN (detail->>'processed')::int END AS processed,
      CASE WHEN jsonb_typeof(detail->'failed') = 'number' AND detail->>'failed' ~ '^([0-9]|1[0-9]|20)$'
        THEN (detail->>'failed')::int END AS failures,
      CASE WHEN jsonb_typeof(detail->'remainingDailyCapacity') = 'number' AND detail->>'remainingDailyCapacity' ~ '^([0-9]|1[0-9]|20)$'
        THEN (detail->>'remainingDailyCapacity')::int END AS remaining
    FROM job_runs
    WHERE job = 'research.backfill' AND started_at > now() - interval '24 hours' AND started_at <= now()
  ), outcomes AS (
    SELECT processed, failures, CASE
      WHEN status = 'running' AND finished_at IS NULL THEN 'running'
      WHEN finished_at IS NULL OR finished_at NOT BETWEEN started_at AND now() THEN 'unverified'
      WHEN status IN ('failed','skipped') THEN status
      WHEN status <> 'ok' THEN 'unverified'
      WHEN detail = '{"waiting":true,"reason":"priority-work"}'::jsonb THEN 'priority'
      WHEN detail = '{"processed":0,"failed":0,"disabled":true}'::jsonb THEN 'disabled'
      WHEN processed + failures <= 20 AND remaining IS NOT NULL THEN CASE
        WHEN processed + failures < 20 AND detail - ARRAY['processed','failed','remainingDailyCapacity'] =
          '{"waiting":true,"deferred":1,"reason":"budget-or-receipt"}'::jsonb THEN 'deferred'
        WHEN detail - ARRAY['processed','failed','remainingDailyCapacity'] = '{"waiting":false,"deferred":0}'::jsonb
          THEN CASE WHEN processed + failures > 0 THEN 'worked' ELSE 'empty' END
        ELSE 'unverified' END
      ELSE 'unverified' END AS outcome
    FROM backfill
  ), history AS (
    SELECT jsonb_build_object(
      'runs', count(*),
      'priority', count(*) FILTER (WHERE outcome='priority'),
      'disabled', count(*) FILTER (WHERE outcome='disabled'),
      'deferred', count(*) FILTER (WHERE outcome='deferred'),
      'worked', count(*) FILTER (WHERE outcome='worked'),
      'empty', count(*) FILTER (WHERE outcome='empty'),
      'running', count(*) FILTER (WHERE outcome='running'),
      'failed', count(*) FILTER (WHERE outcome='failed'),
      'skipped', count(*) FILTER (WHERE outcome='skipped'),
      'unverified', count(*) FILTER (WHERE outcome='unverified'),
      'processedItems', coalesce(sum(processed) FILTER (WHERE outcome IN ('worked','deferred')),0),
      'failedItems', coalesce(sum(failures) FILTER (WHERE outcome IN ('worked','deferred')),0)
    ) AS counts FROM outcomes
  )
  SELECT count(*)::int AS total,
    count(*) FILTER (WHERE status='ready')::int AS ready,
    count(*) FILTER (WHERE status='insufficient')::int AS insufficient,
    count(*) FILTER (WHERE waiting)::int AS waiting,
    count(*) FILTER (WHERE rejected)::int AS rejected,
    count(*) FILTER (WHERE retrying)::int AS retrying,
    jsonb_build_object(
      'both', count(*) FILTER (WHERE waiting AND retrying),
      'retryDue', count(*) FILTER (WHERE retrying AND NOT future_retry),
      'needsAnalysis', count(*) FILTER (WHERE tracked AND gate='analysis'),
      'current', count(*) FILTER (WHERE tracked AND gate='current'),
      'retryLater', count(*) FILTER (WHERE tracked AND gate='retry'),
      'recentlyClaimed', count(*) FILTER (WHERE tracked AND gate='claimed'),
      'candidates', count(*) FILTER (WHERE tracked AND gate='candidate'),
      'routineCandidates', count(*) FILTER (WHERE NOT tracked AND gate='candidate')
    ) AS breakdown,
    (SELECT count(*)::int FROM articles WHERE research_backfill_attempted_at >= now()-interval '24 hours') AS attempted,
    (SELECT counts FROM history) AS history,
    pg_database_size(current_database()) AS database_bytes
  FROM classified`;
  return row!;
}
