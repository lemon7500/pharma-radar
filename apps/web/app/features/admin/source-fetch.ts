import type { SourceFetch } from "@aihot/contracts/source-fetch";

// Only the allowlisted result reaches the loader payload, even across API versions.
export function cleanFetch(run: SourceFetch | null | undefined): SourceFetch | null | undefined {
  if (run == null) return run;
  const iso = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString() : null;
  const time = { startedAt: iso(run.startedAt), finishedAt: iso(run.finishedAt) };
  const uncertain = { ...time, state: "unverified" as const };
  if (!time.startedAt || (run.state === "unfinished" ? run.finishedAt !== null : !time.finishedAt)) return uncertain;
  switch (run.state) {
    case "unfinished":
    case "skipped":
    case "budget":
    case "failed": return { ...time, state: run.state };
    case "partial":
    case "ok": {
      const { found, added } = run.counts ?? {};
      if (!Number.isSafeInteger(found) || !Number.isSafeInteger(added) || added < 0 || found < added) return uncertain;
      const counts = { found, added };
      if (run.state === "partial") return found > 0 && found <= 15 ? { ...time, state: "partial", counts } : uncertain;
      if (typeof run.pending !== "boolean") return uncertain;
      return { ...time, state: "ok", counts, pending: run.pending };
    }
    default: return uncertain;
  }
}

export function fetchLabel(run: SourceFetch | null | undefined): string {
  if (run === undefined) return "请到信源详情核对本次抓取";
  if (run === null) return "暂无抓取明细";
  const uncertain = "抓取明细与信源状态待核对";
  switch (run.state) {
    case "unfinished": return "尚无结束记录";
    case "skipped": return "本次跳过";
    case "budget": return "等待采集预算";
    case "failed": return "本次抓取失败";
    case "unverified": return uncertain;
    case "partial":
    case "ok": {
      const { found, added } = run.counts;
      if (run.state === "partial") return `续读中断 · 首页命中 ${found} 条，新增 ${added} 条`;
      return `本次抓取成功 · 命中 ${found} 条，新增 ${added} 条${run.pending ? " · 窗口待续读" : ""}`;
    }
    default: return uncertain;
  }
}
