// Keep the same limited vocabulary in both server loaders. Neither source names,
// response bodies nor request URLs from an error belong in the rendered page.
const phases = new Set([
  "预算等待", "已保存的检索进度异常，保留原进度", "配置检查失败", "准备检索失败",
  "整理候选资料失败", "入库与排队失败", "保存采集进度失败", "记录采集结果失败",
]);

const failures = new Set([
  "响应格式异常", "响应缺少结果列表", "文献字段映射失败", "命中数异常", "缺少续页标记",
  "未读完却返回空页", "续页标记类型异常", "续页标记为空白", "续页标记指向起点",
  "续页标记未变化", "续页标记回到已读位置", "地址校验超时", "收到响应头前超时",
  "重定向处理超时", "读取响应超时", "请求超时", "请求取消", "连接超时", "等待响应头超时",
  "域名解析失败", "连接中断", "请求失败",
]);

const provider = "Europe PMC · ";
const requests = [
  "第 1 次请求（最新页）· ",
  "第 2 次请求（固定窗口）· ",
  "第 3 次请求（固定窗口）· ",
];

export function sourceIssue(error: string | null): string | null {
  if (!error) return null;
  if (error === "The operation was aborted due to timeout" || error === "Request timed out") return "请求超时";
  if (error.startsWith(provider)) {
    const detail = error.slice(provider.length);
    if (phases.has(detail)) return detail;
    for (const label of requests) {
      if (!detail.startsWith(label)) continue;
      const cause = detail.slice(label.length);
      if (failures.has(cause) || /^HTTP [1-5][0-9]{2}$/.test(cause)) return label + cause;
    }
  }
  return "其他采集异常（原文已隐藏）";
}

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
