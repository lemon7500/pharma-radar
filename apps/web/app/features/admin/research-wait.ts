import { isBackfillStreak, type BackfillStage, type BackfillHistory, type ResearchWait } from "@aihot/contracts/research-wait";

type Counts = { total: number; waiting: number; retrying: number; breakdown?: ResearchWait };
const count = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0;

// Do not make an older API or an inconsistent aggregate look like an empty queue.
export function waitSummary({ total, waiting, retrying, breakdown: b }: Counts) {
  if (!b || ![total, waiting, retrying, b.both, b.retryDue, b.needsAnalysis, b.current,
    b.retryLater, b.recentlyClaimed, b.candidates, b.routineCandidates].every(count)) return null;
  const unique = waiting + retrying - b.both;
  if (b.both > Math.min(waiting, retrying) || b.retryDue > retrying ||
      b.current > retrying - b.both || b.retryLater > retrying - b.retryDue ||
      retrying - b.retryDue > b.needsAnalysis + b.current + b.retryLater ||
      b.needsAnalysis + b.current + b.retryLater + b.recentlyClaimed + b.candidates !== unique ||
      unique + b.routineCandidates > total) return null;
  return {
    unique, onlyWaiting: waiting - b.both, onlyRetry: retrying - b.both, both: b.both,
    due: b.retryDue, later: retrying - b.retryDue,
    gates: [
      ["主分析状态尚未满足条件", b.needsAnalysis],
      ["版本已匹配，暂未到复查期", b.current],
      ["等待重试时间", b.retryLater],
      ["近 24 小时已占用名额", b.recentlyClaimed],
      ["符合单篇筛选条件", b.candidates],
    ] as const,
    routine: b.routineCandidates,
  };
}

export function backfillLabel(job?: {
  status?: string; waiting?: boolean | null; waiting_reason?: string | null; backfill_disabled?: boolean | null;
}) {
  if (!job) return "暂无记录";
  if (job.status === "running") return "执行中";
  if (job.status === "failed") return "任务失败";
  if (job.status === "skipped") return "已跳过";
  if (job.status !== "ok") return "状态待核对";
  if (job.backfill_disabled === true) return "本轮未启用或已暂停";
  if (job.waiting === true) {
    if (job.waiting_reason === "priority-work") return "优先处理论文或事件任务";
    if (job.waiting_reason === "budget-or-receipt") return "等待模型额度或已有请求结果";
    return "等待原因待核对";
  }
  return "任务已结束";
}

export function backfillSummary(h?: BackfillHistory) {
  if (!h) return null;
  const outcomes = [
    ["优先处理论文或事件", h.priority],
    ["未启用或已暂停", h.disabled],
    ["等待模型额度或已有请求结果", h.deferred],
    ["已结束，记录了处理或失败", h.worked],
    ["已结束，未记录处理或失败", h.empty],
    ["尚无结束记录", h.running],
    ["任务失败", h.failed],
    ["已跳过", h.skipped],
    ["待核对", h.unverified],
  ] as const;
  if (![h.runs, h.processedItems, h.failedItems, ...outcomes.map(([, n]) => n)].every(count) ||
      outcomes.reduce((sum, [, n]) => sum + n, 0) !== h.runs) return null;
  const items = h.processedItems + h.failedItems;
  if (!Number.isSafeInteger(items) || items < h.worked || items > 20 * h.worked + 19 * h.deferred) return null;
  return { runs: h.runs, outcomes: outcomes.filter(([, n]) => n > 0),
    processed: h.processedItems, failed: h.failedItems };
}

export type BackfillState = { paused: boolean; pauseReason: string | null; failureStages?: readonly BackfillStage[] };

const stageNames: Record<BackfillStage, string> = {
  material: "准备材料", claim: "领取任务", model: "模型处理",
  "provider-rejected": "连接失败或服务拒绝", "unknown-receipt": "请求结果未知",
  "model-output": "模型输出不可用", validation: "研究信息校验",
  commit: "保存前核对或写入", publication: "归并或发布",
};

export function backfillTrace({ paused, failureStages }: BackfillState) {
  return paused && isBackfillStreak(failureStages)
    ? failureStages.map(stage => stageNames[stage]).join(" → ") : null;
}

export function backfillChanged(opened: BackfillState, current: BackfillState) {
  return opened.paused !== current.paused || opened.pauseReason !== current.pauseReason ||
    backfillTrace(opened) !== backfillTrace(current);
}

export function backfillFailure(requestId: unknown) {
  const message = "操作结果未确认。请先核对当前状态和审计记录，再决定是否重试。";
  return typeof requestId === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(requestId)
    ? message + "请求编号 " + requestId
    : message;
}

export function confirmsBackfill(result: unknown, target: boolean) {
  return !!result && typeof result === "object" && "paused" in result && result.paused === target;
}
