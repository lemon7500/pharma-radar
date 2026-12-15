export { sourceIssue } from "@aihot/contracts/source-issue";

export function sourceTime(iso: string | null): string {
  if (!iso) return "—";
  const date = new Date(Date.parse(iso) + 8 * 3600_000);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toISOString().slice(0, 19).replace("T", " ");
}

// A scheduled job may temporarily reserve this slot. It is not a promise of a fetch.
export function sourceTimes(s: {
  enabled: boolean;
  last_fetch_at: string | null;
  last_ok_at: string | null;
  next_fetch_at: string | null;
}): [string, string][] {
  return [
    ["最近尝试", sourceTime(s.last_fetch_at)],
    ["上次成功", sourceTime(s.last_ok_at)],
    ["最早调度", !s.enabled ? "已暂停" : s.next_fetch_at ? sourceTime(s.next_fetch_at) : "未设置"],
  ];
}

export const scheduleNote = "时间均为北京时间。到达最早调度时间后还要等待系统扫描，排队中的任务也会临时推迟该时间。";
