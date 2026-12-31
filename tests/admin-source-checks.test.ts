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

test("the latest run is source-scoped, deterministic and checked at database precision", async () => {
  const id = tag(), other = tag();
  const load = async () => {
    const view = await runsOverview();
    const row = view.sourceChecks.rows.find(s => s.id === id);
    assert.ok(row);
    assert.ok(!JSON.stringify([view.sourceChecks, view.lagging]).includes("private-marker"));
    return row.latestFetch;
  };
  try {
    await sql`INSERT INTO sources (id, name, kind, health, interval_minutes, last_ok_at, last_fetch_at, next_fetch_at, config)
      VALUES (${id}, 'test', 'json_list', 'ok', 180, now() - interval '1 minute', now() - interval '1 minute',
        now() - interval '1 hour', '{"url":"https://www.ebi.ac.uk/europepmc/webservices/rest/search?private-marker"}'),
        (${other}, 'other', 'rss', 'ok', 180, now(), now(), now() + interval '1 hour', '{}')`;
    await sql`INSERT INTO fetch_runs (source_id, status, finished_at) VALUES (${other}, 'ok', now())`;
    assert.equal(await load(), null);
    await sql`INSERT INTO fetch_runs (source_id, started_at, finished_at, status, found_count, new_count, detail)
      SELECT id, last_fetch_at - interval '30 seconds', last_fetch_at, 'ok', 15, 2,
        '{"provider":"europe-pmc","truncated":true,"pages":3,"pendingWindows":[{"cursor":"private-marker"}]}'::jsonb
      FROM sources WHERE id = ${id}`;
    const first = await load();
    assert.ok(first?.state === "ok" && first.pending);
    assert.deepEqual(first.counts, { found: 15, added: 2 });
    await sql`UPDATE sources SET kind = 'rss' WHERE id = ${id}`;
    assert.equal((await load())?.state, "unverified");
    await sql`UPDATE sources SET kind = 'json_list' WHERE id = ${id}`;
    await sql`UPDATE fetch_runs SET detail = detail - 'provider' WHERE source_id = ${id}`;
    assert.equal((await load())?.state, "unverified");
    await sql`UPDATE fetch_runs SET detail = jsonb_set(detail, '{provider}', '"europe-pmc"') WHERE source_id = ${id}`;
    await sql`UPDATE sources SET last_fetch_at = last_fetch_at + interval '1 microsecond',
      last_ok_at = last_ok_at + interval '1 microsecond' WHERE id = ${id}`;
    assert.equal((await load())?.state, "unverified");
    await sql`INSERT INTO fetch_runs (source_id, started_at)
      SELECT source_id, started_at FROM fetch_runs WHERE source_id = ${id}`;
    assert.equal((await load())?.state, "unfinished");
    await sql`UPDATE fetch_runs SET status = 'skipped', finished_at = now() WHERE source_id = ${id} AND status = 'running'`;
    assert.equal((await load())?.state, "skipped");
  } finally {
    await sql`DELETE FROM sources WHERE id IN (${id}, ${other})`;
  }
});

test("failure summaries preserve partial inserts, wait states and safe errors without exposing provider data", async () => {
  const id = tag();
  const load = async () => {
    const row = (await runsOverview()).sourceChecks.rows.find(s => s.id === id);
    assert.ok(row);
    assert.ok(!JSON.stringify(row).includes("private-marker"));
    return row;
  };
  try {
    await sql`INSERT INTO sources (id, name, kind, interval_minutes, config, fail_count, health, last_error, last_fetch_at)
      VALUES (${id}, 'test', 'json_list', 180, '{"url":"https://www.ebi.ac.uk/europepmc/webservices/rest/search"}',
        2, 'degraded', 'Europe PMC · 第 3 次请求（固定窗口）· 收到响应头前超时', now() - interval '2 seconds')`;
    await sql`INSERT INTO fetch_runs (source_id, started_at, finished_at, status, error, found_count, new_count, detail)
      SELECT id, last_fetch_at - interval '10 seconds', now(), 'failed', last_error, 12, 1,
        '{"partialLatest":true,"extra":"private-marker"}'::jsonb FROM sources WHERE id = ${id}`;
    const partial = await load();
    assert.equal(partial.last_error, "第 3 次请求（固定窗口）· 收到响应头前超时");
    assert.ok(partial.latestFetch?.state === "partial");
    assert.deepEqual(partial.latestFetch.counts, { found: 12, added: 1 });
    await sql`UPDATE sources SET health = 'ok', fail_count = 0, last_error = 'Europe PMC · 预算等待' WHERE id = ${id}`;
    assert.equal((await load()).latestFetch?.state, "unverified");
    await sql`UPDATE fetch_runs SET error = 'Europe PMC · 预算等待', detail = NULL WHERE source_id = ${id}`;
    assert.equal((await load()).latestFetch?.state, "budget");
    await sql`UPDATE sources SET health = 'degraded', fail_count = 1, last_error = repeat('private-marker', 20) WHERE id = ${id}`;
    await sql`UPDATE fetch_runs SET error = repeat('private-marker', 20) WHERE source_id = ${id}`;
    assert.equal((await load()).latestFetch?.state, "failed");
    await sql`UPDATE fetch_runs SET error = 'hidden' WHERE source_id = ${id}`;
    assert.equal((await load()).latestFetch?.state, "unverified");
  } finally {
    await sql`DELETE FROM sources WHERE id = ${id}`;
  }
});

test("fixed window diagnosis belongs to one failed second request and is strictly bounded", async () => {
  const id = tag(), msg = "Europe PMC · 第 2 次请求（固定窗口）· 未读完却返回空页";
  const path = { profile: "other", position: "saved" };
  const load = async () => {
    const { sourceChecks, lagging } = await runsOverview();
    const row = sourceChecks.rows.find(s => s.id === id)!;
    assert.deepEqual(lagging.find(s => s.id === id), row);
    assert.doesNotMatch(JSON.stringify(row), /private-marker|cursorMark|savedEmpty/);
    return row.emptyPath;
  };
  try {
    await sql`INSERT INTO sources (id,name,kind,interval_minutes,config,fail_count,health,last_error,last_fetch_at)
      VALUES (${id},'test','json_list',180,'{"url":"https://www.ebi.ac.uk/europepmc/webservices/rest/search?private-marker"}',
        2,'degraded',${msg}, now() - interval '1 second')`;
    await sql`INSERT INTO fetch_runs (source_id,started_at,finished_at,status,error,found_count,new_count,detail)
      SELECT id,last_fetch_at - interval '1 second',now(),'failed',last_error,0,0,
        ${sql.json({ emptyPath: path })} FROM sources WHERE id=${id}`;
    assert.deepEqual(await load(), path);
    await sql`UPDATE fetch_runs SET found_count=2,new_count=1 WHERE source_id=${id}`;
    assert.equal(await load(), undefined);
    await sql`UPDATE fetch_runs SET detail=${sql.json({emptyPath: path, partialLatest:true})} WHERE source_id=${id}`;
    assert.deepEqual(await load(), path);
    for (const n of [1, 0, 2, 0.5, "1", null]) {
      await sql`UPDATE fetch_runs SET detail=${sql.json({emptyPath:path,partialLatest:true,bibliographyConflicts:n})} WHERE source_id=${id}`;
      assert.deepEqual(await load(), n === 1 ? path : undefined);
    }
    await sql`UPDATE fetch_runs SET detail=${sql.json({emptyPath: path, partialLatest:true, pendingWindows:[]})} WHERE source_id=${id}`;
    assert.equal(await load(), undefined);
    await sql`UPDATE fetch_runs SET found_count=0,new_count=0 WHERE source_id=${id}`;
    for (const detail of [
      "private-marker", [],
      { emptyPath: path, cursorMark: "private-marker" },
      { emptyPath: { ...path, raw: "private-marker" } }, { emptyPath: { ...path, profile: "legacy" } },
      { emptyPath: path, savedEmpty: {} }, { emptyPath: path, provider: "private-marker" },
      { emptyPath: { profile: "standard", position: "latest" }, partialLatest: true },
    ]) {
      await sql`UPDATE fetch_runs SET detail=${sql.json(detail as never)} WHERE source_id=${id}`;
      assert.equal(await load(), undefined);
    }
    await sql`UPDATE fetch_runs SET detail=${sql.json({ emptyPath: path })} WHERE source_id=${id}`;
    await sql`UPDATE sources SET kind='rss' WHERE id=${id}`;
    assert.equal(await load(), undefined);
    await sql`UPDATE sources SET kind='json_list',last_error='private-marker' WHERE id=${id}`;
    assert.equal(await load(), undefined);
    await sql`UPDATE sources SET last_error=${msg} WHERE id=${id}`;
    await sql`INSERT INTO fetch_runs (source_id,started_at) VALUES (${id},now())`;
    assert.equal(await load(), undefined);
  } finally {
    await sql`DELETE FROM sources WHERE id=${id}`;
  }
});

test("admin empty-page detail is evidence from the latest matching PMC failure only", async () => {
  const id = tag(), msg = "Europe PMC · 第 3 次请求（固定窗口）· 未读完却返回空页";
  const savedEmpty = { total: "increased", echo: "matched", token: "absent", eligibleLatest: 2, replay: "empty-again" };
  const load = async () => {
    const { sourceChecks, lagging } = await runsOverview();
    const row = sourceChecks.rows.find(s => s.id === id);
    assert.ok(row);
    assert.deepEqual(lagging.find(s => s.id === id), row);
    assert.doesNotMatch(JSON.stringify(row), /private-marker|cursorMark|savedEmpty/);
    return row;
  };
  try {
    await sql`INSERT INTO sources (id, name, kind, interval_minutes, config, fail_count, health, last_error, last_fetch_at)
      VALUES (${id}, 'test', 'json_list', 180, '{"url":"https://www.ebi.ac.uk/europepmc/webservices/rest/search?private-marker"}',
        2, 'degraded', ${msg}, now() - interval '1 second')`;
    await sql`INSERT INTO fetch_runs (source_id, started_at, finished_at, status, error, found_count, new_count, detail)
      SELECT id, last_fetch_at - interval '10 seconds', now(), 'failed', last_error, 2, 1,
        ${sql.json({ partialLatest: true, savedEmpty, cursorMark: "private-marker" })} FROM sources WHERE id = ${id}`;
    const first = await load();
    assert.equal(first.latestFetch?.state, "partial");
    assert.deepEqual(first.emptyPage, savedEmpty);
    for (const other of [msg.replace("第 3", "第 2"), msg.replace("未读完却返回空页", "请求超时")]) {
      await sql`UPDATE sources SET last_error = ${other} WHERE id = ${id}`;
      const mismatch = await load();
      assert.equal(mismatch.latestFetch?.state, "unverified");
      assert.equal(mismatch.emptyPage, undefined);
    }
    await sql`UPDATE sources SET last_error = ${msg} WHERE id = ${id}`;
    await sql`UPDATE fetch_runs SET detail = ${sql.json({ savedEmpty, provider: "private-marker" })} WHERE source_id = ${id}`;
    assert.equal((await load()).emptyPage, undefined);
    for (const value of [{ ...savedEmpty, extra: "private-marker" }, { ...savedEmpty, replay: "private-marker" },
      { ...savedEmpty, eligibleLatest: 3 }, { ...savedEmpty, token: "present" }, { ...savedEmpty, eligibleLatest: "2" }]) {
      await sql`UPDATE fetch_runs SET detail = ${sql.json({ partialLatest: true, savedEmpty: value })} WHERE source_id = ${id}`;
      assert.equal((await load()).emptyPage, undefined);
    }
    await sql`UPDATE fetch_runs SET detail = ${sql.json({ savedEmpty: { ...savedEmpty, eligibleLatest: 0 } })}
      WHERE source_id = ${id}`;
    assert.equal((await load()).emptyPage?.eligibleLatest, 0);
    const insufficient = "Europe PMC · 第 3 次请求（固定窗口）· 缺少完整的已读记录，保留原进度";
    const replay = { ...savedEmpty, total: "unchanged", replay: "requested" };
    await sql`UPDATE sources SET last_error = ${insufficient} WHERE id = ${id}`;
    await sql`UPDATE fetch_runs SET error = ${insufficient}, found_count = 0, new_count = 0,
      detail = ${sql.json({ savedEmpty: replay, cursorMark: "private-marker" })} WHERE source_id = ${id}`;
    const failed = await load();
    assert.equal(failed.latestFetch?.state, "failed");
    assert.deepEqual(failed.emptyPage, replay);
    await sql`UPDATE fetch_runs SET detail = ${sql.json({ savedEmpty: { ...replay, total: "increased" } })} WHERE source_id = ${id}`;
    assert.equal((await load()).emptyPage, undefined);
    await sql`UPDATE sources SET last_error = ${msg} WHERE id = ${id}`;
    await sql`UPDATE fetch_runs SET error = ${msg}, found_count = 2, new_count = 1,
      detail = ${sql.json({ partialLatest: true, savedEmpty })} WHERE source_id = ${id}`;
    assert.deepEqual((await load()).emptyPage, savedEmpty);
    await sql`UPDATE sources SET kind = 'rss' WHERE id = ${id}`;
    assert.equal((await load()).emptyPage, undefined);
    await sql`UPDATE sources SET kind = 'json_list' WHERE id = ${id}`;
    await sql`UPDATE fetch_runs SET finished_at = (SELECT last_fetch_at - interval '1 microsecond'
      FROM sources WHERE id = ${id}) WHERE source_id = ${id}`;
    assert.equal((await load()).emptyPage, undefined);
    await sql`INSERT INTO fetch_runs (source_id, started_at) VALUES (${id}, now())`;
    const active = await load();
    assert.equal(active.latestFetch?.state, "unfinished");
    assert.equal(active.emptyPage, undefined);
  } finally {
    await sql`DELETE FROM sources WHERE id = ${id}`;
  }
});
