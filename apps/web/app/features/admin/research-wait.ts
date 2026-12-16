import type { ResearchWait } from "@aihot/contracts/research-wait";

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
