import { tag } from "./setup.ts";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { sql, closeDb } from "@aihot/backend/db";
import { collectSource } from "@aihot/backend/sources/collect";
import { FetchError } from "@aihot/backend/sources/types";

after(async () => { await closeDb(); });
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
