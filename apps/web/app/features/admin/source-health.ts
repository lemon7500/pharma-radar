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

function windowLabel(window: unknown): string | null {
  if (!window || typeof window !== "object") return null;
  const { from, to, read, hitCount } = window as Record<string, unknown>;
  const validDay = (day: unknown): day is string => typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day)
    && Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
  if (!validDay(from) || !validDay(to) || from > to
    || typeof read !== "number" || !Number.isSafeInteger(read) || read < 0
    || typeof hitCount !== "number" || !Number.isSafeInteger(hitCount) || hitCount < 0) return null;
  return `${from}—${to} 已读 ${read}/${hitCount || "待查询"}`;
}

/** A failed continuation can retain new items without advancing the saved window.
 *  Describe this run only. A later run may already have finished that window. */
export function pmcRunSummary(run: {
  status: string;
  found_count: number | null;
  new_count: number | null;
  detail: {
    provider?: string;
    partialLatest?: unknown;
    truncated?: unknown;
    pages?: number;
    pendingWindows?: unknown;
    bibliographyConflicts?: number;
  } | null;
}): { tone: "warn" | "ok"; text: string; title?: string } | null {
  const { detail, status, found_count: found, new_count: added } = run;
  if (!detail || (detail.provider != null && detail.provider !== "europe-pmc")) return null;
  if (status === "failed" && detail.partialLatest === true) {
    const valid = added !== null && Number.isSafeInteger(added) && added >= 0
      && found !== null && Number.isSafeInteger(found) && found >= 1 && found <= 15 && found >= added;
    const count = valid ? `新增 ${added} 条` : "新增数待核";
    return { tone: "warn", text: `续读中断，首页${count}，本次未推进窗口` };
  }
  if (status !== "ok" || detail.provider !== "europe-pmc") return null;
  const { pages, pendingWindows, truncated } = detail;
  if (!pages || !Number.isSafeInteger(pages) || pages < 1 || pages > 3 || typeof truncated !== "boolean"
    || (detail.partialLatest !== undefined && detail.partialLatest !== false)
    || (pendingWindows !== undefined && (!Array.isArray(pendingWindows) || !!pendingWindows.length !== truncated))) {
    return { tone: "warn", text: "续读状态待核" };
  }
  if (!truncated) return { tone: "ok", text: `${pages} 页 · 窗口已读完` };
  const labels = Array.isArray(pendingWindows) ? pendingWindows.map(windowLabel) : [];
  if (labels.includes(null)) return { tone: "warn", text: "续读状态待核" };
  return { tone: "warn", text: `${pages} 页 · 窗口待续读`, ...(labels.length ? { title: labels.join("；") } : {}) };
}
