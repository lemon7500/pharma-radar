import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { runsOverview } from "@aihot/backend/admin/runs";
import { sql, closeDb } from "@aihot/backend/db";
import { getBoss, stopBoss } from "@aihot/backend/jobs/queue";

before(async () => { await getBoss(); });
after(async () => {
  await stopBoss();
  await closeDb();
});

test("a source waiting for retry remains visible, with a safe reason, until it succeeds", async () => {
  const id = tag();
  const before = (await runsOverview()).sourceChecks;
  try {
    await sql`INSERT INTO sources (id, name, kind, interval_minutes, health, fail_count, last_ok_at, last_fetch_at, next_fetch_at, last_error)
      VALUES (${id}, 'test', 'json_list', 180, 'degraded', 2, now() - interval '8 hours', now(), now() + interval '6 hours',
        'Europe PMC · 第 2 次请求（固定窗口）· HTTP 503')`;
    const view = await runsOverview();
    const failed = view.lagging.find(s => s.id === id);
    assert.equal(view.sourceChecks.total, before.total + 1);
    assert.equal(view.sourceChecks.attention, before.attention + 1);
    assert.equal(failed?.last_error, "第 2 次请求（固定窗口）· HTTP 503");
    assert.equal(failed?.fail_count, 2);
    assert.equal(failed?.overdue, false);
    assert.equal(failed?.stale, false);
    assert.deepEqual(view.sourceChecks.rows.find(s => s.id === id), failed);

    await sql`UPDATE sources SET health = 'ok', fail_count = 0, last_error = NULL, last_fetch_at = now(),
      last_ok_at = now(), next_fetch_at = now() + interval '3 hours' WHERE id = ${id}`;
    const recovered = await runsOverview();
    assert.ok(!recovered.lagging.some(s => s.id === id));
    const current = recovered.sourceChecks.rows.find(s => s.id === id);
    assert.equal(recovered.sourceChecks.total, before.total + 1);
    // Healthy rows can move off the first page when there are more than 60 sources.
    if (recovered.sourceChecks.total <= 60) assert.ok(current);
    if (current) {
      assert.equal(current.attention, false);
      assert.equal(current.last_error, null);
    }
    assert.equal(recovered.sourceChecks.attention, before.attention);
  } finally {
    await sql`DELETE FROM sources WHERE id = ${id}`;
  }
});

test("waiting, untested, overdue and stale sources are distinct from a confirmed success", async () => {
  const id = tag();
  try {
    await sql`INSERT INTO sources (id, name, kind, health, interval_minutes, last_fetch_at, last_ok_at, next_fetch_at, last_error)
      VALUES (${id}, 'test', 'rss', 'ok', 180, now(), now(), now() + interval '15 minutes', 'Europe PMC · 预算等待')`;
    const alert = async () => (await runsOverview()).lagging.find(s => s.id === id);
    assert.equal((await alert())?.last_error, "预算等待");
    await sql`UPDATE sources SET last_error = NULL, next_fetch_at = now() - interval '31 minutes' WHERE id = ${id}`;
    assert.equal((await alert())?.overdue, true);
    await sql`UPDATE sources SET next_fetch_at = now() + interval '1 hour', last_ok_at = now() - interval '19 hours' WHERE id = ${id}`;
    assert.equal((await alert())?.stale, true);
    await sql`UPDATE sources SET last_ok_at = NULL, last_fetch_at = NULL WHERE id = ${id}`;
    assert.equal((await alert())?.attention, true);
    await sql`UPDATE sources SET last_error = 'https://private.invalid/' || repeat('x', 250) WHERE id = ${id}`;
    const view = await runsOverview();
    assert.equal(view.lagging.find(s => s.id === id)?.last_error, "其他采集异常（原文已隐藏）");
    assert.equal(JSON.stringify(view.sourceChecks).includes("private.invalid"), false);
  } finally {
    await sql`DELETE FROM sources WHERE id = ${id}`;
  }
});

test("source totals cover the full population, prioritize failures and exclude non-scheduled sources", async () => {
  const id = tag();
  const before = (await runsOverview()).sourceChecks;
  try {
    await sql`INSERT INTO sources (id, name, kind, enabled, health, fail_count, last_fetch_at, last_ok_at, next_fetch_at)
      SELECT ${id} || i::text, ${id}, CASE i WHEN 63 THEN 'mp_account' WHEN 64 THEN 'external' ELSE 'rss' END,
        i <> 62, CASE WHEN i = 61 THEN 'failing' ELSE 'ok' END, CASE WHEN i = 61 THEN 5 ELSE 0 END,
        now(), now(), now() + make_interval(mins => i) FROM generate_series(1, 64) i`;
    const { sourceChecks } = await runsOverview();
    assert.equal(sourceChecks.total, before.total + 61);
    assert.equal(sourceChecks.attention, before.attention + 1);
    assert.equal(sourceChecks.rows.length, 60);
    assert.equal(sourceChecks.rows.find(s => s.id === id + "61")?.health, "failing");
  } finally {
    await sql`DELETE FROM sources WHERE name = ${id}`;
  }
});
