import { SITE } from "@aihot/industry/site";
import { useCallback, useRef, useState } from "react";
import { Link, useFetcher } from "react-router";
import { useEffect } from "react";
import type { Route } from "./+types/runs";
import { adminGet } from "../../lib/admin.server";
import { useAdminAction } from "../../features/admin/action";
import { budgetClock, budgetTiming, type ModelBudget } from "../../features/admin/budget";
import { HEALTH_LABEL } from "../../features/admin/labels";
import type { BackfillHistory, ResearchWait } from "@aihot/contracts/research-wait";
import { backfillTrace, backfillChanged, backfillFailure, backfillLabel, confirmsBackfill, backfillSummary, waitSummary, type BackfillState } from "../../features/admin/research-wait";
import type { SourceFetch } from "@aihot/contracts/source-fetch";
import { cleanFetch, fetchLabel } from "../../features/admin/source-fetch";
import { scheduleNote, sourceIssue, sourceTime, sourceTimes } from "../../features/admin/source-health";
import { ago, bj, duration, num } from "../../features/admin/format";
import { AdminPage, Badge, Button, Card, DataTable, Dot, Empty, Field, healthTone, Json, ReasonDialog, Select, Stat, Time } from "../../features/admin/ui";

type Row = Record<string, any>;
interface SourceRow {
  id: string; name: string; health: string; fail_count: number;
  last_fetch_at: string | null; last_ok_at: string | null; next_fetch_at: string | null; last_error: string | null;
  latestFetch?: SourceFetch | null;
  attention?: boolean; stale?: boolean; overdue?: boolean;
}

interface Runs {
  publicationLatency:{
    waiting:{count:number;recentCount:number;historicalOrUnknownCount:number;oldestDiscoveredAt:string|null;oldestWaitMinutes:number|null};
    firstPublic:{sampleCount:number;p50Minutes:number|null;p95Minutes:number|null};
    indexOnly:{count:number;recentCount:number;historicalOrUnknownCount:number;oldestFirstPublicAt:string|null;oldestAgeMinutes:number|null;untrackedCount:number};
  };
  deferredEvents:Array<{queue:string;reason:string;service:string|null;n:number;next:string;oldest:string}>;
  modelBudget: ModelBudget;
  research:BackfillState & {breakdown?:ResearchWait;history?:BackfillHistory;rejected:number;rejectedFields:Array<{reason:string;count:number}>;processingVersion:string;total:number;ready:number;insufficient:number;waiting:number;retrying:number;attempted:number;database_bytes:string|number;requests:number;cost:string|null};
  checkedAt: string;
  processes: Array<{ role: string; pid: number; host: string; release: string; startedAt: string; at: string; alive: boolean; mode?:string; status?:string }>;
  jobs: Row[];
  timeline: Row[];
  queues: Array<{ name: string; state: string; n: number; oldest: string }>;
  failedJobs: Row[];
  lagging: SourceRow[];
  sourceChecks?: { total: number; attention: number; rows: SourceRow[] };
  receipts: { counts: Record<string, number>; unknownTotal?: number; issues: Row[] };
  deliveries: Row[];
  errors: Row[];
  retrying: { count: number; next: string | null };
  ingest: Row[];
  leaderboard: { at: string; sources: Array<{ key: string; ok: boolean; at: string; lastOkAt: string | null; changed?: boolean; rows?: number; error?: string }> } | null;
}


export async function loader({ request }: Route.LoaderArgs) {
  const runs = await adminGet<Runs>(request, "/api/admin/runs");
  // Older API versions sent the original message in lagging. Filter before serialization.
  const safe = (s: SourceRow) => ({
    id: s.id, name: s.name, health: s.health, fail_count: s.fail_count,
    last_fetch_at: s.last_fetch_at, last_ok_at: s.last_ok_at, next_fetch_at: s.next_fetch_at,
    attention: s.attention, stale: s.stale, overdue: s.overdue,
    last_error: sourceIssue(s.last_error, true), latestFetch: cleanFetch(s.latestFetch),
  });
  return {
    ...runs, lagging: runs.lagging.map(safe),
    sourceChecks: runs.sourceChecks && { ...runs.sourceChecks, rows: runs.sourceChecks.rows.map(safe) },
  };
}

export const meta: Route.MetaFunction = () => [{ title: `运行 · ${SITE.name} 后台` }];

const STATE_LABEL: Record<string, string> = { created: "排队", retry: "等待重试", active: "执行中" };

function attemptLabel(row: Row) {
  return row.attempts > 0 ? `第 ${row.attempts} 次` : "次数未记录";
}

function attemptTime(value?: string | null) {
  const time = value ? Date.parse(value) : NaN;
  if (!Number.isFinite(time)) return "未记录";
  return new Date(time + 8 * 3600_000).toISOString().slice(0, 23).replace("T", " ");
}

function SourceChecks({ checks, lagging }: { checks: Runs["sourceChecks"]; lagging: SourceRow[] }) {
  const rows = checks?.rows ?? lagging;
  return (
    <Card title="信源采集" right={<Link className="text-accent" to="/admin/sources">全部信源</Link>} pad={false}>
      <div className="border-b border-line px-4 py-3 text-[12.5px] leading-relaxed text-ink-3">
        {checks ? (
          <p className="mb-1 font-semibold text-ink">
            信源状态需关注 {checks.attention} / {checks.total}
            {checks.total > rows.length && ` · 仅列出前 ${rows.length} 个，需关注的排在前面`}
          </p>
        ) : <p>当前仅有部分异常记录，请到信源页逐项核对。</p>}
        <p>这里列出已启用的 RSS、网页列表、JSON 和 X 信源。实际采集范围取决于任务配置，批次结束不代表每个信源都已更新。</p>
        <p>每个信源只显示最近开始的抓取。命中数是筛选前的候选数，新增数是新入库的资料数。分析和公开进度另计。</p>
        <p>{scheduleNote}</p>
      </div>
      {!rows.length ? <Empty>{checks ? "当前范围内没有启用的信源" : "暂无异常记录"}</Empty> : (
        <ul className="divide-y divide-line">
          {rows.map(s => {
            const run = s.latestFetch;
            const showWarning = s.attention !== false && s.health === "ok";
            const notes = [
              !s.last_fetch_at ? "信源尚未记录尝试时间" : !s.last_ok_at ? "暂无成功记录" : s.stale ? "长期未成功" : "",
              !s.next_fetch_at ? "未设置调度时间" : s.overdue ? "超过调度时间 30 分钟" : "",
            ].filter(Boolean).join(" · ");
            return (
              <li key={s.id} className="grid items-center gap-3 px-4 py-3 text-[13px] sm:grid-cols-2">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <Link className="font-semibold break-all text-ink hover:text-accent" to={`/admin/sources/${encodeURIComponent(s.id)}`}>{s.name}</Link>
                    <Badge tone={showWarning ? "warn" : healthTone(s.health)}>信源{showWarning ? "需关注" : HEALTH_LABEL[s.health] ?? "未检查"}</Badge>
                    {s.fail_count > 0 && <span>连续失败 {s.fail_count} 次</span>}
                  </div>
                  <p className="mt-1 break-words text-ink">{fetchLabel(run)}</p>
                  {run?.startedAt && <p className="mt-1 text-[12px] text-ink-3">
                    {run.finishedAt ? "结束" : "开始"} {sourceTime(run.finishedAt ?? run.startedAt)}
                  </p>}
                  {s.last_error && <p className="mt-1 break-words text-ink-2">信源最近记录 · {s.last_error}</p>}
                  {notes && <p className="mt-1 text-[12px] text-ink-3">{notes}</p>}
                </div>
                <dl className="grid gap-1">
                  {sourceTimes({ ...s, enabled: true }).map(([label, value]) => (
                    <div key={label} className="flex flex-wrap justify-between gap-x-2">
                      <dt className="text-ink-3">{label}</dt>
                      <dd className="num">{value}</dd>
                    </div>
                  ))}
                </dl>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

function ResearchWaitPanel({ research, last }: { research: Runs["research"]; last?: Row }) {
  const summary = waitSummary(research);
  const history = backfillSummary(research.history);
  return (
    <section className="mt-4 border-t border-line pt-4 text-[13px]" aria-label="研究整理等待明细">
      <p className="text-ink-2">最近一次旧稿任务{last && <>（{bj(last.started_at, true)} 开始）</>} · {backfillLabel(last)}</p>
      {!history ? (
        <p className="mt-2 text-ink-3">近 24 小时旧稿任务统计待核对。</p>
      ) : history.runs === 0 ? (
        <p className="mt-2 text-ink-3">近 24 小时没有旧稿任务的开始记录。请核对采集批次和剩余执行时间。</p>
      ) : (
        <details className="mt-2">
          <summary className="cursor-pointer py-3 font-medium">近 24 小时旧稿任务共 {num(history.runs)} 次，查看执行情况</summary>
          <p className="text-ink-3">按开始时间统计，每次任务只计一类。尚未进入回填步骤的采集批次不计入。</p>
          <dl className="my-2 grid gap-x-8 gap-y-1 sm:grid-cols-2">
            {history.outcomes.map(([name, value]) => (
              <div key={name} className="flex justify-between gap-2">
                <dt>{name}</dt><dd className="num shrink-0">{num(value)} 次</dd>
              </div>
            ))}
          </dl>
          <p>可核实的任务共记录处理 {num(history.processed)} 篇次，失败 {num(history.failed)} 篇次。</p>
          <p className="mt-1 text-ink-3">含等待前已完成的工作。重复整理分别计数，模型请求、已占名额和新公开资料另计。</p>
        </details>
      )}
      {!summary ? (
        <p className="mt-2 text-ink-3">暂无可核对的等待明细。待整理和待重试可能重叠，请勿相加。</p>
      ) : (
        <>
          <h3 className="mt-4 font-semibold">待整理或重试共 {num(summary.unique)} 篇</h3>
          <p className="mt-1">仅待整理 {num(summary.onlyWaiting)} · 两者均有 {num(summary.both)} · 仅待重试 {num(summary.onlyRetry)}</p>
          <p className="mt-1 text-ink-3">全部待重试中，已到期 {num(summary.due)} 篇，未到期 {num(summary.later)} 篇。到期后仍需满足其他条件。</p>
          <details className="mt-2">
            <summary className="cursor-pointer py-3 font-medium">查看旧稿筛选条件</summary>
            <p className="text-ink-3">以上 {num(summary.unique)} 篇按首个未满足的条件分列，每篇只计一次。等待重试时间一栏仅统计通过前两项的资料。</p>
            <dl className="my-2 grid gap-x-8 gap-y-1 sm:grid-cols-2">
              {summary.gates.map(([name, value]) => (
                <div key={name} className="flex justify-between gap-2">
                  <dt>{name}</dt><dd className="num">{num(value)}</dd>
                </div>
              ))}
            </dl>
            <p>此外还有 {num(summary.routine)} 篇因缺少材料指纹、尚未检查或距上次检查超过 7 天，符合复查条件。</p>
            <p className="mt-2 text-ink-3">这里显示当前筛选条件。实际执行还受暂停设置、优先任务、模型额度、每日上限和批次时限影响。</p>
          </details>
        </>
      )}
    </section>
  );
}

type BatchWindow = {
  from: string; checkedAt: string; skipped: number; unmatched: number; truncated: boolean;
  batches: Array<{
    admittedAt: string; endedAt: string | null; ok: number; waits: number;
    retention: boolean; state: "ordered" | "missing" | "failed" | "running" | "uncertain";
  }>;
};

const labels = { ordered: "顺序相符", missing: "记录未齐", failed: "阶段失败", running: "尚未结束", uncertain: "需核对" };

function BatchRows({ data }: { data: BatchWindow }) {
  if (data.truncated) return <p role="status">记录过多，无法核对完整区间。请查看任务时间线。</p>;
  return <>
    <p className="mb-2 text-[13px]" role="status">
      北京时间 {bj(data.from, true)} 至 {bj(data.checkedAt, true)} · 准入记录 {data.batches.length} 条 · 跳过 {data.skipped} 次
      {data.unmatched > 0 && <strong> · 另有 {data.unmatched} 条记录无法归组</strong>}
    </p>
    <p className="mb-3 text-[12px] leading-5 text-ink-3">按准入时间和 12 个常规阶段的顺序推定归组，清理任务另计。配置或时间限制可能使部分阶段跳过。只计明确标注的等待。顺序相符无法证明属于同一次运行，也不能确认信源抓取成功。请用 UTC 时间核对 GitHub 日志，另查派发 CPU。</p>
    <div className="max-h-96 overflow-y-auto">
      <DataTable dense rows={data.batches} rowKey={b => data.batches.indexOf(b)} empty="这段时间没有可核对的准入记录" columns={[
        { key: "at", label: "准入时间", render: b => <time dateTime={b.admittedAt} className="num whitespace-nowrap">
          {attemptTime(b.admittedAt)}<small className="block text-ink-3">UTC {b.admittedAt}</small>
        </time> },
        { key: "result", label: "记录核对", render: b => <Badge tone={b.state === "ordered" ? "info" : b.state === "failed" ? "bad" : "warn"}>{labels[b.state]}</Badge> },
        { key: "ok", label: "常规阶段 OK（含等待）", render: b => b.state === "uncertain" ? "—" : b.ok + " / 12" },
        { key: "waits", label: "标注等待", render: b => b.state === "uncertain" ? "—" : b.waits },
        { key: "last", label: "最近阶段结束", render: b => b.state === "uncertain" ? "—" : <span className="num whitespace-nowrap">{attemptTime(b.endedAt)}</span> },
        { key: "extra", label: "含清理", render: b => b.state === "uncertain" ? "—" : b.retention ? "是" : "未见" },
      ]} />
    </div>
  </>;
}

function BatchHistory() {
  const [state, setState] = useState<BatchWindow | "idle" | "loading" | "failed">("idle");
  async function load() {
    setState("loading");
    try {
      const response = await fetch("/api/admin/batch-history", {
        credentials: "same-origin", mode: "same-origin", redirect: "error", cache: "no-store",
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (!Array.isArray(data?.batches) || typeof data.truncated !== "boolean") throw new Error();
      setState(data);
    } catch { setState("failed"); }
  }
  return <Card className="mt-5" title="采集批次核对" right={<Button size="sm" busy={state === "loading"} onClick={load}>
    {state === "failed" ? "重试" : state === "loading" ? "读取中" : "读取近 26 小时"}
  </Button>}>
    {typeof state === "object" ? <BatchRows data={state} /> : <p role="status" className="text-[13px] text-ink-3">
      {state === "failed" ? "未能读取批次，请检查登录状态后重试。" : state === "loading" ? "正在核对准入与阶段记录…" : "手动读取一次快照，方便核对过去一天的采集记录。此表不会随页面自动刷新。"}
    </p>}
  </Card>;
}

export default function RunsAdmin({ loaderData }: Route.ComponentProps) {
  const refresh = useFetcher<typeof loader>();
  const r = refresh.data && refresh.data.checkedAt > loaderData.checkedAt ? refresh.data : loaderData;
  const timing = budgetTiming(r.modelBudget);
  const { run, pending, busy } = useAdminAction();
  const [receipt, setReceipt] = useState<Row | null>(null);
  const [billed, setBilled] = useState("");
  const closeReceipt = useCallback(() => setReceipt(null), []);
  const [delivery, setDelivery] = useState<Row | null>(null);
  const [outcome, setOutcome] = useState<"sent" | "drop" | "resend">("sent");
  // Failure group to put back into processing ("" = every failure of the last 30 days).
  const [requeue, setRequeue] = useState<string | null>(null);
  const [backfill, setBackfill] = useState<BackfillState | null>(null);
  const [backfillError, setBackfillError] = useState("");
  const openedBackfill = useRef<BackfillState | null>(null);
  const submittingBackfill = useRef(false);
  // ReasonDialog resets its input when the close callback changes.
  const closeBackfill = useCallback(() => {
    if (submittingBackfill.current) return;
    openedBackfill.current = null;
    setBackfill(null);
    setBackfillError("");
  }, []);
  const failureTrace = backfillTrace(r.research);
  const staleBackfill = backfill !== null && backfillChanged(backfill, r.research);

  // Live view: refresh every 20 s while visible.
  useEffect(() => {
    const t = setInterval(() => document.visibilityState === "visible" && refresh.state === "idle" && refresh.load("/admin/runs"), 20_000);
    return () => clearInterval(t);
  }, [refresh]);

  const backlog = new Map<string, Record<string, { n: number; oldest: string }>>();
  for (const q of r.queues) backlog.set(q.name, { ...(backlog.get(q.name) ?? {}), [q.state]: { n: q.n, oldest: q.oldest } });
  const queued = r.queues.filter((q) => q.state !== "active").reduce((a, q) => a + q.n, 0);
  const worker = r.processes.find((p) => p.role === "worker");
  const batchState = worker?.mode === 'batch' ? worker.status : null;
  const workerTone = batchState === 'finished' ? 'muted' : batchState === 'failed' ? 'bad' : worker?.alive ? 'ok' : 'bad';
  const workerLabel = batchState === 'finished' ? '上轮已结束' : batchState === 'failed' ? '上轮运行失败' : worker ? (worker.alive ? '运行中' : '心跳中断') : '无心跳';
  const failing = r.jobs.filter((j) => j.status === "failed");
  const unknownInList = r.receipts.issues.filter((x) => x.status === "unknown").length;
  const unknownTotal = r.receipts.unknownTotal ?? unknownInList;
  const recentReceipts = Object.values(r.receipts.counts).reduce((a, b) => a + b, 0);

  return (
    <AdminPage title="运行" subtitle={<>任务、队列、信源延迟与需要人工核对的回执和投递。每 20 秒自动刷新 · 最近检查 {bj(r.checkedAt)}</>}>
      <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Stat
          label="worker"
          value={<span className="inline-flex items-center gap-2 text-[18px]"><Dot tone={workerTone} />{workerLabel}</span>}
          hint={worker ? `${worker.host} · ${batchState ? '上轮结束' : '心跳'} ${ago(worker.at)}` : "worker 未上报心跳"}
        />
        <Stat label="队列积压" value={num(queued)} tone={queued > 500 ? "warn" : undefined} hint="排队与等待重试" />
        <Stat label="失败的定时任务" value={num(failing.length)} tone={failing.length ? "bad" : "ok"} hint="最近一次运行失败" />
        <Stat label={r.receipts.unknownTotal == null ? "列表中结果未知" : "回执结果未知（全部）"} value={num(unknownTotal)} tone={unknownTotal ? "bad" : "ok"} hint={`近 7 天新建 ${num(recentReceipts)} 条回执`} />
        <Stat label="投递待核实" value={num(r.deliveries.filter((d) => d.status === "unknown").length)} tone={r.deliveries.some((d) => d.status === "unknown") ? "bad" : "ok"} />
      </div>

      <div className="mb-5"><Card title="收录时效">
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <Stat label="等待检查或整理" value={num(r.publicationLatency.waiting.count)}
            hint={`近期发表 ${num(r.publicationLatency.waiting.recentCount)} · 历史或日期未知 ${num(r.publicationLatency.waiting.historicalOrUnknownCount)}`} />
          <Stat label="最老等待" value={r.publicationLatency.waiting.oldestWaitMinutes===null?'—':`${num(r.publicationLatency.waiting.oldestWaitMinutes,1)} 分钟`}
            hint={r.publicationLatency.waiting.oldestDiscoveredAt?`发现于 ${bj(r.publicationLatency.waiting.oldestDiscoveredAt,true)}`:'没有等待资料'} />
          <Stat label="首次公开中位耗时" value={r.publicationLatency.firstPublic.p50Minutes===null?'—':`${num(r.publicationLatency.firstPublic.p50Minutes,1)} 分钟`}
            hint={`最近 7 天新增可追踪记录 ${num(r.publicationLatency.firstPublic.sampleCount)} 条`} />
          <Stat label="首次公开 P95 耗时" value={r.publicationLatency.firstPublic.p95Minutes===null?'—':`${num(r.publicationLatency.firstPublic.p95Minutes,1)} 分钟`}
            hint="发现到首次公开，95% 样本不超过此值" />
        </div>
        <div className="mt-4 grid gap-3 border-t border-line pt-4 text-[13px] sm:grid-cols-2">
          <p>已公开待导读 <strong>{num(r.publicationLatency.indexOnly.count)}</strong> 条 <span className="text-ink-3">· 近期发表 {num(r.publicationLatency.indexOnly.recentCount)} · 历史或日期未知 {num(r.publicationLatency.indexOnly.historicalOrUnknownCount)}</span></p>
          <p>最老已公开待整理 <strong>{r.publicationLatency.indexOnly.oldestAgeMinutes===null?'—':`${num(r.publicationLatency.indexOnly.oldestAgeMinutes,1)} 分钟`}</strong>
            {r.publicationLatency.indexOnly.untrackedCount>0 && <span className="text-ink-3"> · {num(r.publicationLatency.indexOnly.untrackedCount)} 条旧稿未记录首次公开时间</span>}</p>
        </div>
        <p className="mt-4 text-[12px] leading-6 text-ink-3">等待资料尚需基本检查或整理，并不代表它们应当公开。近期发表指来源日期在过去 48 小时内，其余归为历史或日期未知。耗时仅从站内发现算到真实首次公开，样本仅含新增可追踪的公开记录；只有日期的发表记录不计算小时延迟，旧稿缺少首次公开记录时不补造时间。</p>
      </Card></div>

      <ReasonDialog
        open={backfill !== null}
        title={backfill?.paused ? "恢复渐进回填" : "暂停渐进回填"}
        description="此操作只影响旧稿整理。采集与阅读照常运行，恢复后每天仍最多整理 20 篇。"
        confirmLabel="应用"
        busy={pending === "research-pause"}
        reasonReadOnly={pending === "research-pause"}
        confirmDisabled={staleBackfill}
        onClose={closeBackfill}
        onSubmit={async (reason) => {
          if (!backfill || openedBackfill.current !== backfill || staleBackfill || submittingBackfill.current) return false;
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 20_000);
          submittingBackfill.current = true;
          setBackfillError("");
          try {
            return (await run("POST", "/api/admin/research/backfill", { paused: !backfill.paused, reason }, {
              label: "research-pause", success: "回填状态已更新",
              signal: controller.signal, accept: (result) => confirmsBackfill(result, !backfill.paused),
              onFailure: (id) => setBackfillError(backfillFailure(id)),
            })) !== null;
          } finally {
            clearTimeout(timer);
            submittingBackfill.current = false;
          }
        }}
      >
        {staleBackfill && <p role="alert" className="text-hot">回填状态或原因已变更。请取消并重新核对。</p>}
        {backfillError && <p role="alert" className="break-words text-hot">{backfillError}</p>}
      </ReasonDialog>
      <div className="mb-5"><Card title="研究整理与资源用量" right={<Button size="sm" disabled={busy || refresh.state !== "idle" || backfill !== null} onClick={() => {
        const state = { paused: r.research.paused, pauseReason: r.research.pauseReason, failureStages: r.research.failureStages };
        openedBackfill.current = state;
        setBackfill(state);
      }}>{r.research.paused?'恢复渐进回填':'暂停渐进回填'}</Button>}>
        {r.research.paused && <p className="mb-4 text-[13px] text-hot">已暂停：{r.research.pauseReason || '管理员暂停'}</p>}
        <div className="grid grid-cols-2 gap-4 text-[13px]"><p>导读已整理 <strong>{r.research.ready}</strong> / {r.research.total}</p><p>材料不足 <strong>{r.research.insufficient}</strong></p><p>未整理或版本待更新 <strong>{r.research.waiting}</strong></p><p>字段有拒收 <strong>{r.research.rejected}</strong></p><p>待重试 <strong>{r.research.retrying}</strong></p><p>全库近 24 小时已占名额 <strong>{r.research.attempted}</strong> / 20</p><p>数据库 <strong>{(Number(r.research.database_bytes)/1048576).toFixed(1)}</strong> MiB</p><p>24 小时回填模型请求 <strong>{r.research.requests}</strong> 次</p><p>已记录费用 <strong>{r.research.cost === null ? "服务商未提供" : Number(r.research.cost).toFixed(4)}</strong></p></div>
        {failureTrace && <p className="mb-4 text-[13px] leading-6 text-ink-2">连续三篇失败的环节（从早到晚）<br />{failureTrace}<br />请先核对任务与回执。仅凭失败环节无法判断调用次数或计费情况。
          {r.research.failureStages?.includes("unknown-receipt") && <>请求结果未知时，请先核对服务商账单。无法确认时保留阻断。</>}</p>}
        <ResearchWaitPanel research={r.research} last={r.jobs.find(j => j.job === "research.backfill")} />
        <p className="mt-4 text-[12px] text-ink-3">当前处理版本为 {r.research.processingVersion}。待整理含未整理或版本待更新的资料。请求次数和费用只统计近 24 小时的研究回填，包含重试。完整用量和账单请在服务商核对。暂停后保留正常采集与阅读。</p><Json value={r.research.rejectedFields} label="字段拒收原因统计" />
      </Card></div>
      <div className="mb-5"><Card title="等待额度与回执的事件任务">
        <p className="mb-3 text-[13px] text-ink-3">额度按实际模型请求次数滚动计算。同一篇资料可能用到多次请求，复用已有结果不扣额度。</p>
        {r.modelBudget.remaining && <p className="mb-3 text-[13px]">默认模型各窗口总余额（次） · 1 分钟 {num(r.modelBudget.remaining.minute)} · 1 小时 {num(r.modelBudget.remaining.hour)} · 24 小时 {num(r.modelBudget.remaining.day)}</p>}
        {r.modelBudget.reserve && <div className="mb-3 rounded-lg border border-line p-3 text-[13px] leading-6">
          <p>后台任务各窗口余额（次） · 1 分钟 <strong>{num(r.modelBudget.reserve.remainingBackground.minute)}</strong> · 1 小时 <strong>{num(r.modelBudget.reserve.remainingBackground.hour)}</strong> · 24 小时 <strong>{num(r.modelBudget.reserve.remainingBackground.day)}</strong></p>
          <p>近 {r.modelBudget.reserve.recentHours} 小时内发表的资料自动分析预留每小时 {num(r.modelBudget.reserve.reserved.hour)} 次、每 24 小时 {num(r.modelBudget.reserve.reserved.day)} 次。预留计入总额度，新稿还可使用其他剩余额度。</p>
        </div>}
        <div className="mb-4 text-[13px] leading-6">
          {timing.state === "unreported" && <p>未提供模型额度数据。</p>}
          {timing.state === "stopped" && <p>已停止调用默认模型。</p>}
          {timing.state === "waiting" && <>
            <p>{timing.sharedBlocked
              ? <>总额度已用尽。{timing.sharedAt ? <>预计 <time dateTime={timing.sharedAt}>{budgetClock(timing.sharedAt)}</time> 有额度释放。</> : "释放时间待确认。"}</>
              : "新稿仍有可用额度，后台任务已达到预留策略下的上限。"}</p>
            <p>事件摘要、简报和旧稿等后台任务{timing.backgroundAt ? <>预计 <time dateTime={timing.backgroundAt}>{budgetClock(timing.backgroundAt)}</time> 有可用额度。</> : "的可用时间待确认。"}时间均为北京时间。实际处理还需等待调度和额度复核。</p>
          </>}
        </div>
        <DataTable dense rows={r.deferredEvents} rowKey={d=>`${d.queue}-${d.reason}-${d.service}`} empty="没有等待恢复的事件任务" columns={[
          {key:'queue',label:'任务',render:d=>d.queue==='events.digest'?'事件摘要':'资料归组'},
          {key:'reason',label:'等待原因',render:d=><Badge tone="warn">{d.reason==='budget'?'等待额度':'等待已有请求完成'}</Badge>},
          {key:'count',label:'数量',align:'right',render:d=>num(d.n)},
          {key:'next',label:'下次检查',render:d=><Time at={d.next} />},
        ]} />
        <p className="mt-3 text-[12px] text-ink-3">下次检查还需等待定时任务实际启动。已收到的结果会复用；结果未知的请求继续保留在下方供核对。</p>
      </Card></div>
      <div className="grid gap-5 xl:grid-cols-2">
        <Card title="队列" pad={false}>
          <DataTable
            dense
            rows={[...backlog.entries()]}
            rowKey={([name]) => name}
            empty="队列是空的"
            columns={[
              { key: "n", label: "队列", render: ([name]) => <span className="font-mono text-[12.5px]">{name}</span> },
              ...(["created", "retry", "active"] as const).map((st) => ({
                key: st,
                label: STATE_LABEL[st],
                align: "right" as const,
                render: ([, v]: [string, Record<string, { n: number; oldest: string }>]) => (v[st] ? <span title={`最早 ${bj(v[st]!.oldest, true)}`}>{num(v[st]!.n)}</span> : <span className="text-ink-4">0</span>),
              })),
              { key: "old", label: "最早排队", render: ([, v]) => <Time at={v.created?.oldest ?? v.retry?.oldest ?? null} /> },
            ]}
          />
        </Card>
        <Card title="定时任务" pad={false}>
          <DataTable
            dense
            rows={r.jobs}
            rowKey={(j) => j.job}
            columns={[
              { key: "j", label: "任务", render: (j) => <span className="font-mono text-[12.5px]">{j.job}</span> },
              { key: "s", label: "上次", render: (j) => <Badge tone={j.waiting ? "warn" : j.status === "ok" ? "ok" : j.status === "failed" ? "bad" : "muted"} title={j.waiting ? (j.waiting_reason==='priority-work'?'等待新资料处理完成':'等待额度或已有请求') : j.error ?? undefined}>{j.waiting ? "等待恢复" : j.status ?? "运行中"}</Badge> },
              { key: "at", label: "时间", render: (j) => <Time at={j.started_at} /> },
              { key: "d", label: "耗时", align: "right", render: (j) => duration(j.started_at, j.finished_at) },
              { key: "f", label: "24h 失败", align: "right", render: (j) => (j.failed_24h ? <span className="text-hot">{j.failed_24h}/{j.runs_24h}</span> : `0/${j.runs_24h}`) },
            ]}
          />
        </Card>
      </div>

      {r.failedJobs.length > 0 && (
        <Card className="mt-5" title="24 小时内失败的队列任务" pad={false}>
          <DataTable
            dense
            rows={r.failedJobs}
            rowKey={(j) => j.name}
            columns={[
              { key: "n", label: "队列", render: (j) => <span className="font-mono text-[12.5px]">{j.name}</span> },
              { key: "c", label: "失败", align: "right", render: (j) => num(j.failed) },
              { key: "l", label: "最近", render: (j) => <Time at={j.last} /> },
              { key: "o", label: "最近错误", render: (j) => <span className="line-clamp-2 font-mono text-[11.5px] text-ink-3">{j.last_output}</span> },
            ]}
          />
        </Card>
      )}

      <div className="mt-5 grid gap-5 xl:grid-cols-2">
        <Card title="需要核对的付费回执" right={<span>最多显示 40 条，结果未知优先</span>} pad={false}>
          <div className="px-4 py-2 text-xs leading-relaxed text-ink-3">
            近 7 天新建的回执按当前状态统计 · {Object.entries(r.receipts.counts).map(([k, v]) => `${k} ${num(v)}`).join(" · ") || "无"}
            <p>下表包括所有时段的未知回执、近 3 天更新的失败回执和等待超过 15 分钟的回执。</p>
            {unknownTotal > unknownInList && <p className="text-amber">还有 {num(unknownTotal - unknownInList)} 条未知回执未显示。</p>}
          </div>
          <DataTable
            dense
            rows={r.receipts.issues}
            rowKey={(x) => x.id}
            empty="没有待处理的回执"
            columns={[
              { key: "id", label: "回执", render: (x) => <span className="num whitespace-nowrap">#{x.id}<br />{attemptLabel(x)}</span> },
              { key: "s", label: "状态", render: (x) => <Badge tone={x.status === "unknown" ? "bad" : "warn"}>{x.status}</Badge> },
              { key: "w", label: "服务", render: (x) => <span className="whitespace-nowrap">{x.service}{x.model ? ` · ${x.model}` : ""}</span> },
              { key: "p", label: "用途", render: (x) => (x.subject && /^[\w-]{10,}$/.test(x.subject) && x.purpose.includes("analy") ? <Link className="text-accent" to={`/admin/content/${x.subject}`}>{x.purpose}</Link> : x.purpose) },
              { key: "e", label: "错误", render: (x) => <span className="line-clamp-2 text-[12px] text-ink-3" title={x.error ?? ""}>{x.error}</span> },
              { key: "a", label: "", render: (x) => (x.status === "unknown" ? <Button size="sm" onClick={() => { setBilled(""); setReceipt(x); }}>核对</Button> : null) },
            ]}
          />
        </Card>
        <Card title="需要核实的投递" pad={false}>
          <DataTable
            dense
            rows={r.deliveries}
            rowKey={(d) => d.id}
            empty="没有待核实的投递"
            columns={[
              { key: "t", label: "目标", render: (d) => d.target_key },
              { key: "s", label: "状态", render: (d) => <Badge tone={d.status === "unknown" ? "bad" : "warn"}>{d.status}</Badge> },
              { key: "sub", label: "内容", render: (d) => (d.subject_kind === "selected" ? <Link className="text-accent" to={`/admin/content/${d.subject_id}`}>{d.subject_id}</Link> : `${d.subject_kind} ${d.subject_id}`) },
              { key: "at", label: "时间", render: (d) => <Time at={d.updated_at} /> },
              { key: "a", label: "", render: (d) => <Button size="sm" onClick={() => setDelivery(d)}>处理</Button> },
            ]}
          />
        </Card>
      </div>

      <div className="mt-5 grid gap-5">
        <SourceChecks checks={r.sourceChecks} lagging={r.lagging} />
        <Card
          title="处理失败（30 天，按错误归类）"
          right={
            <span className="flex items-center gap-3">
              {r.retrying.count > 0 && <span>等待重试 {num(r.retrying.count)} 条 · 下一次 <Time at={r.retrying.next} /></span>}
              {r.errors.length > 0 && <Button size="sm" onClick={() => setRequeue("")}>全部重新处理</Button>}
            </span>
          }
          pad={false}
        >
          <DataTable
            dense
            rows={r.errors}
            rowKey={(e) => e.error}
            empty="没有处理失败"
            columns={[
              { key: "e", label: "错误", render: (e) => <span className="font-mono text-[11.5px] text-ink-2">{e.error}</span> },
              { key: "n", label: "条数", align: "right", render: (e) => num(e.n) },
              { key: "x", label: "示例", render: (e) => <Link className="text-accent" to={`/admin/content/${e.example}`}>查看</Link> },
              { key: "l", label: "最近", render: (e) => <Time at={e.last} /> },
              { key: "a", label: "", align: "right", render: (e) => <Button size="sm" onClick={() => setRequeue(e.error)}>重新处理</Button> },
            ]}
          />
        </Card>
      </div>

      {r.leaderboard && (
        <Card
          className="mt-5"
          title="模型榜评测来源"
          right={<span>最近抓取 {bj(r.leaderboard.at)} · 成功 {r.leaderboard.sources.filter((x) => x.ok).length}/{r.leaderboard.sources.length}</span>}
          pad={false}
        >
          <div className="max-h-[360px] overflow-y-auto">
            <DataTable
              dense
              rows={r.leaderboard.sources}
              rowKey={(x) => x.key}
              columns={[
                { key: "k", label: "来源", render: (x) => <span className="font-mono text-[12.5px]">{x.key}</span> },
                { key: "s", label: "上次抓取", render: (x) => <Badge tone={x.ok ? "ok" : "bad"}>{x.ok ? (x.changed ? "有更新" : "无变化") : "失败"}</Badge> },
                { key: "ok", label: "上次成功", render: (x) => <Time at={x.lastOkAt} /> },
                { key: "n", label: "行数", align: "right", render: (x) => (x.rows == null ? "—" : num(x.rows)) },
                { key: "e", label: "错误", render: (x) => <span className="line-clamp-1 text-[12px] text-ink-3" title={x.error ?? ""}>{x.error}</span> },
              ]}
            />
          </div>
        </Card>
      )}

      <BatchHistory />

      <div className="mt-5 grid gap-5 xl:grid-cols-2">
        <Card title="任务时间线" pad={false}>
          <div className="max-h-[420px] overflow-y-auto">
            <DataTable
              dense
              rows={r.timeline}
              rowKey={(t) => t.id}
              columns={[
                { key: "at", label: "开始", render: (t) => <span className="num whitespace-nowrap">{bj(t.started_at)}</span> },
                { key: "j", label: "任务", render: (t) => <span className="font-mono text-[12px]">{t.job}</span> },
                { key: "s", label: "结果", render: (t) => <Badge tone={t.waiting ? "warn" : t.status === "ok" ? "ok" : t.status === "failed" ? "bad" : "muted"} title={t.error ?? undefined}>{t.waiting ? "等待恢复" : t.status ?? "运行中"}</Badge> },
                { key: "d", label: "耗时", align: "right", render: (t) => duration(t.started_at, t.finished_at) },
              ]}
            />
          </div>
        </Card>
        <Card title="外部上报" pad={false}>
          {r.ingest.length ? (
            <DataTable
              dense
              rows={r.ingest}
              rowKey={(e) => `${e.client}-${e.created_at}`}
              columns={[
                { key: "at", label: "时间", render: (e) => <Time at={e.created_at} /> },
                { key: "c", label: "客户端", render: (e) => e.client },
                { key: "k", label: "类型", render: (e) => e.kind },
                { key: "s", label: "结果", render: (e) => <Badge tone={e.status === "ok" ? "ok" : e.status === "error" ? "bad" : "muted"} title={e.error ?? undefined}>{e.status}</Badge> },
                { key: "x", label: "摘要", render: (e) => <Json value={e.summary} label="摘要" /> },
              ]}
            />
          ) : (
            <Empty>还没有外部上报（公众号截图监控、采集脚本）</Empty>
          )}
        </Card>
      </div>

      {r.processes.length > 0 && (
        <Card className="mt-5" title="进程">
          <ul className="grid gap-2 text-[13px] sm:grid-cols-2 lg:grid-cols-3">
            {r.processes.map((p) => (
              <li key={p.role} className="flex items-center gap-2">
                <Dot tone={p.mode==='batch' && p.status==='finished' ? 'muted' : p.mode==='batch' && p.status==='failed' ? 'bad' : p.alive ? "ok" : "bad"} />
                <span className="font-medium">{p.role}</span>
                <span className="text-ink-3">{p.host} · pid {p.pid} · {p.release} · 启动于 {bj(p.startedAt)}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <ReasonDialog
        open={!!receipt}
        title={`核对回执 #${receipt?.id ?? ""}`}
        description="结果未知的请求不会自动重发。请核对供应商账单，无法确认时请取消并保持阻断。放行后重试可能再次计费。"
        confirmLabel="记录并放行"
        busy={pending === "release"}
        onClose={closeReceipt}
        onSubmit={async (note) => (billed === "true" || billed === "false") && (await run("POST", `/api/admin/receipts/${receipt!.id}/release`, { billed: billed === "true", note, attempt: receipt!.attempts }, { label: "release", success: "已放行" })) !== null}
      >
        {receipt && (
          <div className="break-words rounded-panel bg-bg-sunk p-3 text-[13px] leading-relaxed text-ink-2">
            <p>{receipt.service}{receipt.model ? ` · ${receipt.model}` : ""} · {receipt.purpose}</p>
            <p className="num">{attemptLabel(receipt)} · 本站记录时间（北京时间） {attemptTime(receipt.attempt_started_at)}</p>
            <p>{receipt.has_request_id == null ? "供应商请求编号状态未知" : receipt.has_request_id ? "已记录供应商请求编号" : "未见供应商请求编号"}。历史补录的时间或编号可能来自更早的请求，不能据此判定计费。</p>
          </div>
        )}
        <Field label="供应商是否计费">
          <Select required value={billed} onChange={(e) => setBilled(e.target.value)}>
            <option value="" disabled>请选择核对结果</option>
            <option value="false">未计费（请求没有被接受）</option>
            <option value="true">已计费（结果没有取回）</option>
          </Select>
        </Field>
      </ReasonDialog>
      <ReasonDialog
        open={requeue !== null}
        title={requeue ? "重新处理这一类失败" : "重新处理全部失败"}
        description="这些文章会重新进入处理队列（正文、判断、发布）。模型调用会重新计费；供应商拒绝的内容可能再次失败。"
        confirmLabel="重新处理"
        busy={pending === "requeue"}
        onClose={() => setRequeue(null)}
        onSubmit={async (reason) => (await run("POST", "/api/admin/processing/requeue", { group: requeue || null, reason }, { label: "requeue", success: "已重新排队" })) !== null}
      />
      <ReasonDialog
        open={!!delivery}
        title="处理投递"
        description="先到对应飞书群确认有没有收到。确认没收到再重发；开发环境不会真的发出。"
        confirmLabel="确认"
        danger={outcome === "resend"}
        busy={pending === "delivery"}
        onClose={() => setDelivery(null)}
        onSubmit={async (note) => (await run("POST", `/api/admin/deliveries/${delivery!.id}/resolve`, { outcome, note }, { label: "delivery", success: "已处理" })) !== null}
      >
        <Field label="结果">
          <Select value={outcome} onChange={(e) => setOutcome(e.target.value as typeof outcome)}>
            <option value="sent">群里已收到，标记为已送达</option>
            <option value="drop">不再发送</option>
            <option value="resend">群里没有，重新发送</option>
          </Select>
        </Field>
      </ReasonDialog>
    </AdminPage>
  );
}
