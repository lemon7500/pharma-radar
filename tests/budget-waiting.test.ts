// Every write is confined to the local throwaway test DB; providers use local stubs only.
import { stub, tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setResearchBackfillPaused } from "@aihot/backend/admin/runs";
import { enrichResearchMaterial } from "@aihot/backend/research/enrich";
import { MockAgent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { config } from "@aihot/backend/config";
import { closeDb, sql, type Tx } from "@aihot/backend/db";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { invalidateModelCache } from "@aihot/backend/editorial/models";
import { ARTICLE_QUEUES, EVENT_QUEUES, pendingPriorityWork, runWithBudgetWaiting } from "@aihot/backend/jobs/priority";
import { enqueue, ensureQueue, QUEUES, recordRun, stopBoss } from "@aihot/backend/jobs/queue";
import { readServiceBudget } from "@aihot/backend/providers/budget";
import { MODELS, ModelOutputError } from "@aihot/backend/providers/llm";
import { BudgetExceededError, paidRequest, ProviderRejectedError, ReceiptBusyError, ReceiptUnknownError } from "@aihot/backend/providers/receipts";
import { publishArticle } from "@aihot/backend/publication/publish";
import { backfillResearch, claimResearchBackfill, releaseResearchBackfillClaim, researchBackfillPaused } from "@aihot/backend/research/backfill";
import { normalizeBibliography } from "@aihot/backend/research/profile";

const T = tag(), SOURCE = `budget-wait-${T}`;
const QUEUE = `budget-wait-${T}`, OTHER_QUEUE = `budget-wait-other-${T}`;
const services: string[] = [], jobs: string[] = [];
let articleNumber = 0;
const body = "We used machine learning and virtual screening for natural products. We tested drug compounds in vitro with cultured cells. Our results showed activity reduced by 25 percent. Further animal and clinical studies are required.";

before(async () => {
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(process.env.DATABASE_URL!).hostname));
  await sql`INSERT INTO sources (id,name,kind,tier,participation_mode) VALUES (${SOURCE},'Budget waiting tests','rss','T1','editorial')`;
});

after(async () => {
  await sql`UPDATE articles SET research_backfill_attempted_at=NULL WHERE source_id=${SOURCE}`;
  if (jobs.length) await sql`DELETE FROM pgboss.job WHERE id=ANY(${jobs}::uuid[])`;
  await sql`DELETE FROM job_runs WHERE job LIKE ${`budget-wait-${T}%`}`;
  await sql`DELETE FROM receipts WHERE service=ANY(${services}::text[])`;
  await sql`DELETE FROM budgets WHERE service=ANY(${services}::text[])`;
  await stopBoss();
  await closeDb();
});

async function service(perMinute = 1) {
  const name = `budget-wait-${T}-${tag()}`;
  services.push(name);
  await sql`INSERT INTO budgets(service,per_minute,per_hour,per_day) VALUES(${name},${perMinute},100,100)`;
  return name;
}

async function spendOne(service: string) {
  return paidRequest({ service, purpose: "budget_wait_test", identity: { fixture: tag() } }, async () => ({ response: { ok: true } }));
}

async function article() {
  const n = ++articleNumber;
  const bibliography = normalizeBibliography({ doi: `10.1234/${T}-${n}`, journal: "Original journal", publicationTypes: ["Journal Article"] });
  const { articleId } = await upsertMaterial({ sourceId: SOURCE, url: `https://example.org/budget-wait/${T}/${n}`,
    title: `Natural product drug discovery ${T} ${n}`, bodyText: body, bibliography, bodyStatus: "ok", via: "fetch" });
  await sql`INSERT INTO analyses(article_id,input_revision,origin,relevance,title_zh,summary_zh,score,selected,category)
    VALUES(${articleId},1,'rule','pass','药学研究预算测试','可供阅读的研究材料',70,false,'paper')`;
  await sql`UPDATE articles SET processing_state='analyzed' WHERE id=${articleId}`;
  await publishArticle(articleId);
  return articleId;
}

test("successful work keeps its original result", async () => {
  const result = { processed: 2, marker: Symbol("result") };
  assert.equal(await runWithBudgetWaiting(async () => result), result);
});

test("a real exhausted budget records waiting and allows subsequent free maintenance", async () => {
  const name = await service();
  await spendOne(name);
  const expected = await readServiceBudget(name);
  let paidCalls = 0;
  const budgetJob = `budget-wait-${T}-paid`, maintenanceJob = `budget-wait-${T}-maintenance`;
  const result = await recordRun(budgetJob, () => runWithBudgetWaiting(() => paidRequest(
    { service: name, purpose: "budget_wait_test", identity: { fixture: tag() } },
    async () => { paidCalls++; return { response: {} }; },
  )));
  await recordRun(maintenanceJob, async () => {
    await sql`UPDATE sources SET name='Free maintenance completed' WHERE id=${SOURCE}`;
    return { maintained: true };
  });
  assert.deepEqual(result, { waiting: true, reason: "budget", retryAt: expected.retryAt });
  assert.equal(paidCalls, 0, "the deferred call must not reach its provider");
  assert.ok(expected.retryAt! > new Date());
  const runs = await sql<{ job: string; status: string; detail: { waiting?: boolean; maintained?: boolean } }[]>`
    SELECT job,status,detail FROM job_runs WHERE job IN (${budgetJob},${maintenanceJob}) ORDER BY id`;
  assert.deepEqual(runs.map(row => [row.job, row.status]), [[budgetJob, "ok"], [maintenanceJob, "ok"]]);
  assert.equal(runs[0]!.detail.waiting, true);
  assert.equal(runs[1]!.detail.maintained, true);
  assert.equal((await sql`SELECT name FROM sources WHERE id=${SOURCE}`)[0]!.name, "Free maintenance completed");
});

test("an operator-stopped service has no invented reopening time", async () => {
  const name = await service(0);
  const result = await runWithBudgetWaiting(async () => { throw new BudgetExceededError(name, "stopped", 3600); });
  assert.deepEqual(result, { waiting: true, reason: "budget", retryAt: null });
});

test("an in-flight receipt is a bounded wait", async () => {
  const before = Date.now();
  const result = await runWithBudgetWaiting(async () => { throw new ReceiptBusyError("Receipt is in flight"); });
  assert.ok("waiting" in result && result.waiting);
  assert.equal(result.reason, "receipt-busy");
  assert.ok(result.retryAt!.getTime() >= before + 60_000);
  assert.ok(result.retryAt!.getTime() <= Date.now() + 60_000);
});

test("provider rejection, unusable output, unknown outcomes and lookalike messages still throw", async () => {
  const errors = [
    new ProviderRejectedError("provider returned HTTP 503", 503, true),
    new ModelOutputError("model returned unusable JSON"),
    new ReceiptUnknownError(123, "request outcome is unknown"),
    new Error("Budget for deepseek exhausted (day)"),
    new Error("Receipt 123 is in flight"),
  ];
  for (const error of errors) await assert.rejects(runWithBudgetWaiting(async () => { throw error; }), thrown => thrown === error);
});

test("priority waits include active work and ready retries through the 90-second boundary only", async () => {
  assert.deepEqual(ARTICLE_QUEUES, [QUEUES.fetchSource, QUEUES.fetchXShard, QUEUES.mpCheck, QUEUES.extractBody, QUEUES.analyze, QUEUES.republishSource]);
  assert.deepEqual(EVENT_QUEUES, [QUEUES.group, QUEUES.digest]);
  await ensureQueue(QUEUE, { policy: "standard" });
  await ensureQueue(OTHER_QUEUE, { policy: "standard" });
  const fixtures = [
    { queue: QUEUE, state: "created", seconds: -1 },
    { queue: QUEUE, state: "created", seconds: 90 },
    { queue: QUEUE, state: "retry", seconds: 90 },
    { queue: QUEUE, state: "active", seconds: 3600 },
    { queue: QUEUE, state: "created", seconds: 91 },
    { queue: QUEUE, state: "retry", seconds: 91 },
    ...["completed", "cancelled", "failed"].map(state => ({ queue: QUEUE, state, seconds: -1 })),
    { queue: OTHER_QUEUE, state: "created", seconds: -1 },
  ];
  const ids: string[] = [];
  for (const fixture of fixtures) {
    const id = await enqueue(fixture.queue, { fixture: T });
    assert.ok(id);
    ids.push(id); jobs.push(id);
  }
  await sql.begin(async tx => {
    for (const [index, fixture] of fixtures.entries()) {
      await tx`UPDATE pgboss.job SET state=${fixture.state}::pgboss.job_state,start_after=now()+${fixture.seconds}*interval '1 second'
        WHERE id=${ids[index]!}`;
    }
    assert.equal(await pendingPriorityWork([QUEUE], tx), 4);
    assert.equal(await pendingPriorityWork([OTHER_QUEUE], tx), 1);
    assert.equal(await pendingPriorityWork([QUEUE, OTHER_QUEUE], tx), 5);
    assert.equal(await pendingPriorityWork([], tx), 0);
  });
});

test("a near-due unqueued article preserves article priority without blocking event-only waits", async () => {
  await ensureQueue(QUEUES.analyze);
  const id = await article();
  assert.equal((await sql`SELECT id FROM pgboss.job WHERE data->>'articleId'=${id}`).length, 0,
    "this article has no queue job to keep the article stage open");
  await sql.begin(async tx => {
    // Other test files can leave new articles behind; compare only this fixture's contribution.
    const beforeArticles = await pendingPriorityWork(ARTICLE_QUEUES, tx);
    const beforeEvents = await pendingPriorityWork(EVENT_QUEUES, tx);
    await tx`UPDATE articles SET processing_state='new',created_at=now()-interval '4 minutes',
      processing_queued_at=NULL,processing_retry_at=now()+interval '60 seconds' WHERE id=${id}`;
    assert.equal(await pendingPriorityWork(ARTICLE_QUEUES, tx), beforeArticles + 1,
      "a retry due in one minute blocks article drain even without a pg-boss job");
    assert.equal(await pendingPriorityWork(EVENT_QUEUES, tx), beforeEvents,
      "event-only waits must not count article retry bookkeeping");
    await tx`UPDATE articles SET created_at=now() WHERE id=${id}`;
    assert.equal(await pendingPriorityWork(ARTICLE_QUEUES, tx), beforeArticles + 1,
      "a newly collected article already waiting to retry must keep priority before the three-minute safety-net age");
    await tx`UPDATE articles SET processing_retry_at=now()+interval '2 hours' WHERE id=${id}`;
    assert.equal(await pendingPriorityWork(ARTICLE_QUEUES, tx), beforeArticles,
      "a distant retry stays durable without holding this finite run open");
    await tx`UPDATE articles SET processing_state='analyzed',processing_retry_at=NULL WHERE id=${id}`;
  });
});

test("a backfill claim releases its exact database timestamp and saves the retry time", async () => {
  const id = await article();
  assert.equal(await claimResearchBackfill(id), true);
  const [claim] = await sql<{ at: Date }[]>`SELECT research_backfill_attempted_at AS at FROM articles WHERE id=${id}`;
  const retryAt = new Date(Date.now() + 3600_000);
  assert.equal(await releaseResearchBackfillClaim(id, claim!.at, retryAt), true);
  const [row] = await sql`SELECT research_backfill_attempted_at,research_retry_at FROM articles WHERE id=${id}`;
  assert.equal(row!.research_backfill_attempted_at, null);
  assert.equal(row!.research_retry_at.getTime(), retryAt.getTime());
  assert.equal(await releaseResearchBackfillClaim(id, claim!.at, new Date(retryAt.getTime() + 1000)), false);
  assert.equal((await sql`SELECT research_retry_at FROM articles WHERE id=${id}`)[0]!.research_retry_at.getTime(), retryAt.getTime());
});

test("releasing an old claim preserves a later reservation and its retry schedule", async () => {
  const id = await article();
  assert.equal(await claimResearchBackfill(id), true);
  const [claim] = await sql<{ at: Date }[]>`SELECT research_backfill_attempted_at AS at FROM articles WHERE id=${id}`;
  const later = new Date(claim!.at.getTime() + 1000), retryAt = new Date(Date.now() + 7200_000);
  await sql`UPDATE articles SET research_backfill_attempted_at=${later},research_retry_at=${retryAt} WHERE id=${id}`;
  try {
    assert.equal(await releaseResearchBackfillClaim(id, claim!.at, new Date(Date.now() + 60_000)), false);
    const [row] = await sql`SELECT research_backfill_attempted_at,research_retry_at FROM articles WHERE id=${id}`;
    assert.equal(row!.research_backfill_attempted_at.getTime(), later.getTime());
    assert.equal(row!.research_retry_at.getTime(), retryAt.getTime());
  } finally { await sql`UPDATE articles SET research_backfill_attempted_at=NULL WHERE id=${id}`; }
});

async function withBackfillProvider(run: (provider: Awaited<ReturnType<typeof stub>>, name: string) => Promise<void>, beforeReply?: () => Promise<void>) {
  const name = await service(100), model = `budget-wait-model-${tag()}`;
  const provider = await stub(async () => {
    await beforeReply?.();
    return { choices: [{ message: { content: JSON.stringify({ research: { areas: [], foci: [], evidenceStages: [], claims: {} } }) }, finish_reason: "stop" }] };
  });
  const environment = ["RESEARCH_BACKFILL_ENABLED", "MODEL_CALLS_ENABLED", "STRUCTURE_MODEL", "BUDGET_WAIT_TEST_BASE_URL", "BUDGET_WAIT_TEST_API_KEY"];
  const savedEnv = Object.fromEntries(environment.map(key => [key, process.env[key]]));
  const enabled = config.modelCallsEnabled;
  const keys = ["models.structure", "research.backfill.paused"];
  const settings = await sql<{ key: string; value: Record<string, unknown>; updated_at: Date }[]>`SELECT key,value,updated_at FROM settings WHERE key=ANY(${keys}::text[])`;
  MODELS[model] = { key: model, service: name, model: "local-test-model", baseUrlEnv: "BUDGET_WAIT_TEST_BASE_URL", apiKeyEnv: "BUDGET_WAIT_TEST_API_KEY", jsonMode: true };
  try {
    Object.assign(process.env, { RESEARCH_BACKFILL_ENABLED: "true", MODEL_CALLS_ENABLED: "true", STRUCTURE_MODEL: model,
      BUDGET_WAIT_TEST_BASE_URL: provider.url, BUDGET_WAIT_TEST_API_KEY: "local-test-only" });
    config.modelCallsEnabled = true;
    await sql`DELETE FROM settings WHERE key=ANY(${keys}::text[])`;
    invalidateModelCache();
    await run(provider, name);
  } finally {
    config.modelCallsEnabled = enabled;
    for (const [key, value] of Object.entries(savedEnv)) value === undefined ? delete process.env[key] : process.env[key] = value;
    await sql`DELETE FROM settings WHERE key=ANY(${keys}::text[])`;
    for (const row of settings) await sql`INSERT INTO settings(key,value,updated_at) VALUES(${row.key},${sql.json(row.value as never)},${row.updated_at})`;
    delete MODELS[model];
    invalidateModelCache();
    await provider.close();
  }
}

test("a retry deferred during free refresh cannot be consumed by a stale worker", async () => {
  const id = await article();
  const retry = new Date(Date.now() + 60 * 60 * 1000);
  await withBackfillProvider(async provider => {
    let refreshes = 0;
    const result = await backfillResearch({ articleIds: [id], enrichMaterial: async key => {
      refreshes++;
      assert.equal(await claimResearchBackfill(key), true);
      const [row] = await sql<{ at: Date }[]>`SELECT research_backfill_attempted_at AS at FROM articles WHERE id=${key}`;
      assert.equal(await releaseResearchBackfillClaim(key, row!.at, retry), true);
    } });
    assert.equal(refreshes, 1);
    const [saved] = await sql`SELECT research_retry_at,research_backfill_attempted_at FROM articles WHERE id=${id}`;
    assert.deepEqual([provider.hits(), result.processed, result.failed, saved!.research_backfill_attempted_at,
      saved!.research_retry_at?.getTime()], [0, 0, 0, null, retry.getTime()]);
    await sql`UPDATE articles SET research_retry_at=now()-interval '1 second' WHERE id=${id}`;
    const next = await backfillResearch({ articleIds: [id], enrichMaterial: async () => {} });
    assert.deepEqual([provider.hits(), next.processed, next.failed], [1, 1, 0]);
  });
});

test("a DOI merged by the first paper cannot spend a second slot on its alias", async () => {
  const ids = [await article(), await article()];
  await sql`UPDATE articles SET discovered_at=now()-interval '2 days' WHERE id=ANY(${ids}::text[])`;
  // Align candidate order and DOI reconciliation even when the scan direction changes.
  const rows = await sql<{ id: string }[]>`SELECT id FROM articles WHERE id=ANY(${ids}::text[]) ORDER BY id`;
  const first = rows[0]!.id, second = rows[1]!.id;
  await withBackfillProvider(async provider => {
    const result = await backfillResearch({ articleIds: [first, second], enrichMaterial: async id => {
      if (id === first) await sql`UPDATE articles SET bibliography=(SELECT bibliography FROM articles WHERE id=${second}) WHERE id=${first}`;
    } });
    const [alias] = await sql`SELECT canonical_article_id,research_backfill_attempted_at FROM articles WHERE id=${second}`;
    assert.equal(alias!.canonical_article_id, first);
    assert.deepEqual([provider.hits(), result.processed, result.failed, alias!.research_backfill_attempted_at], [1, 1, 0, null]);
  });
});

test("withdrawn, ineligible and newly queued papers are skipped at automatic admission", async () => {
  await withBackfillProvider(async provider => {
    for (const change of ["withdrawn", "ineligible", "requeued"]) {
      const id = await article();
      let refreshes = 0;
      const result = await backfillResearch({ articleIds: [id], enrichMaterial: async key => {
        refreshes++;
        if (change === "withdrawn") await sql`UPDATE publications SET visibility='withdrawn' WHERE article_id=${key}`;
        if (change === "ineligible") await sql`UPDATE publications SET eligible=false WHERE article_id=${key}`;
        if (change === "requeued") await sql`UPDATE articles SET processing_state='new' WHERE id=${key}`;
      } });
      const [row] = await sql`SELECT research_backfill_attempted_at FROM articles WHERE id=${id}`;
      assert.deepEqual([refreshes, provider.hits(), result.processed, result.failed, row!.research_backfill_attempted_at], [1, 0, 0, 0, null]);
    }
  });
});

test("a busy paper does not hold the daily lock or bypass an in-flight withdrawal", async () => {
  const busy = await article(), free = await article();
  await withBackfillProvider(async () => {
    await sql.begin(async tx => {
      await tx`SET LOCAL idle_in_transaction_session_timeout='5s'`;
      await tx`SELECT id FROM articles WHERE id=${busy} FOR UPDATE`;
      await tx`UPDATE publications SET visibility='withdrawn' WHERE article_id=${busy}`;
      assert.equal(await claimResearchBackfill(busy), false);
      assert.equal(await claimResearchBackfill(free), true);
    });
    assert.equal(await claimResearchBackfill(busy), false);
    const [saved] = await sql`SELECT research_backfill_attempted_at FROM articles WHERE id=${busy}`;
    assert.equal(saved!.research_backfill_attempted_at, null);
  });
});

test("budget-deferred backfill keeps free material updates readable without failure or daily-cap consumption", async () => {
  const id = await article();
  await withBackfillProvider(async (provider, name) => {
    await sql`UPDATE budgets SET per_minute=1 WHERE service=${name}`;
    await spendOne(name);
    const expected = await readServiceBudget(name);
    const usedBefore = (await sql`SELECT count(*)::int AS n FROM articles WHERE research_backfill_attempted_at>=now()-interval '24 hours'`)[0]!.n;
    assert.ok(usedBefore < 20, "this fixture must have room to reach the model budget check");
    let refreshed = 0;
    const result = await backfillResearch({ limit: 1, articleIds: [id], enrichMaterial: async articleId => {
      refreshed++;
      await sql`UPDATE articles SET bibliography=jsonb_set(bibliography,'{journal}','"Refreshed journal"') WHERE id=${articleId}`;
    } });
    assert.equal(refreshed, 1);
    assert.equal(result.processed, 0);
    assert.equal(result.failed, 0);
    assert.equal(result.waiting, true);
    assert.equal(result.deferred, 1);
    assert.equal(result.remainingDailyCapacity, 20 - usedBefore);
    assert.equal(provider.hits(), 0);
    assert.equal(await researchBackfillPaused(), false);
    const [row] = await sql`SELECT research_backfill_attempted_at,research_retry_at FROM articles WHERE id=${id}`;
    assert.equal(row!.research_backfill_attempted_at, null);
    assert.equal(row!.research_retry_at.getTime(), expected.retryAt!.getTime());
    const [publication] = await sql`SELECT visibility,eligible,research FROM publications WHERE article_id=${id}`;
    assert.equal(publication!.visibility, "public");
    assert.equal(publication!.eligible, true);
    assert.equal(publication!.research.bibliography.journal, "Refreshed journal");
    assert.equal((await sql`SELECT count(*)::int AS n FROM receipt_attempts WHERE service=${name}`)[0]!.n, 1);
  });
});

test("a refreshed paper resumes at the budget retry without waiting for the weekly check", async () => {
  const id = await article();
  await withBackfillProvider(async (provider, name) => {
    const options = { limit: 1, articleIds: [id], enrichMaterial: async () => {} };
    try {
      // A successful past run left a current profile. Age its check and claim.
      assert.equal((await backfillResearch(options)).processed, 1);
      assert.equal(provider.hits(), 1);
      await sql`UPDATE articles SET research_checked_at=now()-interval '8 days',
        research_backfill_attempted_at=now()-interval '8 days' WHERE id=${id}`;
      await sql`UPDATE budgets SET per_minute=1 WHERE service=${name}`;
      const updated = body + " Additional data were obtained in a separate cell culture experiment.";
      const delayed = await backfillResearch({ ...options, enrichMaterial: async () => {
        await sql`UPDATE articles SET research_checked_at=now(), research_abstract=${updated} WHERE id=${id}`;
      } });
      assert.equal(delayed.deferred, 1);
      assert.equal(provider.hits(), 1);
      const [deferred] = await sql`SELECT research_retry_at, research_backfill_attempted_at FROM articles WHERE id=${id}`;
      assert.ok(deferred!.research_retry_at);
      assert.equal(deferred!.research_backfill_attempted_at, null);
      await sql`UPDATE budgets SET per_minute=100 WHERE service=${name}`;
      await sql`UPDATE articles SET research_retry_at=now()+interval '1 hour' WHERE id=${id}`;
      assert.equal((await backfillResearch(options)).processed, 0);
      assert.equal(provider.hits(), 1);
      await sql`UPDATE articles SET research_retry_at=now() WHERE id=${id}`;
      assert.equal((await backfillResearch(options)).processed, 1);
      assert.equal(provider.hits(), 2);
      const [done] = await sql`SELECT research_retry_at FROM articles WHERE id=${id}`;
      assert.equal(done!.research_retry_at, null);
      assert.equal((await backfillResearch(options)).processed, 0);
      assert.equal(provider.hits(), 2);
    } finally {
      await sql`UPDATE articles SET research_backfill_attempted_at=NULL WHERE id=${id}`;
    }
  });
});

test("backfill reuses a completed receipt even after its provider budget is stopped", async () => {
  const id = await article();
  await withBackfillProvider(async (provider, name) => {
    const options = { limit: 1, articleIds: [id], enrichMaterial: async () => {} };
    const first = await backfillResearch(options);
    assert.equal(first.processed, 1);
    assert.equal(provider.hits(), 1);
    await sql`UPDATE budgets SET per_minute=0 WHERE service=${name}`;
    // Require extraction again with identical material: its durable receipt remains reusable.
    await sql`UPDATE articles SET research_backfill_attempted_at=NULL,research_enriched_at=NULL,
      research_processing_version=NULL,research_profile=NULL WHERE id=${id}`;
    const second = await backfillResearch(options);
    assert.equal(second.processed, 1);
    assert.equal(second.failed, 0);
    assert.equal(second.waiting, false);
    assert.equal(second.deferred, 0);
    assert.equal(provider.hits(), 1);
    assert.equal((await sql`SELECT count(*)::int AS n FROM receipt_attempts WHERE service=${name}`)[0]!.n, 1);
    await sql`UPDATE articles SET research_backfill_attempted_at=NULL WHERE id=${id}`;
  });
});

// A failing audit insert must not make a rejected manual operation effective.
async function pauseRow() {
  return (await sql`SELECT value,updated_at::text AS stamp FROM settings WHERE key='research.backfill.paused'`)[0];
}

test("manual resume rolls back the whole setting when audit fails", async () => {
  await withBackfillProvider(async () => {
    await setResearchBackfillPaused(true, "keep this pause", T);
    const before = await pauseRow();
    await assert.rejects(setResearchBackfillPaused(false, "resume", null as unknown as string), { code: "23502" });
    assert.deepEqual(await pauseRow(), before);
    assert.equal(await researchBackfillPaused(), true);
  });
});

test("rejected manual pause preserves an absent setting and rejects malformed reasons", async () => {
  await withBackfillProvider(async () => {
    await assert.rejects(setResearchBackfillPaused(true, "pause", null as unknown as string), { code: "23502" });
    assert.equal(await pauseRow(), undefined);
    for (const reason of ["   ", {} as string]) {
      await assert.rejects(setResearchBackfillPaused(true, reason, T), { statusCode: 400 });
    }
    assert.equal(await pauseRow(), undefined);
  });
});

test("manual backfill toggles record the state on both sides of each commit", async () => {
  await withBackfillProvider(async () => {
    const actor = tag();
    await setResearchBackfillPaused(true, "waiting", actor);
    assert.equal(await researchBackfillPaused(), true);
    await setResearchBackfillPaused(false, "reviewed", actor);
    assert.deepEqual((await pauseRow())!.value, { paused: false, reason: "reviewed" });
    const rows = await sql`SELECT reason,before,after FROM audit_log WHERE actor=${actor} AND action='research.backfill.pause'
      AND subject='research.backfill' ORDER BY id`;
    assert.deepEqual([...rows], [
      { reason: "waiting", before: { paused: false }, after: { paused: true } },
      { reason: "reviewed", before: { paused: true }, after: { paused: false } },
    ]);
  });
});

test("a pause committed during free refresh prevents a new claim and preserves weekly review eligibility", async () => {
  const id = await article();
  await withBackfillProvider(async (provider, name) => {
    const initial = await backfillResearch({ articleIds: [id], enrichMaterial: async () => {} });
    assert.equal(initial.processed, 1);
    const hits = provider.hits();
    assert.equal(hits, 1);
    await sql`UPDATE articles SET research_backfill_attempted_at=NULL,research_checked_at=now()-interval '8 days' WHERE id=${id}`;
    const result = await backfillResearch({ articleIds: [id], enrichMaterial: async (key, options) => {
      assert.equal(options?.deferCheck, true);
      await sql`UPDATE articles SET bibliography=jsonb_set(bibliography,'{journal}','"New journal"') WHERE id=${key}`;
      await setResearchBackfillPaused(true, "hold", T);
    } });
    assert.equal(provider.hits(), hits);
    assert.equal(result.processed, 0);
    assert.equal(result.failed, 0);
    const [r] = await sql`SELECT research_backfill_attempted_at,research_retry_at FROM articles WHERE id=${id}`;
    assert.equal(r!.research_backfill_attempted_at, null);
    assert.equal(r!.research_retry_at, null);
    assert.equal((await sql`SELECT count(*)::int AS n FROM receipts WHERE service=${name}`)[0]!.n, 1);
    assert.equal((await sql`SELECT count(*)::int AS n FROM receipt_attempts WHERE service=${name}`)[0]!.n, 1);
    await setResearchBackfillPaused(false, "reviewed", T);
    const retry = await backfillResearch({ articleIds: [id], enrichMaterial: async () => {} });
    assert.equal(retry.processed, 1);
    assert.equal(provider.hits(), hits + 1);
    assert.equal((await backfillResearch({ articleIds: [id], enrichMaterial: async () => {} })).processed, 0);
  });
});

test("an existing reservation survives pause and a later claim is denied until resume", async () => {
  const first = await article(), second = await article();
  await withBackfillProvider(async () => {
    assert.equal(await claimResearchBackfill(first), true);
    await setResearchBackfillPaused(true, "hold", T);
    assert.equal(await claimResearchBackfill(second), false);
    const [row] = await sql`SELECT research_backfill_attempted_at AS at FROM articles WHERE id=${first}`;
    assert.ok(row!.at);
    await setResearchBackfillPaused(false, "reviewed", T);
    assert.equal(await claimResearchBackfill(second), true);
  });
});

async function waitForLockContender(tx: Tx) {
  let blocked = false;
  for (let i = 0; i < 100 && !blocked; i++) {
    const [row] = await tx`SELECT EXISTS (SELECT 1 FROM pg_locks
      WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS blocked`;
    blocked = row!.blocked;
    if (!blocked) await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(blocked, "fixture did not observe lock contention");
}

for (const change of ["abstract", "editorial bibliography", "revision"] as const) {
  test(`backfill skips stale ${change} after waiting for the daily lock`, async () => {
    const id = await article();
    await withBackfillProvider(async (provider, name) => {
      let task: ReturnType<typeof backfillResearch> | undefined;
      try {
        await sql.begin(async tx => {
          await tx`SELECT pg_advisory_xact_lock(hashtext('research_backfill_daily'))`;
          task = backfillResearch({ articleIds: [id], enrichMaterial: async () => {} });
          void task.catch(() => {});
          await waitForLockContender(tx);
          if (change === "abstract") {
            await tx`UPDATE articles SET research_abstract=${body + " A corrected abstract."} WHERE id=${id}`;
          } else if (change === "editorial bibliography") {
            await tx`INSERT INTO editorial_overrides(article_id,fields,reason)
              SELECT id,jsonb_build_object('researchBibliography',bibliography || '{"journal":"Corrected journal"}'::jsonb),
                'Bibliographic correction during claim' FROM articles WHERE id=${id}`;
          } else {
            await tx`UPDATE articles SET revision=revision+1 WHERE id=${id}`;
          }
        });
      } finally {
        if (task) await task;
      }
      assert.ok(task);
      const result = await task;
      const [saved] = await sql`SELECT research_backfill_attempted_at,research_retry_at FROM articles WHERE id=${id}`;
      const [attempts] = await sql`SELECT count(*)::int AS n FROM receipt_attempts WHERE service=${name}`;
      assert.deepEqual([provider.hits(), attempts!.n, result.processed, result.failed, saved!.research_backfill_attempted_at,
        saved!.research_retry_at], [0, 0, 0, 0, null, null]);
      if (change !== "revision") {
        const fresh = await backfillResearch({ articleIds: [id], enrichMaterial: async () => {} });
        assert.deepEqual([provider.hits(), fresh.processed, fresh.failed], [1, 1, 0]);
      }
    });
  });
}

for (const owner of ["active", "deferred", "unchanged"] as const) {
  test(`a failed free refresh respects the ${owner} retry schedule`, async () => {
    const id = await article();
    // Retain precision below a JS Date millisecond when comparing old due markers.
    await sql`UPDATE articles SET research_retry_at=date_trunc('second',now()) - interval '2.123456 seconds',
      research_backfill_attempted_at=date_trunc('second',now()) - interval '26 hours 0.123456 seconds' WHERE id=${id}`;
    const [original] = await sql`SELECT research_retry_at::text AS retry FROM articles WHERE id=${id}`;
    const retry = new Date(Date.now() + 3_600_000);
    await withBackfillProvider(async provider => {
      let claimed = false, released = false, refreshed = false;
      const result = await backfillResearch({ articleIds: [id], enrichMaterial: async key => {
        if (owner !== "unchanged") {
          claimed = await claimResearchBackfill(key);
          if (owner === "deferred") {
            const [row] = await sql`SELECT research_backfill_attempted_at AS at FROM articles WHERE id=${key}`;
            released = await releaseResearchBackfillClaim(key, row!.at, retry);
          }
        }
        refreshed = true;
        throw new Error("free refresh failed");
      } });
      assert.deepEqual([refreshed, claimed, released, provider.hits(), result.failed, result.processed],
        [true, owner !== "unchanged", owner === "deferred", 0, 1, 0]);
      const [saved] = await sql`SELECT research_retry_at AS retry, research_retry_at::text AS exact,
        research_backfill_attempted_at AS at, research_retry_at BETWEEN now()+interval '23 hours 59 minutes' AND
        now()+interval '24 hours' AS delayed FROM articles WHERE id=${id}`;
      if (owner === "active") {
        assert.ok(saved!.at);
        assert.equal(saved!.exact, original!.retry);
      } else if (owner === "deferred") {
        assert.equal(saved!.at, null);
        assert.equal(saved!.retry.getTime(), retry.getTime());
      } else {
        assert.equal(saved!.delayed, true);
      }
    });
  });
}

for (const rescheduled of [false, true]) {
  test(`post-claim material change respects ${rescheduled ? "new" : "original"} retry ownership`, async () => {
    const id = await article();
    await sql`UPDATE articles SET research_retry_at=date_trunc('second',now()) - interval '1.123456 seconds' WHERE id=${id}`;
    const retry = new Date(Date.now() + 3_600_000);
    let changed = false;
    await withBackfillProvider(async provider => {
      const result = await backfillResearch({ articleIds: [id], enrichMaterial: async () => {} });
      const [saved] = await sql`SELECT research_enriched_at, research_backfill_attempted_at, research_retry_at,
        research_retry_at BETWEEN now()+interval '23 hours 59 minutes' AND now()+interval '24 hours' AS delayed
        FROM articles WHERE id=${id}`;
      assert.deepEqual([changed, provider.hits(), result.processed, result.failed, saved!.research_enriched_at],
        [true, 1, 0, 1, null]);
      assert.ok(saved!.research_backfill_attempted_at);
      if (rescheduled) assert.equal(saved!.research_retry_at.getTime(), retry.getTime());
      else assert.equal(saved!.delayed, true);
    }, async () => {
      await sql`UPDATE articles SET research_abstract=${body + " Corrected after claim."},
        research_retry_at=${rescheduled ? sql`${retry}` : sql`research_retry_at`} WHERE id=${id}`;
      changed = true;
    });
  });
}

test("a blocked claimant checks the pause in a fresh statement after the daily lock", async () => {
  const id = await article();
  await withBackfillProvider(async () => {
    let claim: Promise<boolean> | undefined;
    try {
      await sql.begin(async tx => {
        await tx`SELECT pg_advisory_xact_lock(hashtext('research_backfill_daily'))`;
        claim = claimResearchBackfill(id);
        void claim.catch(() => {});
        await waitForLockContender(tx);
        await tx`INSERT INTO settings(key,value) VALUES('research.backfill.paused','{"paused":true}')`;
      });
    } finally {
      if (claim) assert.equal(await claim, false);
    }
  });
});

test("auto-pause preserves a manual pause entered on the third failure", async () => {
  const ids = [await article(), await article(), await article(), await article()];
  await withBackfillProvider(async provider => {
    let calls = 0;
    const result = await backfillResearch({ articleIds: ids, enrichMaterial: async () => {
      if (++calls === 3) await setResearchBackfillPaused(true, "operator hold", T);
      throw new Error("local lookup failure");
    } });
    assert.equal(result.failed, 3);
    assert.equal(calls, 3);
    assert.equal(provider.hits(), 0);
    assert.deepEqual((await pauseRow())!.value, { paused: true, reason: "operator hold" });
  });
});

test("a failed automatic audit leaves protection active and surfaces the failure", async () => {
  const ids = [await article(), await article(), await article(), await article()];
  await withBackfillProvider(async provider => {
    let calls = 0;
    // This file runs serially against a throwaway local database only.
    await sql`ALTER TABLE audit_log ADD CONSTRAINT test_backfill_auto_pause_audit
      CHECK (actor <> 'research.backfill' OR action <> 'research.backfill.pause') NOT VALID`;
    try {
      await assert.rejects(backfillResearch({ articleIds: ids, enrichMaterial: async () => {
        calls++;
        throw new Error("local lookup failure");
      } }), { code: "23514" });
      assert.equal(calls, 3);
      assert.equal(await researchBackfillPaused(), true);
      assert.equal((await backfillResearch({ articleIds: ids })).disabled, true);
      assert.equal(provider.hits(), 0);
    } finally {
      await sql`ALTER TABLE audit_log DROP CONSTRAINT test_backfill_auto_pause_audit`;
    }
  });
});

test("Nature and Europe PMC update free material without closing a deferred review", async () => {
  const saved = getGlobalDispatcher();
  const savedPrivate = config.allowPrivateNetworkFetch, savedProxy = config.egressProxyUrl;
  const mock = new MockAgent();
  mock.disableNetConnect();
  setGlobalDispatcher(mock);
  try {
    config.allowPrivateNetworkFetch = true;
    config.egressProxyUrl = "";
    for (const kind of ["nature", "europepmc"]) {
      const id = await article(), url = "https://www.nature.com/articles/" + id;
      const [record] = await sql`SELECT title,bibliography->>'doi' AS doi FROM articles WHERE id=${id}`;
      const { title, doi } = record!;
      if (kind === "nature") await sql`UPDATE articles SET url=${url} WHERE id=${id}`;
      await sql`UPDATE articles SET research_checked_at=now()-interval '8 days' WHERE id=${id}`;
      const checked = async () => (await sql`SELECT research_checked_at::text AS stamp,bibliography->>'journal' AS journal
        FROM articles WHERE id=${id}`)[0]!;
      const initial = await checked();
      for (const defer of [true, false]) {
        const journal = defer ? "Deferred journal" : "Default journal";
        if (kind === "nature") {
          mock.get("https://www.nature.com").intercept({path: new URL(url).pathname})
            .reply(200, `<meta name="citation_title" content="${title}"><meta name="citation_doi" content="${doi}">
              <meta name="citation_journal_title" content="${journal}"><div id="Abs1-content">${body}</div>`);
        } else {
          mock.get("https://www.ebi.ac.uk").intercept({path: /^\/europepmc\/webservices\/rest\/search\?/})
            .reply(200, { resultList: { result: [{ title,doi,abstractText:body,journalInfo:{journal:{title:journal}} }] } });
        }
        if (defer) await enrichResearchMaterial(id, { deferCheck: true });
        else await enrichResearchMaterial(id);
        const row = await checked();
        assert.equal(row.journal, journal);
        if (defer) assert.equal(row.stamp, initial.stamp);
        else assert.notEqual(row.stamp, initial.stamp);
      }
    }
    mock.assertNoPendingInterceptors();
  } finally {
    config.allowPrivateNetworkFetch = savedPrivate;
    config.egressProxyUrl = savedProxy;
    setGlobalDispatcher(saved);
    await mock.close();
  }
});

test("an overlapping manual operation audits the state committed by the previous lock holder", async () => {
  await withBackfillProvider(async () => {
    const actor = tag();
    let resume: Promise<{ paused: boolean }> | undefined;
    try {
      await sql.begin(async tx => {
        await tx`SELECT pg_advisory_xact_lock(hashtext('research_backfill_daily'))`;
        resume = setResearchBackfillPaused(false, "reviewed after lock", actor);
        void resume.catch(() => {});
        await waitForLockContender(tx);
        await tx`INSERT INTO settings(key,value) VALUES('research.backfill.paused','{"paused":true}')`;
      });
    } finally {
      if (resume) await resume;
    }
    assert.equal(await researchBackfillPaused(), false);
    const rows = await sql`SELECT before,after FROM audit_log WHERE actor=${actor} AND action='research.backfill.pause'`;
    assert.deepEqual([...rows], [{ before: { paused: true }, after: { paused: false } }]);
  });
});

test("three consecutive failures durably auto-pause with exactly one transition", async () => {
  const ids = [await article(), await article(), await article(), await article()];
  await withBackfillProvider(async provider => {
    const [count] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM audit_log WHERE actor='research.backfill'
      AND action='research.backfill.pause' AND subject='research.backfill'`;
    let calls = 0;
    const failed = await backfillResearch({ articleIds: ids, enrichMaterial: async () => {
      calls++;
      throw new Error("local lookup failure");
    } });
    assert.equal(failed.failed, 3);
    assert.equal(calls, 3);
    assert.equal(provider.hits(), 0);
    assert.equal((await backfillResearch({ articleIds: ids })).disabled, true);
    const rows = await sql`SELECT before,after,reason FROM audit_log WHERE actor='research.backfill'
      AND action='research.backfill.pause' AND subject='research.backfill' ORDER BY id DESC`;
    assert.equal(rows.length, count!.n + 1);
    assert.deepEqual(rows[0]!.before, { paused: false });
    assert.deepEqual(rows[0]!.after, { paused: true });
    assert.deepEqual((await pauseRow())!.value, { paused: true, reason: rows[0]!.reason });
  });
});
