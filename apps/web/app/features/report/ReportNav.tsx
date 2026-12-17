// Moving between reports: the archive column on desktop, a tab row and recent-issue chips on phones.
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import type { ReportNavigationEntry, ReportKind } from "@aihot/contracts/site";
import { loadDailyMonth, type MonthChange, type MonthUpdates } from "./archive-month";
import { PillTabs } from "../../components/ui/Tabs";
import { IconChevronRight } from "../../components/icons";
import { KINDS, KIND_LABEL, KIND_PATH, archiveGroups, archiveMark, chipLabel, reportPath } from "./format";

/** 日报 / 周报 / 月报 as the site's pill switch, spread across the column. */
function KindSwitch({ kind }: { kind: ReportKind }) {
  return <PillTabs fill layoutId="report-kind" label="切换日报、周报、月报" active={kind} items={KINDS.map((k) => ({ key: k, label: KIND_LABEL[k], to: KIND_PATH[k] }))} />;
}

interface MonthProps {
  updates: MonthUpdates;
  onMonth: (id: string, change: MonthChange) => void;
}

/** All issues of this kind, grouped with the current issue highlighted. */
export function ReportArchive({ kind, index, current, updates, onMonth }: MonthProps & {
  kind: ReportKind; index: ReportNavigationEntry[]; current: string | null;
}) {
  const groups = archiveGroups(kind, index);
  const openId = groups.find((g) => g.entries.some((e) => e.key === current))?.id ?? groups[0]?.id;
  return (
    <aside className="sticky top-0 hidden h-dvh w-[280px] shrink-0 flex-col border-r border-line bg-[color-mix(in_srgb,var(--sidebar)_50%,var(--surface))] pl-5 pr-3 lg:flex dark:bg-[color-mix(in_srgb,var(--sidebar)_50%,var(--bg))]">
      <div className="pb-4 pt-8">
        <KindSwitch kind={kind} />
      </div>
      <div className="border-b border-line-strong pb-2 pl-1 text-[11.5px] font-semibold tracking-[0.3em] text-ink">往期</div>
      <nav aria-label={`${KIND_LABEL[kind]}历史`} className="scrollbar-thin -mr-3 flex-1 overflow-y-auto pb-6 pr-3">
        {groups.map((g) => (
          <ArchiveGroup key={`${kind}-${current}-${g.id}`} updates={updates} onMonth={onMonth} g={g} kind={kind} current={current} initiallyOpen={g.id === openId} />
        ))}
      </nav>
      {kind === "daily" && (
        <Link to="/daily/archive" className="flex h-12 shrink-0 items-center justify-between border-t border-line pl-1 pr-1.5 text-[12.5px] font-medium text-ink-2 transition-colors hover:text-accent">
          日报合订本 <IconChevronRight size={14} />
        </Link>
      )}
    </aside>
  );
}

/** The initial month is server-rendered. Every explicit daily expansion gets a fresh snapshot. */
function ArchiveGroup({ g, kind, current, initiallyOpen, updates, onMonth }: MonthProps & {
  g: ReturnType<typeof archiveGroups>[number]; kind: ReportKind; current: string | null; initiallyOpen: boolean;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const result = updates[g.id];
  const entries = result?.entries ?? g.entries;

  async function refresh() {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    onMonth(g.id, "loading");
    try {
      const items = await loadDailyMonth(g.id, controller.signal);
      if (!controller.signal.aborted) onMonth(g.id, items);
    } catch {
      if (!controller.signal.aborted) onMonth(g.id, "failed");
    }
  }

  function toggle(next: boolean) {
    if (next === open) return;
    setOpen(next);
    if (kind !== "daily") return;
    if (next) void refresh();
    else {
      request.current?.abort();
      if (result?.status === "loading") onMonth(g.id, "cancelled");
    }
  }

  const mark = (key: string) => archiveMark(kind, key);
  return (
    <details open={open} onToggle={(event) => toggle(event.currentTarget.open)} className="disclosure group/month border-b border-line">
      <summary className="flex h-11 items-center gap-1.5 pl-1 pr-1.5 text-[13px] text-ink transition-colors hover:text-accent">
        <IconChevronRight size={14} className="text-ink-4 transition-transform duration-200 group-open/month:rotate-90" />
        <span className="flex-1 font-semibold">{g.label}</span>
        <span className="num text-[11.5px] text-ink-4">{entries.length}</span>
      </summary>
      {open && result?.status === "loading" && <p role="status" className="p-2 text-[13px] text-ink-3">正在更新本月日报…</p>}
      {open && result?.status === "failed" && (
        <div className="px-2 pb-2 text-[13px]">
          <p role="status">本月日报更新失败。</p>
          <button type="button" className="min-h-11 font-medium text-accent" onClick={(event) => {
            event.currentTarget.closest("details")?.querySelector("summary")?.focus();
            void refresh();
          }}>重新加载</button>
        </div>
      )}
      {open && result?.status === "ready" && !entries.length && <p role="status" className="p-2 text-[13px] text-ink-3">本月暂无日报。</p>}
      {(kind !== "daily" || open) && entries.length > 0 && <ul className="space-y-0.5 pb-3">
        {entries.map((e) => {
          const on = e.key === current;
          return (
            <li key={e.key}>
              <Link
                to={reportPath(kind, e.key)}
                aria-current={on ? "page" : undefined}
                title={e.title ?? undefined}
                prefetch="intent"
                className={`group flex gap-3 rounded-tile py-2.5 pl-2.5 pr-2 transition-colors ${on ? "bg-accent-soft" : "hover:bg-bg-sunk"}`}
              >
                <span className="flex w-8 shrink-0 flex-col items-center">
                  <span className={`num text-[19px] font-black leading-none tracking-[-0.03em] ${on ? "text-accent" : "text-ink"}`}>{mark(e.key).big}</span>
                  {mark(e.key).small && <span className="mt-1 whitespace-nowrap text-[10px] leading-none text-ink-4">{mark(e.key).small}</span>}
                </span>
                <span className={`line-clamp-2 min-w-0 text-[12.5px] leading-[18px] transition-colors ${on ? "font-semibold text-ink" : "text-ink-2 group-hover:text-ink"}`}>{e.title ?? `${KIND_LABEL[kind]} ${e.key}`}</span>
              </Link>
            </li>
          );
        })}
      </ul>}
      {kind === "daily" && !open && <noscript><a href="/daily/archive">查看完整日报归档</a></noscript>}
    </details>
  );
}

/** Phone header: kind tabs, then the three latest issues and a way further back. */
export function ReportPhoneNav({ kind, index, current, today }: { kind: ReportKind; index: ReportNavigationEntry[]; current: string | null; today: string }) {
  const recent = index.slice(0, 3);
  const earlier = kind === "daily" ? "/daily/archive" : "#report-history";
  const chip = "inline-flex h-9 shrink-0 items-center rounded-full border px-4 text-[13px] transition-colors";
  return (
    <div className="pt-3 lg:hidden">
      <PillTabs fill layoutId="report-kind-phone" label="切换日报、周报、月报" active={kind} items={KINDS.map((k) => ({ key: k, label: KIND_LABEL[k], to: KIND_PATH[k] }))} />
      {recent.length > 0 && (
        <div className="scrollbar-none -mx-4 mt-3 flex gap-2 overflow-x-auto px-4 pb-1">
          {recent.map((e) => {
            const on = e.key === current;
            return (
              <Link key={e.key} to={reportPath(kind, e.key)} aria-current={on ? "page" : undefined} className={`${chip} ${on ? "border-ink bg-ink font-semibold text-bg" : "border-line-strong bg-surface text-ink-2 active:bg-bg-sunk"}`}>
                {chipLabel(kind, e.key, index, today)}
              </Link>
            );
          })}
          {index.length > 3 && (
            <Link to={earlier} className={`${chip} border-line-strong bg-surface text-ink-2 active:bg-bg-sunk`}>
              更早
            </Link>
          )}
        </div>
      )}
    </div>
  );
}
