import { tag } from "./setup.ts";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { closeDb, sql } from "@aihot/backend/db";
import { researchBackfillCandidates } from "@aihot/backend/research/backfill";
import { researchOverview } from "@aihot/backend/admin/research-overview";
import { RESEARCH_PROCESSING_VERSION } from "@aihot/backend/research/material";

after(closeDb);

test("admin counts distinct waiting papers at the scanner's exact time boundaries", async () => {
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(process.env.DATABASE_URL!).hostname));
  const source = tag(), rollback = new Error("rollback fixtures");
  await assert.rejects(sql.begin("isolation level repeatable read", async tx => {
    // Use deltas so existing test fixtures need not be altered. now() is fixed for this transaction.
    const before = await researchOverview(tx);
    await tx`INSERT INTO sources(id,name,kind) VALUES(${source},'Research overview','rss')`;
    await tx`INSERT INTO articles(id,source_id,identity_key,url,title,language,body_text,body_status,
        discovered_at,timeline_at,processing_state,revision,research_revision,research_processing_version,
        research_enriched_at,research_material_fingerprint,research_checked_at,research_retry_at,research_backfill_attempted_at)
      SELECT id,${source},id,'https://example.org/'||id,'研究整理','zh','摘要','ok',now(),now(),
        CASE WHEN n=1 THEN 'new' ELSE 'analyzed' END,2,CASE WHEN n=2 THEN 1 ELSE 2 END,
        CASE WHEN n=3 THEN 'legacy' ELSE ${RESEARCH_PROCESSING_VERSION} END,
        CASE WHEN n IN (1,4,5,11,12,13,14) THEN NULL ELSE now() END,
        CASE WHEN n=6 THEN NULL ELSE 'fingerprint' END,
        CASE WHEN n=7 THEN NULL WHEN n=8 THEN now()-interval '7 days'
          WHEN n IN (9,10) THEN now()-interval '7 days 1 second' ELSE now() END,
        CASE WHEN n IN (1,2,5) THEN now()+interval '1 hour' WHEN n IN (3,8,9) THEN now() END,
        CASE WHEN n IN (2,4,12) THEN now()-interval '24 hours' WHEN n=3 THEN now()-interval '24 hours 1 second' END
      FROM (SELECT n,${source}::text || '-' || n AS id FROM generate_series(1,14) n) fixture`;
    await tx`UPDATE articles SET canonical_article_id=${source+'-6'} WHERE id=${source+'-11'}`;
    await tx`INSERT INTO publications(article_id,source_id,title,summary,channel,url,discovered_at,timeline_at,sort_at,
        eligible,selected,visibility,index_only,first_public_tracking)
      SELECT id,source_id,title,'摘要','news',url,discovered_at,timeline_at,timeline_at,
        id<>${source+'-12'},false,CASE WHEN id=${source+'-13'} THEN 'withdrawn' ELSE 'public' END,false,true
      FROM articles WHERE source_id=${source} AND id<>${source+'-14'}`;
    const after = await researchOverview(tx);
    assert.equal(after.total - before.total, 10);
    assert.equal(after.waiting - before.waiting, 5);
    assert.equal(after.retrying - before.retrying, 6);
    assert.equal(after.attempted - before.attempted, 3); // includes ineligible row 12
    const delta = Object.fromEntries(Object.entries(after.breakdown).map(([key, n]) =>
      [key, n - before.breakdown[key as keyof typeof before.breakdown]]));
    // Analysis 1, future 2 & 5, claim 4, candidates 3, 8 & 9, routine 6, 7 & 10.
    assert.deepEqual(delta, { both:4, retryDue:3, needsAnalysis:1, current:0, retryLater:2,
      recentlyClaimed:1, candidates:3, routineCandidates:3 });
    const ids = Array.from({ length: 14 }, (_, i) => source + "-" + (i + 1));
    const pick = async (limit: number) =>
      (await researchBackfillCandidates(limit, ids, tx)).map(row => row.id.slice(source.length + 1));
    // The scanner and the dashboard see the same snapshot, including the retry
    // exactly at now() on paper 8, and the still active 24h claim on paper 4.
    assert.deepEqual((await pick(20)).sort(), ["10", "3", "6", "7", "8", "9"]);
    assert.deepEqual(await researchBackfillCandidates(20, [], tx), []);
    assert.deepEqual(await pick(0), []);

    // A much older unprocessed paper competes with newer routine checks and
    // retries. A second paper in any lane must wait for each other first pick.
    await tx`UPDATE articles SET research_backfill_attempted_at=NULL, research_checked_at=NULL,
      discovered_at=now()-interval '90 days' WHERE id=${source+"-4"}`;
    assert.deepEqual(await pick(1), ["4"]);
    const round = await pick(3);
    assert.equal(round.filter(id => ["3", "8", "9"].includes(id)).length, 1);
    assert.equal(round.filter(id => ["6", "7", "10"].includes(id)).length, 1);
    assert.ok(round.includes("4"));
    assert.deepEqual(await pick(3), round);
    assert.equal((await pick(20)).length, 7);

    // A freshly checked, current-version paper should be counted as waiting
    // for its retry rather than silently hidden until the next weekly review.
    await tx`UPDATE articles SET research_checked_at=now(), research_retry_at=now()+interval '1 minute'
      WHERE id=${source+"-8"}`;
    const later = await researchOverview(tx);
    assert.equal(later.breakdown.retryLater, after.breakdown.retryLater + 1);
    assert.ok(!(await pick(20)).includes("8"));
    // Seven days exactly is not yet a routine check. An explicit due retry
    // still cannot override a claim exactly 24 hours old.
    await tx`UPDATE articles SET research_checked_at=now()-interval '7 days', research_retry_at=NULL
      WHERE id=${source+"-8"}`;
    await tx`UPDATE articles SET research_backfill_attempted_at=now()-interval '24 hours'
      WHERE id=${source+"-3"}`;
    assert.deepEqual((await pick(20)).sort(), ["10", "4", "6", "7", "9"]);

    // Only one or two slots may remain. Do not pick an already handled paper
    // again, or take two from the routine lane while a retry can fit.
    await tx`UPDATE articles SET discovered_at=now()-interval '45 days', research_checked_at=NULL
      WHERE id=${source+"-6"}`;
    assert.deepEqual(await pick(1), ["4"]);
    await tx`UPDATE articles SET research_backfill_attempted_at=now() WHERE id=${source+"-4"}`;
    assert.deepEqual(await pick(2), ["6", "9"]);
    await tx`UPDATE articles SET research_backfill_attempted_at=now() WHERE id=${source+"-6"}`;
    assert.ok(!(await pick(1)).includes("6"));
    throw rollback;
  }), err => err === rollback);
});

test("backfill history covers the whole day and only returns verified task and item counts", async () => {
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(process.env.DATABASE_URL!).hostname));
  const rollback = new Error("rollback task fixtures");
  await assert.rejects(sql.begin("isolation level repeatable read", async tx => {
    const before = (await researchOverview(tx)).history;
    await tx`INSERT INTO job_runs(job,status,started_at,finished_at,detail)
      SELECT 'research.backfill','ok',now()-interval '23 hours',now(),
        '{"waiting":true,"reason":"priority-work"}'::jsonb FROM generate_series(1,81)`;
    await tx`INSERT INTO job_runs(job,status,started_at,finished_at,detail) VALUES
      ('research.backfill','running',now(),NULL,NULL),
      ('research.backfill','failed',now(),now(),NULL),
      ('research.backfill','skipped',now(),now(),NULL),
      ('research.backfill','ok',now(),now(),'{"processed":0,"failed":0,"disabled":true}'),
      ('research.backfill','ok',now(),now(),'{"processed":5,"failed":1,"waiting":true,"reason":"budget-or-receipt","deferred":1,"remainingDailyCapacity":10}'),
      ('research.backfill','ok',now(),now(),'{"processed":2,"failed":0,"waiting":false,"deferred":0,"remainingDailyCapacity":0}'),
      ('research.backfill','ok',now(),now(),'{"processed":0,"failed":0,"waiting":false,"deferred":0,"remainingDailyCapacity":20}'),
      ('research.backfill','ok',now(),now(),'{"waiting":true,"reason":"private-marker"}'),
      ('research.backfill','ok',now(),now(),'{"processed":1,"failed":0,"disabled":true}'),
      ('research.backfill','ok',now(),now(),'{"processed":"1","failed":0,"waiting":false,"deferred":0,"remainingDailyCapacity":1}'),
      ('research.backfill','ok',now(),now(),'{"processed":-1,"failed":1,"waiting":false,"deferred":0,"remainingDailyCapacity":1}'),
      ('research.backfill','ok',now(),now(),'{"processed":0,"failed":0,"waiting":false,"deferred":1,"remainingDailyCapacity":1}'),
      ('research.backfill','ok',now(),now(),'false'),
      ('research.backfill','ok',now(),now(),'{"processed":123456789012345678901234567890,"failed":0,"waiting":false,"deferred":0,"remainingDailyCapacity":1}'),
      ('research.backfill','ok',now(),now()+interval '1 second','{"waiting":true,"reason":"priority-work"}'),
      ('research.backfill','ok',now(),NULL,NULL),
      ('research.backfill','failed',now(),now()-interval '1 second',NULL),
      ('research.backfill','running',now(),now(),NULL),
      ('research.backfill','failed',now()-interval '24 hours',now(),NULL),
      ('research.backfill','running',now()+interval '1 second',NULL,NULL),
      ('other','failed',now(),now(),NULL)`;
    const after = (await researchOverview(tx)).history;
    const delta = Object.fromEntries(Object.entries(after).map(([key, n]) => [key, n - before[key as keyof typeof before]]));
    assert.deepEqual(delta, { runs:99, priority:81, disabled:1, deferred:1, worked:1, empty:1,
      running:1, failed:1, skipped:1, unverified:11, processedItems:7, failedItems:1 });
    throw rollback;
  }), err => err === rollback);
});
