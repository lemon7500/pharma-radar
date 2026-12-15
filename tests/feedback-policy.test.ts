import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { SITE } from "@aihot/industry/site";
import { allowsFeedbackForwarding } from "@aihot/contracts/feedback";
import { closeDb, sql } from "@aihot/backend/db";
import { feedbackForwardingEnabled, feishuInternalEnabled, forwardFeedbackToFeishu } from "@aihot/backend/notify/feishu";
import { feedbackSourceHash, forwardPendingFeedback, submitFeedback } from "@aihot/backend/operations/feedback";

after(async () => { await closeDb(); });

test("private feedback cannot be enabled by an operations switch or by a stale Pharma Radar pack", () => {
  if (String(SITE.mcpPrefix) === "pharma_radar") {
    if ("allowFeedbackForwarding" in SITE) assert.equal(SITE.allowFeedbackForwarding, false);
    assert.equal(allowsFeedbackForwarding(), false);
  }
  assert.equal(allowsFeedbackForwarding({ mcpPrefix: "pharma_radar" }), false);
  assert.equal(allowsFeedbackForwarding({ mcpPrefix: "pharma_radar", allowFeedbackForwarding: true }), false);
  assert.equal(allowsFeedbackForwarding({ mcpPrefix: "other", allowFeedbackForwarding: false }), false);
  assert.equal(allowsFeedbackForwarding({ mcpPrefix: "other", allowFeedbackForwarding: true }), true);
  assert.equal(allowsFeedbackForwarding({ mcpPrefix: "legacy" }), true);
});

test("internal alerts can be enabled without forwarding new or old feedback", async () => {
  const names = ["FEISHU_INTERNAL_ENABLED", "FEISHU_INTERNAL_CHAT_ID", "FEISHU_APP_ID", "FEISHU_APP_SECRET"];
  const before = names.map(name => process.env[name]);
  const previous = globalThis.fetch;
  const originalPrefix = SITE.mcpPrefix;
  const address = `fixture-${tag()}`, source = feedbackSourceHash(address);
  let calls = 0;
  try {
    // The private integration test must stay private even under a legacy industry pack.
    Object.assign(SITE, { mcpPrefix: "pharma_radar" });
    for (const key of names) process.env[key] = key === "FEISHU_INTERNAL_ENABLED" ? "true" : "fixture";
    globalThis.fetch = async () => { calls++; throw new Error("Unexpected external request"); };
    assert.ok(feishuInternalEnabled());
    assert.equal(feedbackForwardingEnabled(), false);
    const payload = { content: "private fixture", ip: address, userAgent: "fixture", submissionId: randomUUID() };
    const { id } = await submitFeedback(payload);
    assert.equal((await submitFeedback(payload)).id, id);
    const [old] = await sql`INSERT INTO feedback (content, source_hash, note, forward_error, created_at)
      VALUES ('legacy fixture', ${source}, 'private note', 'pending', now() - interval '1 hour') RETURNING id`;
    assert.equal(await forwardFeedbackToFeishu(old!.id), "disabled");
    assert.deepEqual(await forwardPendingFeedback(), { sent: 0, failed: 0 });
    const rows = await sql`SELECT id, forwarded_at, forward_error FROM feedback WHERE source_hash = ${source} ORDER BY id`;
    assert.deepEqual(rows.map(row => ({ ...row })), [
      { id, forwarded_at: null, forward_error: null },
      { id: old!.id, forwarded_at: null, forward_error: "pending" },
    ]);
    assert.equal(calls, 0);
  } finally {
    Object.assign(SITE, { mcpPrefix: originalPrefix });
    globalThis.fetch = previous;
    names.forEach((name, i) => { if (before[i] === undefined) delete process.env[name]; else process.env[name] = before[i]; });
    await sql`DELETE FROM feedback_submission_receipts WHERE source_hash = ${source}`;
    await sql`DELETE FROM feedback_submission_attempts WHERE source_hash = ${source}`;
    await sql`DELETE FROM feedback WHERE source_hash = ${source}`;
  }
});
