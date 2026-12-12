import { tag } from "./setup.ts";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { sql, closeDb } from "@aihot/backend/db";
import { collectSource } from "@aihot/backend/sources/collect";
import { sweepUnprocessed } from "@aihot/backend/jobs/content";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { FetchError } from "@aihot/backend/sources/types";

after(async () => { await stopBoss(); await closeDb(); });
const config = {
  url: "https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=drug",
  itemsPath: "resultList.result", titlePaths: ["title"], urlTemplate: "https://europepmc.org/article/MED/{id}",
};
const initial = { initializedAt: "2026-01-01", lastOkAt: "2026-01-01" };
const fixture = "SYNTHETIC_PRIVATE_DIAGNOSTIC";
const page = (n: number) => ({
  hitCount: 32, nextCursorMark: fixture + n, resultList: { result: [{ id: String(n), title: "Drug study" }] },
});
const cases = [
  [1, "命中数异常", () => ({ hitCount: null, resultList: { result: [] } })],
  [1, "命中数异常", () => ({ hitCount: 1.5, resultList: { result: [] } })],
  [1, "缺少续页标记", () => ({ hitCount: 4, resultList: { result: [] } })],
  [1, "缺少续页标记", () => ({ ...page(1), hitCount: 2, nextCursorMark: null })],
  [2, "缺少续页标记", () => ({ ...page(2), nextCursorMark: " " })],
  [2, "缺少续页标记", () => ({ ...page(2), nextCursorMark: fixture + 1 })],
  [2, "缺少续页标记", () => ({ hitCount: 32, nextCursorMark: "tail", resultList: { result: [] } })],
  [3, "缺少续页标记", () => ({ ...page(3), nextCursorMark: fixture + 1 })],
  [1, "请求超时", () => { throw new DOMException(fixture, "TimeoutError"); }],
  [1, "连接超时", () => { throw new Error(fixture, { cause: Object.assign(new Error(fixture), { code: "UND_ERR_CONNECT_TIMEOUT" }) }); }],
  [1, "域名解析失败", () => { throw new Error(fixture, { cause: Object.assign(new Error(fixture), { code: "EAI_AGAIN" }) }); }],
  [1, "连接中断", () => { throw new Error(fixture, { cause: Object.assign(new Error(fixture), { code: "UND_ERR_SOCKET" }) }); }],
  [1, "等待响应头超时", () => { throw new Error(fixture, { cause: Object.assign(new Error(fixture), { code: "UND_ERR_HEADERS_TIMEOUT" }) }); }],
  [1, "读取响应超时", () => { throw new Error(fixture, { cause: Object.assign(new Error(fixture), { code: "UND_ERR_BODY_TIMEOUT" }) }); }],
  [1, "请求取消", () => { throw new DOMException(fixture, "AbortError"); }],
  [1, "响应格式异常", () => { throw new FetchError("response is not JSON"); }],
  [1, "命中数异常", () => ({ hitCount: -1, resultList: { result: [] } })],
  [2, "缺少续页标记", () => ({ hitCount: 47, resultList: { result: Array.from({length: 15}, (_, i) => ({id: String(i), title: "Drug study"})) } })],
  [2, "HTTP 503", () => { throw new FetchError(fixture, 503); }],
  [2, "HTTP 429", () => { throw new FetchError(fixture, 429); }],
  [2, "请求失败", () => { throw new Error("HTTP 503 " + fixture); }],
  [3, "响应缺少结果列表", () => ({ data: fixture })],
  [3, "文献字段映射失败", () => ({ hitCount: 1, resultList: { result: [{ id: fixture }] } })],
] as const;

for (const [badPage, category, fail] of cases) {
  test(`Europe PMC records only the failing request and bounded reason (${badPage}, ${category})`, async t => {
    const id = "safe-pmc-" + tag();
    await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,config,cursor,interval_minutes)
      VALUES(${id},${id},'json_list','T1_5','editorial',${sql.json(config)},${sql.json(initial)},180)`;
    t.after(async () => { await sql`UPDATE sources SET enabled=false WHERE id=${id}`; });
    let requests = 0;
    const result = await collectSource(id, { europePmcRead: async () => {
      requests++;
      return requests === badPage ? fail() : page(requests);
    } });
    const expected = `Europe PMC · 第 ${badPage} 次请求（${badPage === 1 ? "最新页" : "固定窗口"}）· ${category}`;
    assert.equal(requests, badPage);
    assert.equal(result.status, "failed");
    assert.equal(result.error, expected);
    const [row] = await sql`SELECT s.cursor, s.last_error, s.fail_count, s.health, s.interval_minutes, s.last_ok_at,
      extract(epoch FROM (s.next_fetch_at - s.last_fetch_at))::int AS delay,
      r.status, r.error, r.found_count, r.new_count FROM sources s JOIN fetch_runs r ON s.id=r.source_id WHERE s.id=${id}`;
    assert.deepEqual({ ...row }, { cursor: initial, last_error: expected, fail_count: 1, health: "degraded",
      interval_minutes: 180, last_ok_at: null, delay: 21600, status: "failed", error: expected, found_count: 0, new_count: 0 });
    const [total] = await sql`SELECT count(*)::int AS n FROM articles WHERE source_id=${id}`;
    assert.equal(total!.n, 0);
    const recovered = await collectSource(id, { europePmcRead: async () => ({ hitCount: 0, resultList: { result: [] } }) });
    assert.equal(recovered.status, "ok");
    const [ok] = await sql`SELECT health, fail_count, last_error, extract(epoch FROM (next_fetch_at-last_ok_at))::int AS delay
      FROM sources WHERE id=${id}`;
    assert.deepEqual({ ...ok }, {health: "ok", fail_count: 0, last_error: null, delay: 10800});
  });
}

test("Europe PMC resumes after a short page and accepts a full final page without an extra cursor", async t => {
  const id = "safe-pmc-" + tag();
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,config,cursor,interval_minutes)
    VALUES(${id},${id},'json_list','T1_5','editorial',${sql.json(config)},${sql.json(initial)},180)`;
  t.after(async () => { await sql`UPDATE sources SET enabled=false WHERE id=${id}`; });
  const rows = Array.from({ length: 15 }, (_, i) => ({ id: tag() + i, title: "Synthetic study " + i }));
  const first = { hitCount: 16, nextCursorMark: "tail", resultList: { result: [{id: tag(), title: "Synthetic study"}] } };
  const tail = { hitCount: 16, resultList: { result: rows } };
  const cursors: string[] = [];
  const result = await collectSource(id, { europePmcRead: async url => {
    const cursor = new URL(url).searchParams.get("cursorMark")!;
    cursors.push(cursor);
    return cursor === "*" ? first : tail;
  } });
  assert.equal(result.status, "ok");
  assert.deepEqual(cursors, ["*", "tail"]);
  assert.equal(result.found, 16);
  assert.equal(result.created, 16);
  const [saved] = await sql`SELECT cursor FROM sources WHERE id=${id}`;
  assert.deepEqual(saved!.cursor.europePmc.windows, []);
});

test("Europe PMC rolls back cursor and last success when the success receipt is not stored", async t => {
  const key = tag(), id = "safe-pmc-" + key, fn = "prevent_pmc_receipt_" + key;
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,config,cursor,interval_minutes)
    VALUES(${id},${id},'json_list','T1_5','editorial',${sql.json(config)},${sql.json(initial)},180)`;
  t.after(async () => {
    await sql.unsafe(`DROP TRIGGER IF EXISTS ${fn} ON fetch_runs`);
    await sql.unsafe(`DROP FUNCTION IF EXISTS ${fn}()`);
    await sql`UPDATE sources SET enabled=false WHERE id=${id}`;
  });
  await sql.unsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.source_id = '${id}' AND NEW.status = 'ok' THEN RETURN NULL; END IF;
      RETURN NEW;
    END $$`);
  await sql.unsafe(`CREATE TRIGGER ${fn} BEFORE UPDATE ON fetch_runs FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
  const item = { id: tag(), title: "Synthetic replay" };
  const read = async () => ({ hitCount: "1", resultList: { result: [item] } });
  const failed = await collectSource(id, { europePmcRead: read });
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "Europe PMC · 记录采集结果失败");
  const [row] = await sql`SELECT s.cursor, s.last_ok_at, s.fail_count, r.status FROM sources s
    JOIN fetch_runs r ON r.source_id=s.id WHERE s.id=${id}`;
  assert.deepEqual({ ...row }, { cursor: initial, last_ok_at: null, fail_count: 1, status: "failed" });
  await sql.unsafe(`DROP TRIGGER ${fn} ON fetch_runs`);
  const retry = await collectSource(id, { europePmcRead: read });
  assert.equal(retry.status, "ok");
  assert.equal(retry.created, 0);
  assert.equal(retry.revised, 0);
  const [counts] = await sql`SELECT count(DISTINCT a.id)::int AS articles, count(j.id)::int AS jobs
    FROM articles a LEFT JOIN pgboss.job j ON j.data->>'articleId'=a.id
    AND j.name IN ('content.analyze','content.extract-body') WHERE a.source_id=${id}`;
  assert.deepEqual({ ...counts }, { articles: 1, jobs: 1 });
  const [after] = await sql`SELECT s.fail_count, s.last_ok_at IS NOT NULL AS recovered, r.status FROM sources s
    JOIN fetch_runs r ON r.source_id=s.id WHERE s.id=${id} AND r.status='ok'`;
  assert.deepEqual({ ...after }, { fail_count: 0, recovered: true, status: "ok" });
});

test("a stale Europe PMC failure cannot overwrite a newer successful source check", async t => {
  const id = "safe-pmc-" + tag();
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,config,cursor,interval_minutes)
    VALUES(${id},${id},'json_list','T1_5','editorial',${sql.json(config)},${sql.json(initial)},180)`;
  t.after(async () => { await sql`UPDATE sources SET enabled=false WHERE id=${id}`; });
  const empty = async () => ({ hitCount: 0, resultList: { result: [] } });
  const stale = await collectSource(id, { europePmcRead: async () => {
    assert.equal((await collectSource(id, { europePmcRead: empty })).status, "ok");
    return empty();
  } });
  assert.equal(stale.status, "failed");
  const [row] = await sql`SELECT health, fail_count, last_error, last_ok_at IS NOT NULL AS refreshed,
    extract(epoch FROM (next_fetch_at-last_ok_at))::int AS delay FROM sources WHERE id=${id}`;
  assert.deepEqual({ ...row }, { health: "ok", fail_count: 0, last_error: null, refreshed: true, delay: 10800 });
  const runs = await sql`SELECT status FROM fetch_runs WHERE source_id=${id} ORDER BY status::text`;
  assert.deepEqual(Array.from(runs, r => r.status), ["failed", "ok"]);
});

test("Europe PMC processing missed during enqueue is recoverable by the existing sweep", async t => {
  const key = tag(), id = "safe-pmc-" + key, fn = "prevent_pmc_job_" + key;
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,config,cursor,interval_minutes)
    VALUES(${id},${id},'json_list','T1_5','editorial',${sql.json(config)},${sql.json(initial)},180)`;
  t.after(async () => {
    await sql.unsafe(`DROP TRIGGER IF EXISTS ${fn} ON articles`);
    await sql.unsafe(`DROP FUNCTION IF EXISTS ${fn}()`);
    await sql`UPDATE sources SET enabled=false WHERE id=${id}`;
  });
  await sql.unsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.source_id = '${id}' AND NEW.processing_queued_at IS NOT NULL THEN RAISE EXCEPTION 'synthetic queue write'; END IF;
      RETURN NEW;
    END $$`);
  await sql.unsafe(`CREATE TRIGGER ${fn} BEFORE UPDATE OF processing_queued_at ON articles FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
  const item = { id: tag(), title: "Synthetic sweep" };
  const read = async () => ({ hitCount: 1, resultList: { result: [item] } });
  const result = await collectSource(id, { europePmcRead: read });
  assert.equal(result.status, "failed");
  assert.equal(result.error, "Europe PMC · 入库与排队失败");
  const [source] = await sql`SELECT cursor FROM sources WHERE id=${id}`;
  assert.deepEqual(source!.cursor, initial);
  await sql.unsafe(`DROP TRIGGER ${fn} ON articles`);
  const jobs = async () => (await sql`SELECT j.id FROM pgboss.job j JOIN articles a ON j.data->>'articleId'=a.id
    WHERE a.source_id=${id} AND j.name IN ('content.analyze','content.extract-body')`).length;
  assert.equal(await jobs(), 0);
  await sql`UPDATE articles SET created_at=now()-interval '5 minutes' WHERE source_id=${id}`;
  await sweepUnprocessed();
  assert.equal(await jobs(), 1);
  assert.equal((await collectSource(id, { europePmcRead: read })).status, "ok");
  assert.equal(await jobs(), 1);
});
