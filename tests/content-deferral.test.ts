// Real worker bookkeeping and PostgreSQL. Gate model results and inject post-commit errors.
import { gate, tag } from "./setup.ts";
import { registerHooks } from "node:module";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { PgBoss } from "pg-boss";
import { sql, closeDb, type Db } from "@aihot/backend/db";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { BudgetExceededError, ReceiptBusyError, ReceiptSupersededError, ReceiptUnknownError, paidRequest } from "@aihot/backend/providers/receipts";

const fixture = globalThis as typeof globalThis & { syntheticAnalysis?: () => Promise<unknown>; breakPublish?: boolean };
const mock = "data:text/javascript," + encodeURIComponent(
  "export class AnalysisInterruptedError extends Error{}; export const analyzeArticle=()=>globalThis.syntheticAnalysis()");
const publisher = "data:text/javascript," + encodeURIComponent(
  "export async function publishArticle(){ if(globalThis.breakPublish) throw Error('fixture publish error') }");
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "../editorial/analyze.ts" && context.parentURL?.endsWith("/jobs/content.ts")) {
      return { url: mock, shortCircuit: true };
    }
    if (specifier === "../publication/publish.ts" && context.parentURL?.endsWith("/jobs/content.ts")) {
      return { url: publisher, shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const { registerContentJobs } = await import("@aihot/backend/jobs/content");
hooks.deregister();
const sourceId = "deferral-" + tag();
let handle: (jobs: { data: { articleId: string } }[]) => Promise<{ state: string }>;

before(async () => {
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(process.env.DATABASE_URL!).hostname));
  process.env.COLLECT_ENABLED = "false";
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,next_fetch_at)
    VALUES(${sourceId},'Fixture','rss','T1','editorial','2100-01-01')`;
  await registerContentJobs({
    work: async (_queue: string, _options: unknown, callback: typeof handle) => { handle = callback; },
  } as unknown as PgBoss);
});
after(async () => {
  delete fixture.syntheticAnalysis;
  await sql`UPDATE articles SET processing_state='skipped', processing_error=NULL WHERE source_id=${sourceId}`;
  await sql`DELETE FROM receipts WHERE service=${sourceId}`;
  await stopBoss();
  await closeDb();
});

async function article() {
  const n = tag();
  const { articleId } = await upsertMaterial({ sourceId, title: "Paper " + n, url: "https://example.invalid/" + n,
    via: "fetch", bodyText: "Content", bodyStatus: "ok" });
  return articleId;
}
async function state(id: string) {
  const [row] = await sql`SELECT processing_state AS state, processing_error AS message, processing_attempts AS tries,
    processing_retry_at::text AS retry, processing_queued_at::text AS queued FROM articles WHERE id=${id}`;
  return row;
}
async function pending(id: string, result: unknown) {
  const entered = gate(), release = gate();
  fixture.syntheticAnalysis = async () => {
    entered.open();
    await release.promise;
    if (result instanceof Error) throw result;
    return result;
  };
  const job = handle([{ data: { articleId: id } }]);
  await Promise.race([entered.promise, job.then(() => assert.fail("analysis not reached"))]);
  return () => { release.open(); return job; };
}
async function commit(tx: Db, id: string, status = "analyzed", revision = 1) {
  const [row] = await tx`INSERT INTO analyses(article_id,input_revision,origin,relevance)
    VALUES(${id},${revision},'model',${status === "analyzed" ? "pass" : "block"}) RETURNING id`;
  await tx`UPDATE articles SET processing_state=${status}, processing_error=NULL WHERE id=${id}`;
  return row.id;
}
async function lost(id: string) {
  const req = { service: sourceId, purpose: "structure_article", subject: "article:" + id + "@1", identity: { key: tag() } };
  await assert.rejects(paidRequest(req, async () => { throw Error("fixture"); }), /fixture/);
  const [row] = await sql`SELECT id FROM receipts WHERE subject=${req.subject} AND service=${sourceId}`;
  return { req, receiptId: row.id as number, error: new ReceiptUnknownError(row.id, "unknown") };
}

const busy = new ReceiptBusyError("busy");
for (const [label, error] of [["busy", busy], ["superseded", new ReceiptSupersededError("superseded")],
  ["budget", new BudgetExceededError("fixture", "day", 600)]] as const) {
  for (const status of ["analyzed", "blocked", "unknown"]) {
    test(`${label} cannot demote a later ${status} result`, async () => {
      const id = await article(), resume = await pending(id, error);
      if (status === "unknown") {
        const loss = await lost(id);
        assert.equal((await (await pending(id, loss.error))()).state, "unknown-receipt");
        await assert.rejects(paidRequest(loss.req, async () => assert.fail()), ReceiptUnknownError);
      } else await sql.begin((tx) => commit(tx, id, status));
      const current = await state(id);
      assert.equal(current.state, status === "unknown" ? "failed" : status);
      assert.equal((await resume()).state, "stale");
      assert.deepEqual(await state(id), current);
    });
  }
  test(`${label} still retries same-revision material updated during the job`, async () => {
    const id = await article();
    await sql.begin((tx) => commit(tx, id));
    const resume = await pending(id, error);
    await sql`UPDATE articles SET research_abstract='New material' WHERE id=${id}`;
    // A delayed result with the old material is kept in the audit history only.
    await sql`INSERT INTO analyses(article_id,input_revision,origin,relevance,output)
      VALUES(${id},1,'model','block','{"stale":true}')`;
    assert.equal((await resume()).state, "waiting");
    const row = await state(id);
    assert.equal(row.state, "new");
    assert.equal(row.tries, 0);
    assert.ok(new Date(row.retry) > new Date());
  });
}

test("same terminal state and timestamps still detect a new analysis", async () => {
  const id = await article();
  await sql.begin((tx) => commit(tx, id));
  const resume = await pending(id, busy);
  await sql.begin((tx) => commit(tx, id));
  assert.equal((await resume()).state, "stale");
  assert.equal((await state(id)).state, "analyzed");
});

test("an unchanged state does not erase a new queue timestamp one microsecond later", async () => {
  const id = await article();
  await sql`UPDATE articles SET processing_queued_at='2026-01-01 00:00:00.000001+00' WHERE id=${id}`;
  const resume = await pending(id, busy);
  await sql`UPDATE articles SET processing_queued_at=processing_queued_at + interval '1 microsecond' WHERE id=${id}`;
  const current = await state(id);
  assert.equal((await resume()).state, "stale");
  assert.deepEqual(await state(id), current);
});

test("stale completion cannot erase a later budget wait", async () => {
  const id = await article(), resume = await pending(id, { stale: true, output: { relevance: "unknown" } });
  await (await pending(id, new BudgetExceededError("fixture", "day", 600)))();
  const current = await state(id);
  assert.ok(current.retry);
  await resume();
  assert.deepEqual(await state(id), current);
});

test("success clears its own timestamps and preserves a subsequent wait", async () => {
  for (const changed of [false, true]) {
    const id = await article();
    await sql`UPDATE articles SET processing_queued_at=now(), processing_attempts=1 WHERE id=${id}`;
    const output = { analysisId: 0, stale: false, output: { relevance: "unknown" } };
    const resume = await pending(id, output);
    output.analysisId = await sql.begin((tx) => commit(tx, id));
    if (changed) await sql`UPDATE articles SET processing_state='new', processing_retry_at=now() WHERE id=${id}`;
    const current = await state(id);
    await resume();
    const row = await state(id);
    if (changed) assert.deepEqual(row, current);
    else assert.deepEqual(row, { ...current, queued: null, tries: 0 });
  }
});

test("billing review between an unknown outcome and recording the error cannot re-block the article", async () => {
  const id = await article(), loss = await lost(id), resume = await pending(id, loss.error);
  const { releaseReceipt } = await import("@aihot/backend/admin/runs");
  await releaseReceipt(loss.receiptId, { billed: false, note: "fixture checked", attempt: 1 }, "admin:1");
  assert.equal((await resume()).state, "stale");
  assert.equal((await state(id)).state, "new");
});

test("an unresolved outcome blocks retries, a late answer allows the following step to wait", async () => {
  const id = await article(), loss = await lost(id);
  await (await pending(id, loss.error))();
  assert.equal((await (await pending(id, busy))()).state, "unknown-receipt");
  assert.equal((await state(id)).state, "failed");
  await sql`UPDATE receipts SET status='received', response='{}' WHERE id=${loss.receiptId}`;
  assert.equal((await (await pending(id, busy))()).state, "waiting");
  assert.equal((await state(id)).state, "new");
});

test("normal retryable errors still get a retry and an older one cannot charge it twice", async () => {
  const id = await article(), resume = await pending(id, Error("late"));
  assert.equal((await (await pending(id, Error("now")))()).state, "retrying");
  const current = await state(id);
  assert.equal(current.tries, 1);
  assert.equal((await resume()).state, "stale");
  assert.deepEqual(await state(id), current);
});

test("a publication failure after our own current commit remains retryable across a concurrent wait or revision", async () => {
  for (const change of ["none", "wait", "revision"]) {
    const id = await article();
    const output = { analysisId: 0, stale: false, output: { relevance: "unknown" } };
    const resume = await pending(id, output);
    // Fail publication only after the job has passed its initial, pre-analysis publish step.
    if (change === "wait") await sql`UPDATE articles SET processing_retry_at=now() WHERE id=${id}`;
    if (change === "revision") await sql`UPDATE articles SET revision=2 WHERE id=${id}`;
    output.analysisId = await sql.begin((tx) => commit(tx, id, "analyzed", change === "revision" ? 2 : 1));
    fixture.breakPublish = true;
    try {
      if (change === "none") {
        assert.equal((await resume()).state, "retrying");
        assert.equal((await state(id)).tries, 1);
      } else {
        const current = await state(id);
        await assert.rejects(resume(), /fixture publish error/);
        assert.deepEqual(await state(id), current);
      }
    } finally { delete fixture.breakPublish; }
  }
});
