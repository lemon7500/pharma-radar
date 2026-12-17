import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanFetch, fetchLabel } from "../app/features/admin/source-fetch.ts";

const time = { startedAt: "2026-12-16T02:02:09Z", finishedAt: "2026-12-16T02:03:00Z" };

test("only a completed, verified run has ordinary candidate and insert counts", () => {
  const ok = { ...time, state: "ok" as const, counts: { found: 0, added: 0 }, pending: false };
  assert.equal(fetchLabel(ok), "本次抓取成功 · 命中 0 条，新增 0 条");
  assert.equal(fetchLabel({ ...ok, counts: { found: 45, added: 3 }, pending: true }),
    "本次抓取成功 · 命中 45 条，新增 3 条 · 窗口待续读");
  for (const added of [-1, 2, 0.5, NaN]) {
    assert.match(fetchLabel(cleanFetch({ ...ok, counts: { found: 1, added } })), /待核对/);
  }
});

test("older servers, missing history and incomplete attempts are distinct", () => {
  assert.match(fetchLabel(undefined), /信源详情/);
  assert.equal(fetchLabel(null), "暂无抓取明细");
  assert.equal(fetchLabel({ ...time, state: "unfinished", finishedAt: null }), "尚无结束记录");
  assert.equal(fetchLabel({ ...time, state: "budget" }), "等待采集预算");
  assert.equal(fetchLabel({ ...time, state: "skipped" }), "本次跳过");
  assert.equal(fetchLabel({ ...time, state: "failed" }), "本次抓取失败");
  assert.match(fetchLabel({ ...time, state: "unverified" }), /待核对/);
});

test("an interrupted continuation never looks like a successful batch", () => {
  const run = { ...time, state: "partial" as const, counts: { found: 15, added: 2 } };
  assert.equal(fetchLabel(run), "续读中断 · 首页命中 15 条，新增 2 条");
  assert.match(fetchLabel(cleanFetch({ ...run, counts: { found: 16, added: 2 } })), /待核对/);
});

test("the browser receives only normalized fields even with extra upstream data", () => {
  const candidate = { ...time, state: "ok" as const, pending: true, detail: "hidden",
    error: "hidden", counts: { found: 2, added: 1, query: "hidden" } };
  const run = cleanFetch(candidate);
  assert.equal(run?.state, "ok");
  assert.ok(!JSON.stringify(run).includes("hidden"));
  assert.equal(cleanFetch({ ...candidate, startedAt: "hidden" })?.state, "unverified");
  assert.equal(cleanFetch({ ...candidate, finishedAt: null })?.state, "unverified");
});
