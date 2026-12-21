import assert from "node:assert/strict";
import { test } from "node:test";
import { pmcRunSummary, sourceIssue, sourceTime, sourceTimes } from "../app/features/admin/source-health.ts";

const prefix = "Europe PMC · ";
const fixed = "第 2 次请求（固定窗口）· ";
const row = {
  enabled: true,
  last_ok_at: "2026-12-15T04:51:26Z",
  last_fetch_at: "2026-12-15T15:48:15.307Z",
  next_fetch_at: "2026-12-15T21:48:15.307Z",
};

test("distinguishes the last attempt, last success and next scheduling boundary in Beijing", () => {
  assert.deepEqual(sourceTimes(row), [
    ["最近尝试", "2026-12-15 23:48:15"],
    ["上次成功", "2026-12-15 12:51:26"],
    ["最早调度", "2026-12-16 05:48:15"],
  ]);
  assert.equal(sourceTime("2027-01-01T00:00:01+08:00"), "2027-01-01 00:00:01");
  assert.equal(sourceTime("2026-12-31T16:00:00Z"), "2027-01-01 00:00:00");
});

test("paused, never-run and invalid clocks cannot imply successful or pending collection", () => {
  assert.equal(sourceTimes({ ...row, enabled: false })[2][1], "已暂停");
  assert.deepEqual(sourceTimes({ ...row, last_ok_at: null, last_fetch_at: null, next_fetch_at: null })
    .map(([, value]) => value), ["—", "—", "未设置"]);
  assert.equal(sourceTime("invalid"), "—");
});

test("keeps only known request positions, codes and diagnoses", () => {
  for (const detail of [
    fixed + "续页标记前后有空白，保留原进度", fixed + "窗口计数不一致，保留原进度", fixed + "窗口末页标记异常，保留原进度", fixed + "同一窗口重复记录，保留原进度",
    fixed + "空页命中数下降，保留原进度", "第 3 次请求（固定窗口）· 复取空页与上次不一致",
    "第 3 次请求（固定窗口）· 复取续页标记异常", "第 3 次请求（固定窗口）· 复取记录与窗口不符",
    fixed + "HTTP 503", fixed + "缺少续页标记", fixed + "返回页与请求不符", "第 1 次请求（最新页）· 读取响应超时",
    "第 3 次请求（固定窗口）· 续页标记回到已读位置", "预算等待", "入库与排队失败",
    "已保存的检索进度异常，保留原进度",
  ]) assert.equal(sourceIssue(prefix + detail), detail);
  assert.equal(sourceIssue("The operation was aborted due to timeout"), "请求超时");
  assert.equal(sourceIssue(null), null);
});

test("rejects arbitrary details, fake request labels and extended messages before rendering", () => {
  for (const raw of [
    prefix + fixed + "续页标记前后有空白，保留原进度 private", prefix + fixed + "窗口计数不一致，保留原进度 private", prefix + fixed + "窗口末页标记异常，保留原进度 private", prefix + fixed + "同一窗口重复记录，保留原进度 private",
    "https://invalid.example/private", prefix + fixed + "HTTP 503 extra", prefix + fixed + "HTTP 503\n",
    prefix + fixed + "HTTP 600", prefix + fixed + "请求超时\nprivate", prefix + "预算等待 extra",
    prefix + "第 2 次请求（最新页）· HTTP 503", prefix + "第 4 次请求（固定窗口）· HTTP 503",
    prefix + fixed + "复取记录与窗口不符 private", prefix + fixed + "空页命中数下降，保留原进度\n",
    "Request timed out at private", "请求取消 <example>",
  ]) assert.equal(sourceIssue(raw), "其他采集异常（原文已隐藏）");
});

test("runs can filter a mix of legacy errors and sanitized labels without exposing raw messages", () => {
  for (const detail of [fixed + "HTTP 503", "请求超时", "预算等待", "其他采集异常（原文已隐藏）"]) {
    assert.equal(sourceIssue(detail, true), detail);
  }
  assert.equal(sourceIssue(prefix + fixed + "HTTP 503", true), fixed + "HTTP 503");
  assert.equal(sourceIssue(fixed + "HTTP 503"), "其他采集异常（原文已隐藏）");
  for (const detail of [fixed + "HTTP 503 extra", "预算等待\n", "HTTP 503", "请求超时 https://example.invalid/"]) {
    assert.equal(sourceIssue(detail, true), "其他采集异常（原文已隐藏）");
  }
});

const partial = { status: "failed", detail: { partialLatest: true }, found_count: 12, new_count: 2 };

test("a failed continuation can add records without completing its window", () => {
  assert.deepEqual(pmcRunSummary(partial), { tone: "warn", text: "续读中断，首页新增 2 条，本次未推进窗口" });
  assert.equal(pmcRunSummary({ ...partial, new_count: 0 })?.text, "续读中断，首页新增 0 条，本次未推进窗口");
  assert.equal(pmcRunSummary({ ...partial, detail: { ...partial.detail, bibliographyConflicts: 2 } })?.text,
    pmcRunSummary(partial)?.text);
});

test("an interrupted scan with missing or inconsistent counts makes no claims about inserts", () => {
  for (const change of [{ new_count: null }, { new_count: -1 }, { new_count: 2.5 }, { new_count: 13 },
    { found_count: null }, { found_count: 0, new_count: 0 }, { found_count: 16 }, { found_count: 1.5 }, { new_count: Number.MAX_SAFE_INTEGER + 1 }]) {
    assert.equal(pmcRunSummary({ ...partial, ...change })?.text, "续读中断，首页新增数待核，本次未推进窗口");
  }
});

test("no inference from errors, unrelated runs, or truthy strings", () => {
  for (const detail of [null, {}, { partialLatest: false }, { partialLatest: "true" }, { provider: "rss" }]) {
    assert.equal(pmcRunSummary({ ...partial, detail }), null);
  }
  for (const status of ["ok", "started", "running", "skipped"]) {
    assert.equal(pmcRunSummary({ ...partial, status }), null);
  }
});

test("only a successful, explicitly complete Europe PMC run can claim completion", () => {
  const detail = { provider: "europe-pmc", pages: 2, truncated: false };
  assert.deepEqual(pmcRunSummary({ ...partial, status: "ok", detail }), { tone: "ok", text: "2 页 · 窗口已读完" });
  assert.deepEqual(pmcRunSummary({ ...partial, status: "ok", detail: { ...detail, truncated: true } }),
    { tone: "warn", text: "2 页 · 窗口待续读" });
  assert.equal(pmcRunSummary({ ...partial, detail }), null);
  for (const bad of [{ pages: 4 }, { pages: 0 }, { pages: 1.5 }, { truncated: undefined }, { truncated: "false" },
    { partialLatest: true }, { pendingWindows: [{}] }]) {
    assert.equal(pmcRunSummary({ ...partial, status: "ok", detail: { ...detail, ...bad } })?.tone, "warn");
  }
});

test("only validated window dates and counts reach the tooltip", () => {
  const window = { from: "2026-12-01", to: "2026-12-02", read: 30, hitCount: 71 };
  const summary = (entry: unknown) => pmcRunSummary({ ...partial, status: "ok",
    detail: { provider: "europe-pmc", pages: 3, truncated: true, pendingWindows: [entry] } });
  assert.equal(summary(window)?.title, "2026-12-01—2026-12-02 已读 30/71");
  assert.equal(summary({ ...window, read: 0, hitCount: 0 })?.title, "2026-12-01—2026-12-02 已读 0/待查询");
  for (const bad of [null, 1, "foo", {}, { ...window, from: "2026-11-31" }, { ...window, to: "2026-11-30" },
    { ...window, read: "private" }, { ...window, read: 0.5 }, { ...window, hitCount: -1 }, { ...window, to: "private" }]) {
    assert.deepEqual(summary(bad), { tone: "warn", text: "续读状态待核" });
  }
});
