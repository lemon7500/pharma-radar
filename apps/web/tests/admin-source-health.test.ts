import assert from "node:assert/strict";
import { test } from "node:test";
import { sourceIssue, sourceTime, sourceTimes } from "../app/features/admin/source-health.ts";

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
    fixed + "HTTP 503", fixed + "缺少续页标记", "第 1 次请求（最新页）· 读取响应超时",
    "第 3 次请求（固定窗口）· 续页标记回到已读位置", "预算等待", "入库与排队失败",
    "已保存的检索进度异常，保留原进度",
  ]) assert.equal(sourceIssue(prefix + detail), detail);
  assert.equal(sourceIssue("The operation was aborted due to timeout"), "请求超时");
  assert.equal(sourceIssue(null), null);
});

test("rejects arbitrary details, fake request labels and extended messages before rendering", () => {
  for (const raw of [
    "https://invalid.example/private", prefix + fixed + "HTTP 503 extra", prefix + fixed + "HTTP 503\n",
    prefix + fixed + "HTTP 600", prefix + fixed + "请求超时\nprivate", prefix + "预算等待 extra",
    prefix + "第 2 次请求（最新页）· HTTP 503", prefix + "第 4 次请求（固定窗口）· HTTP 503",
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
