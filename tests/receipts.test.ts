// Paid requests: an answer already received is reused, every request actually sent counts against the
// budget (retries of one logical request included), unknown outcomes wait for explicit billing review, and the
// valve stops calls before they are sent.
import { stub, tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { z } from "zod";
import { config } from "@aihot/backend/config";
import { closeDb, sql } from "@aihot/backend/db";
import { chatJson, ModelOutputError } from "@aihot/backend/providers/llm";
import { embeddingsAvailable } from "@aihot/backend/providers/embeddings";
import { BudgetExceededError, completeReceipt, completeReceipts, markStalePendingReceipts, paidRequest, ProviderRejectedError, ReceiptBusyError, ReceiptSupersededError, ReceiptUnknownError, rejectReceivedResponse } from "@aihot/backend/providers/receipts";
import { releaseReceipt, runsOverview } from "@aihot/backend/admin/runs";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { stopBoss, getBoss } from "@aihot/backend/jobs/queue";

const usage = { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 };
let answer: (hit: number) => string = () => '{"ok":true}';
let finishReason: 'stop' | 'length' | undefined;
const provider = await stub((hit) => ({ id: `stub-${hit}`, choices: [{ message: { content: answer(hit) },finish_reason:finishReason }], usage }));
process.env.DEEPSEEK_BASE_URL = `${provider.url}/v1`;
process.env.DEEPSEEK_API_KEY = "test-key";

const ask = (subject: string) =>
  chatJson({ model: "deepseek-flash", purpose: "invariant_test", subject, promptVersion: "t1", system: "s", user: `input ${subject}`, schema: z.object({ ok: z.boolean() }) });

let savedBudget: { per_minute: number; per_hour: number; per_day: number } | undefined;
let savedReserve: Record<string, unknown> | undefined;
before(async () => {
  [savedBudget] = await sql<{ per_minute: number; per_hour: number; per_day: number }[]>`SELECT per_minute, per_hour, per_day FROM budgets WHERE service = 'deepseek'`;
  // This suite isolates total-cap behavior; the new reserve policy has its own
  // full paid-request/concurrency suite and is restored before later files run.
  const [reserve] = await sql`SELECT value FROM settings WHERE key='processing.request-reserve'`;
  savedReserve = reserve?.value;
  if (savedReserve) await sql`UPDATE settings SET value=${sql.json({ ...savedReserve, enabled: false })} WHERE key='processing.request-reserve'`;
});
after(async () => {
  if (savedBudget) await sql`UPDATE budgets SET per_minute = ${savedBudget.per_minute}, per_hour = ${savedBudget.per_hour}, per_day = ${savedBudget.per_day} WHERE service = 'deepseek'`;
  if (savedReserve) await sql`UPDATE settings SET value=${sql.json(savedReserve as never)} WHERE key='processing.request-reserve'`;
  await provider.close();
  await stopBoss();
  await closeDb();
});

test("the migrations seed a budget for every paid service", async () => {
  const rows = await sql<{ service: string }[]>`SELECT service FROM budgets`;
  const services = new Set(rows.map((r) => r.service));
  for (const s of ["jina", "socialdata", "dajiala", "zhipu", "deepseek", "mimo", "dashscope"]) assert.ok(services.has(s), `no budget for ${s}`);
});

test("an answer already received is reused instead of bought again", async () => {
  answer = () => '{"ok":true}';
  const subject = `reuse-${tag()}`;
  const before = provider.hits();
  const first = await ask(subject);
  const second = await ask(subject);
  assert.equal(provider.hits() - before, 1);
  assert.equal(first.reused, false);
  assert.equal(second.reused, true);
  assert.equal(second.receiptId, first.receiptId);
  assert.equal(first.attempt, 1);
  assert.equal(second.attempt, first.attempt);
  await completeReceipt(sql, second);
  assert.equal((await ask(subject)).reused, true);
  assert.equal(provider.hits() - before, 1);
});

test("a missing outer brace is recovered and reused only after a normal provider finish", async () => {
  answer=()=>JSON.stringify({ok:true,nested:{value:'Complete value with } and "quotes".'}}).slice(0,-1);
  const subject=`envelope-${tag()}`,before=provider.hits();
  try {
    finishReason='stop';assert.equal((await ask(subject)).data.ok,true);assert.equal((await ask(subject)).reused,true);assert.equal(provider.hits()-before,1);
    finishReason='length';await assert.rejects(ask(`truncated-${tag()}`),ModelOutputError);assert.equal(provider.hits()-before,2);
  }finally{finishReason=undefined;}
});

test("research monitoring counts paid retries and keeps an unreported bill unknown", async () => {
  await getBoss();
  const before=await runsOverview(),subject=`research-usage-${tag()}`;
  const request=()=>chatJson({model:'deepseek-flash',purpose:'research_backfill',subject,promptVersion:'usage-test',system:'Return JSON',user:subject,schema:z.object({ok:z.boolean()})});
  answer=()=>"not JSON";
  await assert.rejects(request(),ModelOutputError);await assert.rejects(request(),ModelOutputError);
  const after=await runsOverview();assert.equal(after.research.requests-before.research.requests,2);assert.equal(after.research.cost,null);
});

test("retries of unusable answers stop at the budget, and every request sent is counted", async () => {
  answer = () => "sorry, not json";
  const subject = `budget-${tag()}`;
  // Leave room for exactly two more requests in every window.
  const [c] = await sql<{ minute: number; hour: number; day: number }[]>`
    SELECT count(*) FILTER (WHERE started_at > now() - interval '1 minute')::int AS minute,
           count(*) FILTER (WHERE started_at > now() - interval '1 hour')::int AS hour,
           count(*)::int AS day
    FROM receipt_attempts WHERE service = 'deepseek' AND origin = 'live' AND started_at > now() - interval '1 day'`;
  await sql`UPDATE budgets SET per_minute = ${c!.minute + 2}, per_hour = ${c!.hour + 2}, per_day = ${c!.day + 2} WHERE service = 'deepseek'`;

  const before = provider.hits();
  const outcomes: string[] = [];
  const unusableReceiptIds: number[] = [];
  for (let i = 0; i < 5; i++) {
    // What a job retry does: the same logical request again.
    await ask(subject).then(
      () => outcomes.push("ok"),
      (error: unknown) => {
        if (error instanceof ModelOutputError) {
          assert.ok(error.receiptId, "a paid unusable response exposes its receipt");
          unusableReceiptIds.push(error.receiptId);
          outcomes.push("unusable");
        } else {
          outcomes.push(error instanceof BudgetExceededError ? "budget" : String(error));
        }
      },
    );
  }
  assert.equal(provider.hits() - before, 2, "requests sent");
  assert.deepEqual(outcomes, ["unusable", "unusable", "budget", "budget", "budget"]);
  assert.equal(new Set(unusableReceiptIds).size, 1, "retries keep the same logical receipt");
  const attempts = await sql<{ status: string; tokens: number }[]>`
    SELECT a.status, (a.usage->>'total_tokens')::int AS tokens
    FROM receipt_attempts a JOIN receipts r ON r.id = a.receipt_id WHERE r.subject = ${subject} ORDER BY a.attempt`;
  assert.deepEqual(attempts.map((a) => a.tokens), [100, 100], "each attempt keeps its own usage");
});

test("with the valve off nothing is sent", async () => {
  config.modelCallsEnabled = false;
  try {
    const before = provider.hits();
    await assert.rejects(ask(`valve-${tag()}`), /disabled/);
    assert.equal(provider.hits(), before);
    process.env.DASHSCOPE_API_KEY = "test-key";
    assert.equal(embeddingsAvailable(), false);
  } finally {
    config.modelCallsEnabled = true;
    delete process.env.DASHSCOPE_API_KEY;
  }
});

test("long-lived unknown requests stay blocked through repeated recovery without consuming budget", async () => {
  const req = { service: "invariant-unbudgeted", purpose: "invariant_test", subject: `lost-${tag()}`, identity: { lost: tag() } };
  let sent = 0;
  const lost = async () => { sent++; throw new Error("lost after sending"); };
  await assert.rejects(paidRequest(req, lost), /lost after sending/);
  const [row] = await sql<{ id: number }[]>`SELECT id FROM receipts WHERE subject = ${req.subject}`;
  const id = row!.id;
  await sql`UPDATE receipts SET updated_at = now() - interval '90 days' WHERE id = ${id}`;
  for (let i = 0; i < 3; i++) {
    await markStalePendingReceipts();
    await assert.rejects(paidRequest(req, lost), ReceiptUnknownError);
  }
  for (const invalid of [{ note: "bill" }, { billed: "false", note: "bill" }, { billed: true, note: "   " }, { billed: false, note: 1 }]) {
    await assert.rejects(releaseReceipt(id, invalid as never, "admin:1"), { statusCode: 400 });
  }
  await rejectReceivedResponse(id, "late validation", 1);
  await assert.rejects(completeReceipt(sql, { receiptId: id, attempt: 1 }), ReceiptBusyError);
  const attempts = await sql`SELECT status, attempt FROM receipt_attempts WHERE receipt_id = ${id}`;
  assert.deepEqual([...attempts], [{ status: "unknown", attempt: 1 }]);
  assert.equal(sent, 1);
  assert.equal((await sql`SELECT id FROM audit_log WHERE subject = ${`receipt:${id}`}`).length, 0);
  await releaseReceipt(id, { billed: true, note: "provider checked", attempt: 1 }, "admin:1");
  await assert.rejects(paidRequest(req, lost), /lost after sending/);
  await assert.rejects(releaseReceipt(id, { billed: false, note: "stale client" }, "admin:1"), { code: "conflict" });
  await assert.rejects(releaseReceipt(id, { billed: true, note: "old review", attempt: 1 }, "admin:1"), /刷新/);
  await assert.rejects(paidRequest(req, lost), ReceiptUnknownError);
  assert.equal(sent, 2);
  const [log] = await sql`SELECT reason, after FROM audit_log WHERE subject = ${`receipt:${id}`} AND action='receipt.release'`;
  assert.equal(log!.reason, "provider checked");
  assert.deepEqual(log!.after, { status: "failed", billed: true, requeued: false });
});

test("stale in-flight work remains blocked after a late rejection, while known failures still retry", async () => {
  const req = { service: "invariant-unbudgeted", purpose: "invariant_test", subject: `stale-${tag()}`, identity: { key: tag() } };
  const reject = async () => { throw new ProviderRejectedError("known rejection", 503, true); };
  let stale = 0;
  await assert.rejects(paidRequest(req, async () => {
    await sql`UPDATE receipts SET updated_at = now() - interval '1 hour' WHERE subject = ${req.subject}`;
    stale = await markStalePendingReceipts();
    return reject();
  }), ProviderRejectedError);
  assert.ok(stale >= 1);
  await markStalePendingReceipts();
  await assert.rejects(paidRequest(req, reject), ReceiptUnknownError);
  const other = { ...req, identity: { key: tag() } };
  await assert.rejects(paidRequest(other, reject), ProviderRejectedError);
  assert.equal((await paidRequest(other, async () => ({ response: {} }))).reused, false);
});

test("concurrent recovery marks one attempt once and a same-attempt late success is reused", async () => {
  const req = { service: "invariant-unbudgeted", purpose: "invariant_test", subject: `late-${tag()}`, identity: { key: tag() } };
  const result = await paidRequest(req, async () => {
    await sql`UPDATE receipts SET updated_at = now() - interval '1 hour' WHERE subject = ${req.subject}`;
    const counts = await Promise.all([markStalePendingReceipts(), markStalePendingReceipts()]);
    assert.equal(counts[0] + counts[1], 1);
    await assert.rejects(paidRequest(req, async () => assert.fail()), ReceiptUnknownError);
    return { response: { ok: true } };
  });
  const reused = await paidRequest(req, async () => assert.fail());
  assert.deepEqual(reused, { ...result, reused: true });
  const [row] = await sql`SELECT status, attempts, error FROM receipts WHERE id = ${result.receiptId}`;
  assert.deepEqual(row, { status: "received", attempts: 1, error: null });
});

test("a superseded late success keeps attempt usage without replacing or delivering the newer answer", async () => {
  const req = { service: "invariant-unbudgeted", purpose: "invariant_test", subject: `late-${tag()}`, identity: { key: tag() } };
  const old = paidRequest(req, async () => {
    const [row] = await sql`UPDATE receipts SET updated_at = now() - interval '1 hour' WHERE subject = ${req.subject} RETURNING id`;
    await markStalePendingReceipts();
    await releaseReceipt(row!.id, { billed: true, note: "reviewed", attempt: 1 }, "admin:1");
    const next = await paidRequest(req, async () => ({ response: { version: 2 }, requestId: "next" }));
    await completeReceipt(sql, next);
    return { response: { version: 1 }, requestId: "old", usage };
  });
  await assert.rejects(old, ReceiptSupersededError);
  const reused = await paidRequest(req, async () => assert.fail());
  assert.equal(reused.reused, true);
  assert.deepEqual(reused.response, { version: 2 });
  const [row] = await sql`SELECT status, attempts, request_id FROM receipts WHERE id = ${reused.receiptId}`;
  assert.deepEqual(row, { status: "completed", attempts: 2, request_id: "next" });
  const [first] = await sql`SELECT request_id, usage FROM receipt_attempts WHERE receipt_id = ${reused.receiptId} AND attempt = 1`;
  assert.deepEqual(first, { request_id: "old", usage });
});

test("a rejected old parse cannot discard a newer received answer", async () => {
  const req = { service: "invariant-unbudgeted", purpose: "invariant_test", identity: { key: tag() } };
  const old = await paidRequest(req, async () => ({ response: { version: 1 } }));
  const reused = await paidRequest(req, async () => assert.fail());
  assert.equal(reused.attempt, 1);
  await rejectReceivedResponse(old.receiptId, "bad output", old.attempt);
  const next = await paidRequest(req, async () => ({ response: { version: 2 } }));
  assert.equal(next.attempt, 2);
  await rejectReceivedResponse(reused.receiptId, "old validation", reused.attempt);
  assert.deepEqual(await paidRequest(req, async () => assert.fail()), { ...next, reused: true });
});

test("stale completion rolls back business writes and cannot complete a newer answer", async () => {
  const req = { service: "invariant-unbudgeted", purpose: "invariant_test", identity: { key: tag() } };
  const sibling = await paidRequest({ ...req, identity: { key: tag() } }, async () => ({ response: {} }));
  const old = await paidRequest(req, async () => ({ response: { version: 1 } }));
  const delayed = await paidRequest(req, async () => assert.fail());
  await rejectReceivedResponse(old.receiptId, "unusable answer", old.attempt);
  await assert.rejects(completeReceipt(sql, delayed), ReceiptSupersededError);
  const next = await paidRequest(req, async () => ({ response: { version: 2 } }));
  const sourceId = `stale-completion-${tag()}`;
  await assert.rejects(sql.begin(async (tx) => {
    await tx`INSERT INTO sources (id, name, kind) VALUES (${sourceId}, 'QA', 'rss')`;
    await completeReceipts(tx, [delayed, sibling]);
  }), ReceiptBusyError);
  assert.equal((await sql`SELECT 1 FROM sources WHERE id = ${sourceId}`).length, 0);
  const receipts = await sql`SELECT status, attempts, completed_at FROM receipts
    WHERE id IN (${sibling.receiptId}, ${next.receiptId}) ORDER BY id`;
  assert.deepEqual([...receipts], [
    { status: "received", attempts: 1, completed_at: null },
    { status: "received", attempts: 2, completed_at: null },
  ]);
  assert.deepEqual(await paidRequest(req, async () => assert.fail()), { ...next, reused: true });
  await completeReceipt(sql, next);
  await assert.rejects(completeReceipt(sql, delayed), ReceiptBusyError);
  assert.deepEqual(await paidRequest(req, async () => assert.fail()), { ...next, reused: true });
});

test("independent consumers complete the same attempts idempotently in either order", async () => {
  const make = () => ({ service: "invariant-unbudgeted", purpose: "invariant_test", identity: { key: tag() } });
  const req = make();
  const a = await paidRequest(req, async () => ({ response: { ok: true } }));
  const b = await paidRequest(make(), async () => ({ response: {} }));
  const copy = await paidRequest(req, async () => assert.fail());
  await Promise.all([
    sql.begin(tx => completeReceipts(tx, [a, b])),
    sql.begin(tx => completeReceipts(tx, [b, copy])),
  ]);
  const check = async () => sql`SELECT status, attempts, completed_at, updated_at FROM receipts
    WHERE id IN (${a.receiptId}, ${b.receiptId}) ORDER BY id`;
  const done = await check();
  assert.equal(done.length, 2);
  assert.ok(done.every(r => r.status === "completed" && r.attempts === 1 && r.completed_at));
  await completeReceipt(sql, copy);
  assert.deepEqual([...(await check())], [...done]);
  assert.deepEqual(await paidRequest(req, async () => assert.fail()), copy);
  assert.equal((await sql`SELECT 1 FROM receipt_attempts WHERE receipt_id IN (${a.receiptId}, ${b.receiptId})`).length, 2);
});

async function stoppedArticle(purpose: string, needsBody = false) {
  const key = tag();
  const sourceId = `recovery-${key}`;
  await sql`INSERT INTO sources (id, name, kind, config) VALUES (${sourceId}, 'Recovery', 'rss', '{"fetchPublicContent":true}')`;
  const { articleId } = await upsertMaterial({ sourceId, url: `https://example.com/recovery-${key}`, title: "Recovery", via: "fetch",
    bodyStatus: needsBody ? "pending" : "ok", bodyText: needsBody ? undefined : "body" });
  const subject = needsBody ? `article:${articleId}` : `article:${articleId}@1`;
  await assert.rejects(paidRequest({ service: "invariant-unbudgeted", purpose, subject, identity: { key } },
    () => Promise.reject(new Error("socket hang up after sending"))));
  await sql`UPDATE articles SET processing_state = 'failed', processing_attempts = 3,
    processing_retry_at = now() + interval '1 hour', processing_error = 'receipt outcome unknown' WHERE id = ${articleId}`;
  const [receipt] = await sql<{ id: number }[]>`SELECT id FROM receipts WHERE subject = ${subject}`;
  return { articleId, receiptId: receipt!.id };
}

test("an audit write failure rolls back the release, article update and processing job", async () => {
  const { articleId, receiptId } = await stoppedArticle("structure_article");
  // A missing audit actor violates the database constraint after queue insertion.
  await assert.rejects(releaseReceipt(receiptId, { billed: true, note: "checked", attempt: 1 }, null as never), { code: "23502" });
  const [receipt] = await sql`SELECT r.status, a.status AS attempt_status FROM receipts r
    JOIN receipt_attempts a ON a.receipt_id = r.id WHERE r.id = ${receiptId}`;
  assert.deepEqual(receipt, { status: "unknown", attempt_status: "unknown" });
  const [article] = await sql`SELECT processing_state, processing_attempts FROM articles WHERE id = ${articleId}`;
  assert.deepEqual(article, { processing_state: "failed", processing_attempts: 3 });
  assert.equal((await sql`SELECT id FROM pgboss.job WHERE data->>'articleId' = ${articleId}`).length, 0);
  assert.equal((await sql`SELECT id FROM audit_log WHERE subject = ${`receipt:${receiptId}`}`).length, 0);
});

test("only audited manual release requeues the failed articles of all five analysis steps", async () => {
  const ids: string[] = [];
  for (const purpose of ["prefilter_article", "score_article", "understand_article", "summarize_article", "structure_article"]) {
    const { articleId, receiptId } = await stoppedArticle(purpose);
    ids.push(articleId);
    await sql`UPDATE receipts SET updated_at = now() - interval '31 minutes' WHERE id = ${receiptId}`;
    await markStalePendingReceipts();
    assert.equal((await sql`SELECT id FROM pgboss.job WHERE data->>'articleId' = ${articleId}`).length, 0);
    const review = { billed: false, note: "provider checked" };
    assert.equal((await releaseReceipt(receiptId, review, "admin:1"))?.requeued, true);
    await assert.rejects(releaseReceipt(receiptId, review, "admin:1"), /刷新/);
    const logs = await sql`SELECT actor, after FROM audit_log WHERE action='receipt.release' AND subject=${`receipt:${receiptId}`}`;
    assert.equal(logs.length, 1);
    assert.equal(logs[0]!.actor, "admin:1");
    assert.deepEqual(logs[0]!.after, { status: "failed", billed: false, requeued: true });
  }
  const rows = await sql<{ state: string; attempts: number; retry: Date | null; error: string | null }[]>`
    SELECT processing_state AS state, processing_attempts AS attempts, processing_retry_at AS retry, processing_error AS error
    FROM articles WHERE id = ANY(${ids}::text[])`;
  assert.equal(rows.length, ids.length);
  for (const row of rows) assert.deepEqual(row, { state: "new", attempts: 0, retry: null, error: null });
  const jobs = await sql`SELECT id FROM pgboss.job WHERE name = 'content.analyze' AND data->>'articleId' = ANY(${ids}::text[])`;
  assert.equal(jobs.length, ids.length, "each article has a real processing job");
});

test("manual release resumes pending body reads and leaves unrelated article work alone", async () => {
  for (const purpose of ["body_fallback", "x_article"]) {
    const { articleId, receiptId } = await stoppedArticle(purpose, true);
    const result = await releaseReceipt(receiptId, { billed: false, note: "checked the provider" }, "test");
    assert.equal(result?.requeued, true, purpose);
    const jobs = await sql<{ name: string }[]>`SELECT name FROM pgboss.job WHERE data->>'articleId' = ${articleId}`;
    assert.deepEqual(jobs.map((j) => j.name), ["content.extract-body"], "the unfinished body is fetched before analysis");
  }
  const { articleId, receiptId } = await stoppedArticle("translate_body");
  assert.equal((await releaseReceipt(receiptId, { billed: false, note: "checked the provider" }, "test"))?.requeued, false);
  const [article] = await sql<{ state: string }[]>`SELECT processing_state AS state FROM articles WHERE id = ${articleId}`;
  assert.equal(article!.state, "failed", "translation is not a reason to rerun the editorial pipeline");
});
