import { Fragment, useEffect, useId, useRef, useState } from "react";
import { Form, Link, useLocation } from "react-router";
import { hrefWith, useReaderNavigation } from "../feed/Filters";
import type { FeedItemSummary } from "@aihot/contracts/site";
import { beijingWeekday, isValidDate } from "@aihot/contracts/time";
import { publicationTime } from "@aihot/contracts/publication-time";
import { useReadSet } from "../../lib/local-state";
import { ResearchRecord } from "./ResearchRecord";

export function publicationGroups(items: FeedItemSummary[]) {
  const groups = new Map<string, FeedItemSummary[]>();
  for (const item of items) {
    const key = (item.publicationTime ?? publicationTime(item)).date || "unknown";
    groups.set(key, [...(groups.get(key) || []), item]);
  }
  return [...groups].map(([date, records]) => ({ date, records }));
}

// A new committed filter or page can contain the same dates as the previous
// results. Keep disclosure state only within the current result set.
export function timelineScope({ pathname, search }: Pick<Location, "pathname" | "search">) {
  return pathname + search;
}

type Disclosure = { scope: string; closed: ReadonlySet<string> };

export function updateDay(state: Disclosure, date: string, action: "toggle" | "reveal"): Disclosure {
  if (action === "reveal" && !state.closed.has(date)) return state;
  const closed = new Set(state.closed);
  if (closed.has(date)) closed.delete(date);
  else closed.add(date);
  return { ...state, closed };
}

export function usePublicationDays() {
  const scope = timelineScope(useLocation());
  const [state, setState] = useState<Disclosure>(() => ({ scope, closed: new Set() }));
  if (state.scope !== scope) setState({ scope, closed: new Set() });
  useEffect(() => {
    // Browser history can also revisit a day without an anchor click.
    function followHash() {
      const hash = window.location.hash;
      if (hash.startsWith("#day-")) setState(prev => updateDay(prev, hash.slice(5), "reveal"));
    }
    window.addEventListener("hashchange", followHash);
    return () => window.removeEventListener("hashchange", followHash);
  }, []);
  return {
    closed: state.closed,
    toggle: (date: string) => setState(prev => updateDay(prev, date, "toggle")),
    reveal: (date: string) => setState(prev => updateDay(prev, date, "reveal")),
  };
}

type PublicationDays = ReturnType<typeof usePublicationDays>;

export function ResearchTimeline({ items, days, editorial = false }: {
  items: FeedItemSummary[]; days: PublicationDays; editorial?: boolean;
}) {
  const read = useReadSet();
  return <div className="publication-timeline">{publicationGroups(items).map(({date, records}) => {
    const open = !days.closed.has(date);
    const label = date === "unknown" ? "发表时间待确认" : date.replace(/^(\d{4})-(\d{2})-(\d{2})$/, "$1年$2月$3日");
    const action = open ? "收起" : "展开";
    return <section className="publication-day" id={`day-${date}`} key={date} tabIndex={-1}>
      <header className="publication-day-heading">
        <h2>{label}</h2>
        <span>{date !== "unknown" && `${beijingWeekday(date).replace("星期", "周")} · `}{records.length} 条 · 本页</span>
        <button type="button" aria-expanded={open} aria-controls={`entries-${date}`}
          aria-label={`${action}${label}的资料`} onClick={() => days.toggle(date)}>
          {action} <span aria-hidden="true">{open ? "⌃" : "⌄"}</span>
        </button>
      </header>
      <div id={`entries-${date}`} hidden={!open}>{records.map(item => {
        const time = item.publicationTime ?? publicationTime(item);
        return <div className="publication-slot" key={item.id} data-card-key={item.id}><div className="publication-clock"><time dateTime={time.date || undefined}>{time.date ? time.date.slice(5).replace("-", "/") : "待确认"}</time>{time.time && <small>{time.time}</small>}<small>{time.date ? "发表" : "发表时间"}</small></div><ResearchRecord item={item} variant={editorial ? "editorial" : "library"} read={read.has(item.id)} timeline /></div>;
      })}</div>
    </section>;
  })}</div>;
}

function dateIssue(from: string, to: string) {
  if (from && !isValidDate(from)) return { field: "from", message: "请填写有效的起始发表日期，或留空。" };
  if (to && !isValidDate(to)) return { field: "to", message: "请填写有效的截止发表日期，或留空。" };
  if (from && to && from > to) return { field: "to", message: "截止发表日期不能早于起始发表日期。请修改其中一个日期。" };
  return null;
}

export function PublicationRange({ base = "/all" }: { base?: string }) {
  const { params } = useReaderNavigation(base);
  const from = params.get("from"), to = params.get("to");
  // Reset both native fields together, including when just one bound is cleared.
  // Keep edits made while the same requested range is still loading.
  const range = JSON.stringify([base, from, to]);
  const [validation, setValidation] = useState(() => ({ range, issue: dateIssue(from || "", to || "") }));
  if (validation.range !== range) setValidation({ range, issue: dateIssue(from || "", to || "") });
  const { issue } = validation;
  const errorId = useId();
  const start = useRef<HTMLInputElement>(null), end = useRef<HTMLInputElement>(null);
  function validate() {
    const issue = dateIssue(start.current?.value || "", end.current?.value || "");
    setValidation({ range, issue });
    return issue;
  }
  return <Form method="get" action={base} className="publication-range"
    onInput={() => { if (issue) validate(); }}
    onSubmit={event => {
      const error = validate();
      if (error) {
        event.preventDefault();
        (error.field === "from" ? start : end).current?.focus();
      }
    }}>
    {[...params].filter(([k]) => !["from", "to", "page", "cursor", "search"].includes(k)).map(([k,v],i) => <input type="hidden" name={k} value={v} key={`${k}-${i}`} />)}
    <Fragment key={range}>
      <label>起始发表日期<input ref={start} type="date" name="from" defaultValue={from || ""}
        aria-invalid={issue?.field === "from" || undefined} aria-describedby={issue?.field === "from" ? errorId : undefined} /></label>
      <label>截止发表日期<input ref={end} type="date" name="to" defaultValue={to || ""}
        aria-invalid={issue?.field === "to" || undefined} aria-describedby={issue?.field === "to" ? errorId : undefined} /></label>
    </Fragment>
    {issue && <span id={errorId} role="alert" className="basis-full text-[13px] text-ink">{issue.message}</span>}
    <button type="submit">按日期检索</button>
    {(from !== null || to !== null) && <Link to={hrefWith(base, params, { from: null, to: null, search: null })}>清除日期</Link>}
  </Form>;
}

export function PublicationNavigator({ items, onReveal, base = "/" }: { items: FeedItemSummary[]; onReveal: (date: string) => void; base?: string }) {
  const panel = useRef<HTMLDetailsElement>(null);
  const { params } = useReaderNavigation(base);
  const invalid = !!dateIssue(params.get("from") || "", params.get("to") || "");
  useEffect(() => { const media = window.matchMedia("(min-width: 761px)"); const change = () => { if (panel.current) panel.current.open = media.matches || invalid; }; change(); media.addEventListener("change",change); return () => media.removeEventListener("change",change); },[invalid]);
  const groups = publicationGroups(items);
  return <details className="publication-navigator" ref={panel}>
    <summary>按发表日期浏览</summary>
    <nav aria-label="本页发表日期">{groups.map(({date, records}) =>
      <a href={`#day-${date}`} key={date} onClick={event => {
        // The same fragment can be clicked again without a hashchange.
        if (!event.defaultPrevented && event.button === 0 && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
          onReveal(date);
        }
      }}>
        <span>{date === "unknown" ? "发表时间待确认" : date.replaceAll("-", "/")}</span>
        <span>{records.length} 条</span>
      </a>
    )}</nav>
    <PublicationRange base={base} />
    <p>日期导航对应本页资料；更早的研究可通过分页或日期范围查找。准确时刻统一为 UTC+08:00。</p>
  </details>;
}
