import { tag } from "./setup.ts";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { config as runtime } from "@aihot/backend/config";
import { sourceIssue } from "@aihot/contracts/source-issue";
import { guardedTimeoutPhase, guardedFetch } from "@aihot/backend/lib/http-fetch";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { sql, closeDb } from "@aihot/backend/db";
import { collectSource } from "@aihot/backend/sources/collect";
import { sweepUnprocessed } from "@aihot/backend/jobs/content";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { FetchError } from "@aihot/backend/sources/types";
import { europePmcQuery, fetchEuropePmc, type EuropePmcCursor } from "@aihot/backend/sources/europe-pmc";
import type { SourceRow } from "@aihot/backend/sources/types";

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
  [1, "返回页与请求不符", () => ({ ...page(1), request: { cursorMark: fixture } })],
  [2, "返回页与请求不符", () => ({ hitCount: 0, resultList: { result: [] }, request: { cursorMark: "*" } })],
  [3, "返回页与请求不符", () => ({ ...page(3), request: { cursorMark: fixture + 1 } })],
  [1, "命中数异常", () => ({ hitCount: null, resultList: { result: [] } })],
  [1, "命中数异常", () => ({ hitCount: 1.5, resultList: { result: [] } })],
  [1, "未读完却返回空页", () => ({ hitCount: 4, resultList: { result: [] } })],
  [1, "缺少续页标记", () => ({ ...page(1), hitCount: 2, nextCursorMark: null })],
  [2, "续页标记为空白", () => ({ ...page(2), nextCursorMark: " " })],
  [2, "续页标记类型异常", () => ({ ...page(2), nextCursorMark: { private: fixture } })],
  [2, "续页标记指向起点", () => ({ ...page(2), nextCursorMark: "*" })],
  [2, "续页标记未变化", () => ({ ...page(2), nextCursorMark: fixture + 1 })],
  [2, "未读完却返回空页", () => ({ hitCount: 32, nextCursorMark: "tail", resultList: { result: [] } })],
  [3, "续页标记回到已读位置", () => ({ ...page(3), nextCursorMark: fixture + 1 })],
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

for (const ordinal of [1, 2]) {
  test(`PMC request ${ordinal} records deadline phase, preserves progress and recovers`, async t => {
    const id = tag() + "-deadline-" + ordinal;
    await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,config,cursor,interval_minutes)
      VALUES(${id},${id},'json_list','T1_5','editorial',${sql.json(config)},${sql.json(initial)},180)`;
    t.after(async () => { await sql`UPDATE sources SET enabled=false WHERE id=${id}`; });
    let hits = 0;
    const server = createServer((_req, res) => {
      hits++;
      if (ordinal === 2) res.write("partial");
    });
    const previous = runtime.allowPrivateNetworkFetch;
    t.after(async () => {
      runtime.allowPrivateNetworkFetch = previous;
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert(address && typeof address !== "string");
    runtime.allowPrivateNetworkFetch = true;
    let calls = 0;
    const result = await collectSource(id, { europePmcRead: async () => {
      if (++calls < ordinal) return page(1);
      await guardedFetch(`http://127.0.0.1:${address.port}/?query=${fixture}`, { route: "direct", timeoutMs: 1500 });
      throw new Error("expected a deadline");
    } });
    const expected = ordinal === 1
      ? "Europe PMC · 第 1 次请求（最新页）· 收到响应头前超时"
      : "Europe PMC · 第 2 次请求（固定窗口）· 读取响应超时";
    assert.deepEqual([calls, hits, result.status, result.error], [ordinal, 1, "failed", expected]);
    const [row] = await sql`SELECT s.last_error, r.error, s.cursor, s.last_ok_at, s.fail_count,
      extract(epoch FROM (s.next_fetch_at - s.last_fetch_at))::int AS delay
      FROM sources s JOIN fetch_runs r ON r.source_id=s.id WHERE s.id=${id} AND r.status='failed'`;
    assert.deepEqual({ ...row }, { last_error: expected, error: expected, cursor: initial,
      last_ok_at: null, fail_count: 1, delay: 21600 });
    const recovered = await collectSource(id, { europePmcRead: async () => ({ hitCount: 0, resultList: { result: [] } }) });
    assert.equal(recovered.status, "ok");
    const [ok] = await sql`SELECT health, fail_count, last_error,
      extract(epoch FROM (next_fetch_at - last_ok_at))::int AS delay FROM sources WHERE id=${id}`;
    assert.deepEqual({ ...ok }, { health: "ok", fail_count: 0, last_error: null, delay: 10800 });
  });
}

const dated = { ...config, url: config.url + "%20AND%20FIRST_PDATE%3A%5BNOW-7DAYS%20TO%20NOW%5D" };
const from = "2024-02-29", to = "2024-03-07";
const pending = (): EuropePmcCursor => ({
  version: 1, queryKey: europePmcQuery(dated.url, "DATE_FROM", "DATE_TO"), queuedThrough: to,
  windows: [{ from, to, query: europePmcQuery(dated.url, from, to), cursor: fixture, read: 15, hitCount: 32 }],
});
const emptyPage = () => ({ hitCount: 0, resultList: { result: [] } });

const afterPause = (end: string): SourceRow => ({
  id: "paused", name: "paused", kind: "json_list", tier: "T1_5", participation_mode: "editorial",
  first_party: false, interval_minutes: 180, enabled: true, config: dated, fail_count: 0,
  cursor: { ...initial, europePmc: { ...pending(), windows: [], queuedThrough: end } },
});

const canonical = { ...dated, url: dated.url + "&format=json&resultType=core&pageSize=15" };

test("bounded first-page recovery uses the original PMC request allowance", async t => {
  const previous = runtime.allowPrivateNetworkFetch;
  const server = createServer((req, res) => {
    if (req.url === "/redirect") res.writeHead(302, { location: "/slow" }).end();
    if (req.url === "/body") res.write("partial");
  });
  t.after(async () => {
    runtime.allowPrivateNetworkFetch = previous;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  runtime.allowPrivateNetworkFetch = true;
  const deadline = async (path: string, phase: string) => {
    try {
      await guardedFetch("http://127.0.0.1:" + address.port + path, { route: "direct", timeoutMs: 900 });
    } catch (error) {
      assert.equal(guardedTimeoutPhase(error), phase);
      return error;
    }
    throw new Error("deadline expected");
  };
  const first = await deadline("/slow", "headers");
  const redirected = await deadline("/redirect", "headers");
  const body = await deadline("/body", "body");
  const now = Date.parse("2024-03-07T03:00:00Z");
  const cursor = { ...initial, europePmc: pending() };
  const source = { ...afterPause(to), config: canonical, cursor };

  await t.test("one replay leaves one slot for the exact saved position", async () => {
    const urls: string[] = [], ordinals: number[] = [];
    const result = await fetchEuropePmc(source, { now, onRequest: n => ordinals.push(n), read: async url => {
      urls.push(url);
      if (urls.length === 1) throw first;
      return page(urls.length);
    } });
    assert.deepEqual(ordinals, [1, 2, 3]);
    assert.equal(urls[0], urls[1]);
    assert.equal(new URL(urls[2]!).searchParams.get("cursorMark"), fixture);
    assert.deepEqual([result.detail.requests, result.detail.pages, result.detail.read, result.detail.truncated], [3, 2, 2, true]);
    assert.equal(result.cursor.windows[0]!.read, 16);
    assert.equal(result.cursor.windows[0]!.cursor, fixture + 3);
    assert.deepEqual(source.cursor.europePmc, pending());
  });

  await t.test("no retry on redirect, body, HTTP status, unmarked timeout or cancellation", async () => {
    for (const error of [redirected, body, new FetchError(fixture, 429), new FetchError(fixture, 503),
      new DOMException(fixture, "TimeoutError"), new DOMException(fixture, "AbortError"),
      new Error(fixture, { cause: { code: "UND_ERR_HEADERS_TIMEOUT" } })]) {
      let calls = 0;
      await assert.rejects(fetchEuropePmc(source, { now, read: async () => { calls++; throw error; } }), e => e === error);
      assert.equal(calls, 1);
    }
  });

  await t.test("never replay configured headers, bodies, other endpoints or nonstandard queries", async () => {
    for (const changes of [
      { headers: { "x-test": fixture } }, { method: "POST" }, { bodyJson: {} }, { mode: "html_json_key" },
      { url: canonical.url.replace("https:", "http:") }, { url: canonical.url.replace("www.", "alt.") },
      { url: canonical.url.replace("/search?", "/other?") }, { url: canonical.url.replace("www.", "test@www.") },
      { url: canonical.url + "&other=1" }, { url: canonical.url + "&query=two" }, { url: dated.url },
    ]) {
      let calls = 0;
      const custom = { ...source, config: { ...canonical, ...changes } };
      await assert.rejects(fetchEuropePmc(custom, { now, read: async () => { calls++; throw first; } }), e => e === first);
      assert.equal(calls, 1);
    }
  });

  await t.test("a saved-window timeout alone never triggers replay", async () => {
    let calls = 0;
    await assert.rejects(fetchEuropePmc(source, { now, read: async () => {
      if (++calls === 1) return emptyPage();
      throw first;
    } }), e => e === first);
    assert.equal(calls, 2);
    assert.deepEqual(source.cursor.europePmc, pending());
  });

  for (const position of [2, 3]) {
    await t.test("failure after first-page timeout at request " + position + " preserves progress and a single backoff", async () => {
      const id = "retry-pmc-" + tag();
      await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,config,cursor,interval_minutes)
        VALUES(${id},${id},'json_list','T1_5','editorial',${sql.json(canonical)},${sql.json(cursor as never)},180)`;
      t.after(async () => { await sql`UPDATE sources SET enabled=false WHERE id=${id}`; });
      let calls = 0;
      const failed = await collectSource(id, { europePmcRead: async () => {
        calls++;
        if (calls === 1 || calls === position) throw first;
        return emptyPage();
      } });
      const label = (position === 2 ? "第 2 次请求（最新页重试）" : "第 3 次请求（固定窗口）") + "· 收到响应头前超时";
      assert.deepEqual([calls, failed.status, failed.error], [position, "failed", "Europe PMC · " + label]);
      assert.equal(sourceIssue(failed.error!), label);
      assert.equal(sourceIssue(label, true), label);
      assert.equal(sourceIssue(failed.error + fixture), "其他采集异常（原文已隐藏）");
      const [record] = await sql`SELECT cursor,last_ok_at,fail_count,extract(epoch FROM (next_fetch_at-last_fetch_at))::int AS delay
        FROM sources WHERE id=${id}`;
      assert.deepEqual({ ...record }, { cursor, last_ok_at: null, fail_count: 1, delay: 21600 });
    });
  }

  for (const when of ["before", "during", "after"]) for (const change of ["pause", "config", "newer"]) {
    await t.test(change + " " + when + " replay never overwrites the new owner's state", async () => {
      const id = "changed-pmc-" + tag();
      await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,config,cursor,interval_minutes)
        VALUES(${id},${id},'json_list','T1_5','editorial',${sql.json(canonical)},${sql.json(initial)},180)`;
      t.after(async () => { await sql`UPDATE sources SET enabled=false WHERE id=${id}`; });
      let calls = 0;
      const result = await collectSource(id, { europePmcRead: async () => {
        calls++;
        if (calls === (when === "before" ? 1 : 2)) {
          if (change === "pause") await sql`UPDATE sources SET enabled=false WHERE id=${id}`;
          if (change === "config") await sql`UPDATE sources SET config='{}'::jsonb WHERE id=${id}`;
          if (change === "newer") await sql`INSERT INTO fetch_runs(source_id,status,finished_at) VALUES(${id},'ok',now())`;
        }
        if (calls === 1 || when === "during") throw first;
        return emptyPage();
      } });
      assert.equal(calls, when === "before" ? 1 : 2);
      if (when === "before") assert.equal(sourceIssue(result.error!), "采集状态已变，已取消重试");
      assert.equal(result.status, "failed");
      const [row] = await sql`SELECT cursor,last_ok_at,last_fetch_at,last_error,fail_count,next_fetch_at
        FROM sources WHERE id=${id}`;
      assert.deepEqual({ ...row }, { cursor: initial, last_ok_at: null, last_fetch_at: null,
        last_error: null, fail_count: 0, next_fetch_at: null });
    });
  }

  await t.test("successful replay writes one receipt and clears the previous backoff", async () => {
    const id = "recovered-pmc-" + tag();
    await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,config,cursor,interval_minutes,fail_count,last_error)
      VALUES(${id},${id},'json_list','T1_5','editorial',${sql.json(canonical)},${sql.json(initial)},180,3,'prior')`;
    t.after(async () => { await sql`UPDATE sources SET enabled=false WHERE id=${id}`; });
    let calls = 0;
    const result = await collectSource(id, { europePmcRead: async () => {
      if (++calls === 1) throw first;
      return emptyPage();
    } });
    assert.deepEqual([calls, result.status], [2, "ok"]);
    const records = await sql`SELECT s.health, s.fail_count, s.last_error, r.status, r.detail,
      extract(epoch FROM (s.next_fetch_at-s.last_ok_at))::int AS delay
      FROM sources s JOIN fetch_runs r ON s.id=r.source_id WHERE s.id=${id}`;
    assert.equal(records.length, 1);
    const row = records[0]!;
    assert.deepEqual([row.health, row.fail_count, row.last_error, row.status, row.detail.pages, row.detail.requests, row.delay],
      ["ok", 0, null, "ok", 1, 2, 10800]);
  });

  await t.test("a complete empty newest window after replay consumes only two requests", async () => {
    let calls = 0;
    const result = await fetchEuropePmc({ ...source, cursor: initial }, { now, read: async () => {
      if (++calls === 1) throw first;
      return emptyPage();
    } });
    assert.deepEqual([calls, result.detail.requests, result.detail.pages, result.cursor.windows.length], [2, 2, 1, 0]);
  });
});

test("Europe PMC keeps a saved cursor when a different page claims to finish the window", async t => {
  const id = "safe-pmc-" + tag(), cursor = { ...initial, europePmc: pending() };
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,config,cursor,interval_minutes,last_ok_at)
    VALUES(${id},${id},'json_list','T1_5','editorial',${sql.json(dated)},${sql.json(cursor as never)},180,'2024-03-07T00:00:00Z')`;
  t.after(async () => { await sql`UPDATE sources SET enabled=false WHERE id=${id}`; });
  const trial = async (wrong: boolean) => {
    const marks: string[] = [];
    const result = await collectSource(id, { europePmcRead: async url => {
      const mark = new URL(url).searchParams.get("cursorMark")!;
      marks.push(mark);
      if (marks.length === 2) {
        assert.equal(mark, fixture);
        // A changed total is legitimate. An explicit echo of the first page is not.
        return { ...emptyPage(), hitCount: 15, request: { cursorMark: wrong ? "*" : mark } };
      }
      return { ...emptyPage(), request: { cursorMark: mark } };
    } });
    assert.equal(marks[0], "*");
    assert.equal(marks[1], fixture);
    assert.ok(marks.length <= 3);
    return result;
  };
  const failed = await trial(true);
  assert.equal(failed.status, "failed");
  const expected = "Europe PMC · 第 2 次请求（固定窗口）· 返回页与请求不符";
  assert.equal(failed.error, expected);
  const [row] = await sql`SELECT s.cursor, s.last_ok_at = '2024-03-07T00:00:00Z' AS retained,
      s.next_fetch_at - s.last_fetch_at = interval '360 minutes' AS backoff, s.fail_count, s.last_error,
      r.status, r.error, r.found_count, r.new_count
    FROM sources s JOIN fetch_runs r ON s.id=r.source_id WHERE s.id=${id}`;
  assert.deepEqual({ ...row }, { cursor, retained: true, backoff: true, fail_count: 1, last_error: expected,
    status: "failed", error: expected, found_count: 0, new_count: 0 });
  assert.equal((await trial(false)).status, "ok");
  const [ok] = await sql`SELECT cursor, fail_count, health, last_error FROM sources WHERE id=${id}`;
  assert.deepEqual(ok!.cursor.europePmc.windows, []);
  assert.deepEqual([ok!.fail_count, ok!.health, ok!.last_error], [0, "ok", null]);
});

test("Europe PMC compares opaque echoed positions exactly and supports responses without an echo", async () => {
  const source = afterPause(to), mark = "p+/=AB%2B";
  for (const request of [undefined, {}, { cursorMark: mark }, { cursorMark: mark + " " },
    { cursorMark: null }, { cursorMark: [mark] }, { cursorMark: "p /=AB+" }]) {
    const before = structuredClone(source.cursor);
    let reads = 0;
    const read = fetchEuropePmc(source, { now: Date.parse(to), read: async url => {
      const token = new URL(url).searchParams.get("cursorMark");
      if (++reads === 1) return { ...page(1), hitCount: 2, nextCursorMark: mark, request: { cursorMark: "*" } };
      assert.equal(token, mark);
      return { ...page(2), hitCount: 2, nextCursorMark: undefined, request };
    } });
    if (!request || !Object.hasOwn(request, "cursorMark") || request.cursorMark === mark) {
      assert.deepEqual((await read).cursor.windows, []);
    } else await assert.rejects(read, { message: "Europe PMC response cursor mismatch" });
    assert.equal(reads, 2);
    assert.deepEqual(source.cursor, before);
  }
});

test("a completed Europe PMC window still covers a publication gap after a long pause", async () => {
  const source = afterPause("2024-02-21"), before = structuredClone(source.cursor);
  const now = Date.parse("2024-03-07T03:00:00Z"), calls: string[] = [];
  const recent = europePmcQuery(dated.url, from, to);
  const result = await fetchEuropePmc(source, { now, read: async url => {
    const p = new URL(url).searchParams;
    assert.equal(p.get("cursorMark"), "*");
    calls.push(p.get("query")!);
    if (p.get("query") === recent) return emptyPage();
    return { hitCount: 1, resultList: { result: [{ id: "1001", title: "Study dated Feb 24" }] } };
  } });
  assert.deepEqual(calls, [recent, europePmcQuery(dated.url, "2024-02-21", from)]);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.cursor.queuedThrough, to);
  assert.deepEqual(result.cursor.windows, []);
  assert.deepEqual(source.cursor, before);
});

test("the older pages and the newest page both retain a resumable position within three requests", async () => {
  const source = afterPause("2024-02-21"), now = Date.parse(to);
  const recent = europePmcQuery(dated.url, from, to), gap = europePmcQuery(dated.url, "2024-02-21", from);
  const calls: string[][] = [];
  const first = await fetchEuropePmc(source, { now, read: async url => {
    const p = new URL(url).searchParams;
    calls.push([p.get("query")!, p.get("cursorMark")!]);
    return { ...page(calls.length), hitCount: 3 };
  } });
  assert.deepEqual(calls, [[recent, "*"], [gap, "*"], [gap, fixture + 2]]);
  const resumed: string[][] = [];
  const next = await fetchEuropePmc({ ...source, cursor: { europePmc: first.cursor } }, { now, read: async url => {
    const p = new URL(url).searchParams;
    resumed.push([p.get("query")!, p.get("cursorMark")!]);
    return emptyPage();
  } });
  assert.deepEqual(resumed, [[recent, "*"], [gap, fixture + 3]]);
  assert.deepEqual(next.cursor.windows, []);
});

test("the first unread gap request can fail and retry without skipping the older dates", async () => {
  const source = afterPause("2024-02-21"), before = structuredClone(source.cursor), now = Date.parse(to);
  const gap = europePmcQuery(dated.url, "2024-02-21", from);
  const queries: string[] = [];
  for (const fail of [true, false]) {
    const run = fetchEuropePmc(source, { now, read: async url => {
      const query = new URL(url).searchParams.get("query");
      if (query === gap) {
        queries.push(query);
        if (fail) throw new FetchError("temporary failure");
      }
      return emptyPage();
    } });
    if (fail) await assert.rejects(run, /temporary failure/);
    else assert.deepEqual((await run).cursor.windows, []);
    assert.deepEqual(source.cursor, before);
  }
  assert.deepEqual(queries, [gap, gap]);
});

test("no extra gap read for a normal overlap, an initial import, or an undated query", async () => {
  const fresh = afterPause("2024-02-21");
  for (const input of [afterPause(from), afterPause("2024-03-04"), { ...fresh, cursor: null },
    { ...fresh, config, cursor: { europePmc: { ...pending(), windows: [], queuedThrough: "2024-02-21",
      queryKey: europePmcQuery(config.url, "DATE_FROM", "DATE_TO") } } }]) {
    const calls: string[] = [];
    const result = await fetchEuropePmc(input, { now: Date.parse(to), read: async url => {
      calls.push(new URL(url).searchParams.get("query")!);
      return emptyPage();
    } });
    assert.deepEqual(calls, [europePmcQuery(String(input.config.url), from, to)]);
    assert.deepEqual(result.cursor.windows, []);
  }
});

test("a gap ending on the third request carries the latest page's exact continuation to tomorrow", async () => {
  const source = afterPause("2024-02-21"), now = Date.parse(to);
  const recent = europePmcQuery(dated.url, from, to);
  const gap = europePmcQuery(dated.url, "2024-02-21", from);
  const requests: string[][] = [];
  const start = await fetchEuropePmc(source, { now, read: async url => {
    const p = new URL(url).searchParams;
    requests.push([p.get("query")!, p.get("cursorMark")!]);
    if (requests.length === 1) return { ...page(1), hitCount: 2 };
    if (requests.length === 2) return { ...page(2), hitCount: 2 };
    return { hitCount: 2, resultList: page(3).resultList };
  } });
  assert.deepEqual(requests, [[recent, "*"], [gap, "*"], [gap, fixture + 2]]);
  assert.equal(start.detail.pages, 3);
  assert.equal(start.detail.read, 3);
  assert.equal(start.cursor.windows.length, 1);
  assert.equal(start.cursor.windows[0]!.cursor, fixture + 1);
  const resumed: string[][] = [];
  const result = await fetchEuropePmc({ ...source, cursor: { europePmc: start.cursor } }, {
    now: now + 86_400_000, read: async url => {
      const p = new URL(url).searchParams;
      resumed.push([p.get("query")!, p.get("cursorMark")!]);
      return emptyPage();
    },
  });
  assert.deepEqual(resumed, [
    [europePmcQuery(dated.url, "2024-03-01", "2024-03-08"), "*"], [recent, fixture + 1],
    [europePmcQuery(dated.url, to, "2024-03-08"), "*"],
  ]);
  assert.deepEqual(result.cursor.windows, []);
});

test("a Europe PMC gap failure preserves the last completed boundary until a successful retry", async t => {
  const id = "safe-pmc-" + tag(), cursor = afterPause("2024-02-21").cursor!;
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,config,cursor,interval_minutes)
    VALUES(${id},${id},'json_list','T1_5','editorial',${sql.json(dated)},${sql.json(cursor as never)},180)`;
  t.after(async () => { await sql`UPDATE sources SET enabled=false WHERE id=${id}`; });
  const reads: string[] = [];
  const retry = (fail: boolean) => collectSource(id, { europePmcRead: async url => {
    const q = new URL(url).searchParams.get("query")!;
    if (!q.includes("FIRST_PDATE:[2024-02-21 TO ")) return emptyPage();
    reads.push(q);
    if (fail) throw new FetchError(fixture, 503);
    return { hitCount: 1, resultList: { result: [{ id: tag(), title: "Synthetic missed study" }] } };
  } });
  const failure = await retry(true);
  assert.equal(failure.status, "failed");
  assert.equal(failure.error, "Europe PMC · 第 2 次请求（固定窗口）· HTTP 503");
  const [unchanged] = await sql`SELECT cursor, last_ok_at FROM sources WHERE id=${id}`;
  assert.deepEqual(unchanged!.cursor, cursor);
  assert.equal(unchanged!.last_ok_at, null);
  const success = await retry(false);
  assert.deepEqual([success.status, success.created, reads.length], ["ok", 1, 2]);
  const [row] = await sql`SELECT cursor, last_ok_at, fail_count, health FROM sources WHERE id=${id}`;
  assert.deepEqual(row!.cursor.europePmc.windows, []);
  assert.ok(row!.last_ok_at);
  assert.equal(row!.fail_count, 0);
  assert.equal(row!.health, "ok");
});

for (const ordinal of [1, 2, 3]) {
  test(`Europe PMC timeout on request ${ordinal} replays the exact prior fixed window`, async t => {
    const id = "safe-pmc-" + tag(), cursor = { ...initial, europePmc: pending() };
    await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,config,cursor,interval_minutes)
      VALUES(${id},${id},'json_list','T1_5','editorial',${sql.json(dated)},${sql.json(cursor as never)},180)`;
    t.after(async () => { await sql`UPDATE sources SET enabled=false WHERE id=${id}`; });
    let requests = 0;
    const failed = await collectSource(id, { europePmcRead: async () => {
      if (++requests === ordinal) throw new DOMException(fixture, "TimeoutError");
      return requests === 1 ? emptyPage() : page(requests);
    } });
    assert.equal(requests, ordinal);
    assert.equal(failed.status, "failed");
    assert.equal(failed.error, `Europe PMC · 第 ${ordinal} 次请求（${ordinal === 1 ? "最新页" : "固定窗口"}）· 请求超时`);
    const [saved] = await sql`SELECT cursor, last_ok_at FROM sources WHERE id=${id}`;
    assert.deepEqual(saved!.cursor, cursor);
    assert.equal(saved!.last_ok_at, null);
    const calls: URLSearchParams[] = [];
    const ok = await collectSource(id, { europePmcRead: async url => {
      calls.push(new URL(url).searchParams);
      return emptyPage();
    } });
    assert.equal(ok.status, "ok");
    assert.ok(calls.length <= 3);
    assert.equal(calls[0]!.get("cursorMark"), "*");
    assert.equal(calls[1]!.get("query"), cursor.europePmc.windows[0]!.query);
    assert.equal(calls[1]!.get("cursorMark"), fixture);
    const [afterRetry] = await sql`SELECT cursor, fail_count, health FROM sources WHERE id=${id}`;
    assert.deepEqual(afterRetry!.cursor.europePmc.windows, []);
    assert.equal(afterRetry!.fail_count, 0);
    assert.equal(afterRetry!.health, "ok");
  });
}

test("Europe PMC rejects damaged saved progress before requesting or overwriting any page", async t => {
  const id = "safe-pmc-" + tag(), cursor = { ...initial, europePmc: pending() };
  cursor.europePmc.windows[0]!.query = fixture + " different query";
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,config,cursor,interval_minutes)
    VALUES(${id},${id},'json_list','T1_5','editorial',${sql.json(dated)},${sql.json(cursor as never)},180)`;
  t.after(async () => { await sql`UPDATE sources SET enabled=false WHERE id=${id}`; });
  let requests = 0;
  const failed = await collectSource(id, { europePmcRead: async () => { requests++; return emptyPage(); } });
  const expected = "Europe PMC · 已保存的检索进度异常，保留原进度";
  assert.equal(requests, 0);
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, expected);
  const [saved] = await sql`SELECT s.cursor, s.last_ok_at, s.last_error, s.fail_count, s.health, r.error, r.status
    FROM sources s JOIN fetch_runs r ON r.source_id=s.id WHERE s.id=${id}`;
  assert.deepEqual({ ...saved }, { cursor, last_ok_at: null, last_error: expected, fail_count: 1,
    health: "degraded", error: expected, status: "failed" });
});

test("Europe PMC checks the whole matched chain while keeping valid v1 and changed queries usable", async () => {
  const source: SourceRow = { id: "fixture", name: "fixture", kind: "json_list", tier: "T1_5",
    participation_mode: "editorial", first_party: false, interval_minutes: 180, enabled: true,
    config: dated, cursor: null, fail_count: 0 };
  const now = Date.parse("2024-03-10");
  const window = pending().windows[0]!;
  const follow = { from: to, to: "2024-03-10", query: europePmcQuery(dated.url, to, "2024-03-10"),
    cursor: "*", read: 0, hitCount: 0 };
  const chain = { ...pending(), windows: [window, follow], queuedThrough: follow.to };
  const damaged = [
    ...[{ from: "invalid" }, { from: "2024-02-30", query: europePmcQuery(dated.url, "2024-02-30", to) },
      { from: "2024-03-08", query: europePmcQuery(dated.url, "2024-03-08", to) },
      { read: -1 }, { read: 1.5 }, { hitCount: -1 }, { hitCount: 4.5 }, { read: Number.MAX_SAFE_INTEGER + 1 },
      { cursor: "" }, { cursor: "  " }, { query: fixture }].map(change => ({ ...pending(), windows: [{ ...window, ...change }] })),
    { ...pending(), windows: null }, { ...pending(), windows: [null] },
    { ...pending(), queuedThrough: "invalid" }, { ...pending(), queuedThrough: "2024-03-08" },
    { ...chain, windows: [window, { ...follow, cursor: " " }] },
    { ...chain, windows: [window, { ...follow, from: "2024-03-08", query: europePmcQuery(dated.url, "2024-03-08", follow.to) }] },
  ];
  for (const europePmc of damaged) {
    const before = structuredClone(europePmc);
    let requests = 0;
    await assert.rejects(fetchEuropePmc({ ...source, cursor: { europePmc } }, { now,
      read: async () => { requests++; return emptyPage(); } }), /Europe PMC invalid saved progress/);
    assert.equal(requests, 0);
    assert.deepEqual(europePmc, before);
  }
  for (const europePmc of [chain, { ...pending(), windows: [{ ...window, hitCount: 14 }] }]) {
    const tokens: string[] = [];
    const result = await fetchEuropePmc({ ...source, cursor: { europePmc } }, { now,
      read: async url => { tokens.push(new URL(url).searchParams.get("cursorMark")!); return emptyPage(); } });
    assert.deepEqual(tokens, ["*", fixture, "*"]);
    assert.deepEqual(result.cursor.windows, []);
  }
  const changed = { ...source, config: { ...dated, url: dated.url.replace("query=drug", "query=other") }, cursor: { europePmc: damaged[0] } };
  const urls: URL[] = [];
  await fetchEuropePmc(changed, { now, read: async url => { urls.push(new URL(url)); return emptyPage(); } });
  assert.equal(urls.length, 1);
  assert.equal(urls[0]!.searchParams.get("cursorMark"), "*");
  assert.match(urls[0]!.searchParams.get("query")!, /^other /);
});

test("Europe PMC never replaces unrecognizable saved progress with a fresh seven-day search", async t => {
  const id = "safe-pmc-" + tag(), cursor = { ...initial, europePmc: { ...pending(), version: 2 } };
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,config,cursor,interval_minutes,last_ok_at)
    VALUES(${id},${id},'json_list','T1_5','editorial',${sql.json(dated)},${sql.json(cursor as never)},180,'2024-03-07T00:00:00Z')`;
  t.after(async () => { await sql`UPDATE sources SET enabled=false WHERE id=${id}`; });
  let requests = 0;
  const result = await collectSource(id, { europePmcRead: async () => { requests++; return emptyPage(); } });
  const expected = "Europe PMC · 已保存的检索进度异常，保留原进度";
  assert.equal(requests, 0);
  assert.equal(result.status, "failed");
  assert.equal(result.error, expected);
  const [saved] = await sql`SELECT s.cursor, s.last_ok_at = '2024-03-07T00:00:00Z' AS retained,
      s.next_fetch_at - s.last_fetch_at = interval '360 minutes' AS backoff, s.fail_count, s.last_error, r.status, r.error
    FROM sources s JOIN fetch_runs r ON r.source_id=s.id WHERE s.id=${id}`;
  assert.deepEqual({ ...saved }, { cursor, retained: true, backoff: true, fail_count: 1, last_error: expected, status: "failed", error: expected });
});

test("Europe PMC distinguishes a real query change from a damaged version or query key", async () => {
  const saved = pending(), source = afterPause(to);
  for (const europePmc of [
    false, "invalid", [], {}, { ...saved, version: undefined }, { ...saved, version: "1" },
    ...[undefined, false, null, "   ", "missing sort"].map(queryKey => ({ ...saved, queryKey })),
  ]) {
    let requests = 0;
    await assert.rejects(fetchEuropePmc({ ...source, cursor: { europePmc } }, {
      now: Date.parse(to), read: async () => { requests++; return emptyPage(); },
    }), /Europe PMC invalid saved progress/);
    assert.equal(requests, 0);
  }
});

test("Europe PMC refuses contradictory positions and corrupt cycle history in a pending window", async () => {
  const source = afterPause(to), window = pending().windows[0]!;
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  const start = { cursor: "*", read: 0, hitCount: 0 };
  for (const change of [
    { cursor: "*" }, { read: 0 }, { hitCount: 0 }, { ...start, hitCount: 3 }, { ...start, recentCursorHashes: [hash("a")] },
    ...[false, null, "bad", [4], ["abc"], [hash("a").toUpperCase()], [hash("a"), hash("a")],
      [hash(window.cursor)], Array.from({ length: 9 }, (_, i) => hash(String(i)))].map(recentCursorHashes => ({ recentCursorHashes })),
  ]) {
    const europePmc = { ...pending(), windows: [{ ...window, ...change }] };
    const before = structuredClone(europePmc);
    let requests = 0;
    await assert.rejects(fetchEuropePmc({ ...source, cursor: { europePmc } }, {
      now: Date.parse(to), read: async () => { requests++; return emptyPage(); },
    }), /Europe PMC invalid saved progress/);
    assert.equal(requests, 0);
    assert.deepEqual(europePmc, before);
  }
  for (const recentCursorHashes of [undefined, [], Array.from({ length: 8 }, (_, i) => hash(String(i)))]) {
    const europePmc = { ...pending(), windows: [{ ...window, hitCount: 1, recentCursorHashes }] };
    const tokens: string[] = [];
    const result = await fetchEuropePmc({ ...source, cursor: { europePmc } }, {
      now: Date.parse(to), read: async url => { tokens.push(new URL(url).searchParams.get("cursorMark")!); return emptyPage(); },
    });
    assert.deepEqual(tokens, ["*", fixture]);
    assert.deepEqual(result.cursor.windows, []);
  }
});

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

test("a due source and its fetch job commit together, preserving a later completion", async t => {
  const { scheduleSourceIfDue } = await import("@aihot/backend/sources/collect");
  const { getBoss, QUEUES } = await import("@aihot/backend/jobs/queue");
  const id = "safe-pmc-" + tag();
  await sql`INSERT INTO sources(id,name,kind,config,cursor,interval_minutes)
    VALUES(${id},${id},'json_list',${sql.json(config)},${sql.json(initial)},180)`;
  t.after(async () => {
    await sql`UPDATE sources SET enabled=false WHERE id=${id}`;
    const jobs = await sql<{ id: string }[]>`SELECT id FROM pgboss.job WHERE name=${QUEUES.fetchSource} AND singleton_key=${id}`;
    for (const job of jobs) await (await getBoss()).cancel(QUEUES.fetchSource, job.id);
  });
  const results = await Promise.all([scheduleSourceIfDue(id), scheduleSourceIfDue(id)]);
  assert.equal(results[0] + results[1], 1);
  const jobs = await sql`SELECT j.xmin = s.xmin AS atomic,
      s.next_fetch_at BETWEEN now() + interval '9 minutes' AND now() + interval '10 minutes' AS leased
    FROM sources s JOIN pgboss.job j ON j.singleton_key=s.id WHERE s.id=${id} AND j.name=${QUEUES.fetchSource}`;
  assert.equal(jobs.length, 1);
  assert.deepEqual({ ...jobs[0] }, { atomic: true, leased: true });
  await sql`UPDATE sources SET next_fetch_at=now()-interval '1 minute' WHERE id=${id}`;
  assert.equal(await scheduleSourceIfDue(id), 0, "already queued");
  const result = await collectSource(id, { europePmcRead: async () => ({ hitCount: 0, resultList: { result: [] } }) });
  assert.equal(result.status, "ok");
  assert.equal(await scheduleSourceIfDue(id), 0, "stale candidate");
  const [row] = await sql`SELECT extract(epoch FROM (next_fetch_at-last_ok_at))::int AS delay FROM sources WHERE id=${id}`;
  assert.equal(row!.delay, 10800);
});

test("no live job and no new job id leave a due source eligible", async t => {
  const { scheduleSourceIfDue } = await import("@aihot/backend/sources/collect");
  const { ensureQueue, getBoss, QUEUES } = await import("@aihot/backend/jobs/queue");
  const id = "safe-pmc-" + tag();
  await sql`INSERT INTO sources(id,name,kind,config) VALUES(${id},${id},'json_list',${sql.json(config)})`;
  t.after(async () => { await sql`UPDATE sources SET enabled=false WHERE id=${id}`; });
  await ensureQueue(QUEUES.fetchSource);
  const send = t.mock.method(await getBoss(), "send", async () => null);
  assert.equal(await scheduleSourceIfDue(id), 0);
  assert.equal(send.mock.callCount(), 1);
  const [row] = await sql`SELECT next_fetch_at FROM sources WHERE id=${id}`;
  assert.equal(row!.next_fetch_at, null);
});

test("failed source lease writes roll back the corresponding fetch job", async t => {
  const { scheduleSourceIfDue } = await import("@aihot/backend/sources/collect");
  const key = tag(), id = "safe-pmc-" + key, fn = "reject_lease_" + key;
  await sql`INSERT INTO sources(id,name,kind,config) VALUES(${id},${id},'json_list',${sql.json(config)})`;
  t.after(async () => {
    await sql.unsafe(`DROP TRIGGER IF EXISTS ${fn} ON sources`);
    await sql.unsafe(`DROP FUNCTION IF EXISTS ${fn}()`);
    await sql`UPDATE sources SET enabled=false WHERE id=${id}`;
  });
  await sql.unsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.id = '${id}' THEN RAISE EXCEPTION 'synthetic lease failure'; END IF;
      RETURN NEW;
    END $$`);
  await sql.unsafe(`CREATE TRIGGER ${fn} BEFORE UPDATE OF next_fetch_at ON sources FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
  await assert.rejects(scheduleSourceIfDue(id), /synthetic lease failure/);
  const [row] = await sql`SELECT next_fetch_at FROM sources WHERE id=${id}`;
  assert.equal(row!.next_fetch_at, null);
  assert.equal((await sql`SELECT 1 FROM pgboss.job WHERE name='sources.fetch' AND singleton_key=${id}`).length, 0);
});
