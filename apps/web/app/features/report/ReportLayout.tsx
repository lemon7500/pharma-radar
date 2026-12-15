import { useState, type ReactNode } from "react";
import type { ReportNavigationEntry, ReportKind } from "@aihot/contracts/site";
import { updateMonth, updatedIndex, type MonthUpdates, type MonthChange } from "./archive-month";
import { ReportArchive, ReportPhoneNav } from "./ReportNav";

/**
 * Report pages sit beside their own archive column (desktop), flush against the site sidebar; phones
 * get the kind tabs and recent issues above the page instead. The paper is centred beside the archive,
 * on white in the light theme, up to 1160px.
 */
export function ReportLayout({ kind, index, current, today, children }: { kind: ReportKind; index: ReportNavigationEntry[]; current: string | null; today: string; children: (entries: ReportNavigationEntry[]) => ReactNode }) {
  // A new loader snapshot always takes precedence over requests from the previous page.
  const [state, setState] = useState({ index, months: {} as MonthUpdates, version: 0 });
  if (state.index !== index) setState({ index, months: {}, version: state.version + 1 });
  function onMonth(id: string, change: MonthChange) {
    setState((previous) => previous.index !== index ? previous : {
      ...previous, months: updateMonth(index, previous.months, id, change),
    });
  }
  const entries = updatedIndex(index, state.months);
  return (
    <div className="report-shell lg:-mx-7 lg:-mb-[72px] lg:-mt-6 lg:flex lg:min-h-dvh">
      <ReportArchive key={state.version} updates={state.months} onMonth={onMonth} kind={kind} index={index} current={current} />
      <div className="min-w-0 flex-1 pb-6 lg:flex lg:flex-col lg:items-center lg:px-10 lg:pb-16 lg:pt-9">
        <ReportPhoneNav kind={kind} index={entries} current={current} today={today} />
        <div className="w-full lg:max-w-[1160px]">{children(entries)}</div>
      </div>
    </div>
  );
}
