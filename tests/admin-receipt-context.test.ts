import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { sql, closeDb } from "@aihot/backend/db";
import { getBoss, stopBoss } from "@aihot/backend/jobs/queue";
import { runsOverview } from "@aihot/backend/admin/runs";

before(async () => { await getBoss(); });
after(async () => {
  await stopBoss();
  await closeDb();
});

test("unknown total covers older receipts outside the 40-row operator list", async () => {
  const subject = tag();
  const before = (await runsOverview()).receipts;
  try {
    await sql`INSERT INTO receipts (logical_key, service, purpose, subject, status, attempts, created_at)
      SELECT ${subject} || i::text, 'llm', 'context_test', ${subject}, 'unknown', 1, now() - interval '9 days'
      FROM generate_series(1, 42) i`;
    const view = (await runsOverview()).receipts;
    assert.equal(view.unknownTotal, before.unknownTotal + 42);
    assert.equal(view.issues.length, 40);
    assert.ok(view.issues.every(row => row.status === "unknown"));
    assert.deepEqual(view.counts, before.counts);
  } finally {
    await sql`DELETE FROM receipts WHERE subject = ${subject} AND purpose = 'context_test'`;
  }
});

test("the admin view uses only the matching attempt and never returns its provider identifier", async () => {
  const subject = tag();
  const stamp = new Date("2026-10-15T19:01:12.345Z");
  try {
    const [r] = await sql`INSERT INTO receipts (logical_key, service, purpose, subject, status, attempts, request_id)
      VALUES (${subject}, 'llm', 'context_test', ${subject}, 'unknown', 2, 'old-reference') RETURNING id`;
    await sql`INSERT INTO receipt_attempts (receipt_id, attempt, service, status, request_id)
      VALUES (${r!.id}, 1, 'llm', 'failed', 'old-reference')`;
    const read = async () => {
      const matches = (await runsOverview()).receipts.issues.filter(row => row.subject === subject);
      assert.equal(matches.length, 1);
      assert.doesNotMatch(JSON.stringify(matches), /old-reference|current-reference/);
      return matches[0]!;
    };
    const missing = await read();
    assert.equal(missing.attempt_started_at, null);
    assert.equal(missing.has_request_id, false);
    await sql`INSERT INTO receipt_attempts (receipt_id, attempt, service, status, started_at, request_id)
      VALUES (${r!.id}, 2, 'llm', 'unknown', ${stamp}, '   ')`;
    assert.equal((await read()).has_request_id, false);
    await sql`UPDATE receipt_attempts SET request_id = 'current-reference' WHERE receipt_id = ${r!.id} AND attempt = 2`;
    const current = await read();
    assert.equal(current.attempts, 2);
    assert.deepEqual(current.attempt_started_at, stamp);
    assert.equal(current.has_request_id, true);
  } finally {
    await sql`DELETE FROM receipts WHERE subject = ${subject} AND purpose = 'context_test'`;
  }
});
