import { test } from "node:test";
import assert from "node:assert/strict";
import { backfillTrace, backfillChanged, backfillFailure, backfillLabel, confirmsBackfill, backfillSummary, waitSummary } from "../app/features/admin/research-wait.ts";

const breakdown = { both: 2, retryDue: 3, needsAnalysis: 1, current: 1, retryLater: 1, recentlyClaimed: 1, candidates: 3, routineCandidates: 5 };
const input = { total: 12, waiting: 5, retrying: 4, breakdown };

test("overlap, due retries and routine scans are different denominators", () => {
  const summary = waitSummary(input)!;
  assert.equal(summary.unique, 7);
  assert.deepEqual([summary.onlyWaiting, summary.both, summary.onlyRetry], [3, 2, 2]);
  assert.deepEqual([summary.due, summary.later, summary.routine], [3, 1, 5]);
  assert.equal(summary.gates.reduce((n, [, value]) => n + value, 0), 7);
  assert.equal(waitSummary({ ...input, waiting: 4, retrying: 4, breakdown: { ...breakdown,
    both: 4, current: 0, candidates: 1 } })?.unique, 4);
});

test("missing and inconsistent counters do not become zero or double count papers", () => {
  assert.equal(waitSummary({ ...input, breakdown: undefined }), null);
  for (const patch of [{both:5}, {retryDue:5}, {retryDue:0}, {retryDue:4}, {candidates:4}, {routineCandidates:6},
    {needsAnalysis:-1}, {retryDue:1.5}, {retryDue:NaN}, {current:3, candidates:1}]) {
    assert.equal(waitSummary({ ...input, breakdown: { ...breakdown, ...patch } }), null);
  }
  assert.equal(waitSummary({total:0, waiting:0, retrying:0, breakdown:{
    both:0, retryDue:0, needsAnalysis:0, current:0, retryLater:0, recentlyClaimed:0, candidates:0, routineCandidates:0,
  }})?.unique, 0);
});

test("an old batch does not diagnose individual deferrals or expose its payload", () => {
  const job = {status:"ok", waiting:true, waiting_reason:"priority-work"};
  assert.equal(backfillLabel(), "暂无记录");
  assert.equal(backfillLabel(job), "优先处理论文或事件任务");
  assert.equal(backfillLabel({ ...job, waiting_reason:"budget-or-receipt" }), "等待模型额度或已有请求结果");
  assert.equal(backfillLabel({ ...job, waiting_reason:"private" }), "等待原因待核对");
  assert.equal(backfillLabel({ ...job, backfill_disabled:true }), "本轮未启用或已暂停");
  assert.equal(backfillLabel({ ...job, status:"failed" }), "任务失败");
  assert.equal(backfillLabel({ ...job, status:"running" }), "执行中");
  assert.equal(backfillLabel({ status:"ok" }), "任务已结束");
});

const zero = { runs:0, priority:0, disabled:0, deferred:0, worked:0, empty:0,
  running:0, failed:0, skipped:0, unverified:0, processedItems:0, failedItems:0 };

test("history counts task outcomes separately from papers processed before waiting", () => {
  const h = backfillSummary({ ...zero, runs:6, priority:1, disabled:1, deferred:1, failed:1, empty:1,
    unverified:1, processedItems:2, failedItems:3 });
  assert.ok(h);
  assert.equal(h.runs, 6);
  assert.equal(h.processed, 2);
  assert.equal(h.failed, 3);
  assert.deepEqual(h.outcomes.map(([name]) => name), ["优先处理论文或事件", "未启用或已暂停",
    "等待模型额度或已有请求结果", "已结束，未记录处理或失败", "任务失败", "待核对"]);
  assert.equal(backfillSummary({ ...zero, runs:1, worked:1, processedItems:20 })?.processed, 20);
});

test("missing, contradictory or invalid backfill history is not an empty window", () => {
  assert.equal(backfillSummary(), null);
  assert.equal(backfillSummary(zero)?.runs, 0);
  for (const patch of [{runs:1}, {failed:-1, running:1}, {priority:undefined}, {processedItems:1},
    {runs:1, worked:1}, {runs:1, deferred:1, processedItems:20}, {runs:1, worked:1, failedItems:21},
    {failedItems:NaN}, {runs:1, skipped:0.5, unverified:0.5}]) {
    assert.equal(backfillSummary({ ...zero, ...patch } as typeof zero), null);
  }
});

test("backfill confirmations are bound to the original state, including the pause reason", () => {
  const stopped = { paused: true, pauseReason: "Automatic" };
  const active = { paused: false, pauseReason: "Resumed" };
  assert.equal(backfillChanged(stopped, { ...stopped }), false);
  assert.equal(backfillChanged(stopped, active), true);
  assert.equal(backfillChanged(active, stopped), true);
  assert.equal(backfillChanged(stopped, { ...stopped, pauseReason: "Manual" }), true);
  assert.equal(backfillChanged(active, { ...active, pauseReason: null }), true);
});

test("backfill failures show only a valid correlation id, even with a legacy response", () => {
  const id = "cc172739-0a76-4868-95db-612ed62851c5";
  assert.ok(backfillFailure(id).endsWith(id));
  for (const value of [undefined, "bad", id + " extra", id + "\n", 100, {}, ["a"]]) {
    assert.equal(backfillFailure(value), backfillFailure(undefined));
    assert.match(backfillFailure(value), /核对/);
    assert.doesNotMatch(backfillFailure(value), /请求编号/);
  }
});

test("a successful backfill response must explicitly confirm the requested state", () => {
  for (const value of [true, false]) {
    assert.ok(confirmsBackfill({ paused: value }, value));
    for (const bad of [null, undefined, { paused: !value }, {}, value, { paused: String(value) }]) {
      assert.equal(confirmsBackfill(bad, value), false);
    }
  }
});

test("automatic backfill pauses report ordered stages and invalidate stale confirmations", () => {
  const state = { paused: true, pauseReason: "held", failureStages: ["material", "unknown-receipt", "commit"] } as const;
  assert.equal(backfillTrace(state), "准备材料 → 请求结果未知 → 保存前核对或写入");
  assert.equal(backfillTrace({ ...state, paused: false }), null);
  assert.equal(backfillChanged(state, { ...state, failureStages: [...state.failureStages] }), false);
  assert.equal(backfillChanged(state, { ...state, failureStages: ["commit", "unknown-receipt", "material"] }), true);
  for (const failureStages of [undefined, null, "detail", [], Array(3), ["model", "model", "detail"], ["model", "model", {}]]) {
    const legacy = { ...state, failureStages: failureStages as never };
    assert.equal(backfillTrace(legacy), null);
    assert.equal(backfillChanged(state, legacy), true);
  }
});
