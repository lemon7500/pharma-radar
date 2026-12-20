import { SITE } from "@aihot/industry/site";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { Presence } from "../components/ui/Presence";
import { pageMeta } from "../lib/seo";
import { bookmarkTitle, compareSaved, backupParts, STARRED_LIMIT, IMPORT_MAX_CHARS, retryLocalReading, useReadingIssues, exportBundle, restoreReading, discardStar, useStarred, useReadSet, type ImportReport } from "../lib/local-state";
import { publicationTime, publicationLabel } from "@aihot/contracts/publication-time";
import { fullDateTime, shortSourceName } from "../lib/format";
import { IconBookmark, IconDownload, IconClose } from "../components/icons";
import { loadBookmarkAvailability, type BookmarkAvailability } from "../lib/bookmark-availability";

/** Shared caches may keep this page for five minutes. */
export function headers() {
  return { "Cache-Control": "public, max-age=0, s-maxage=300, stale-while-revalidate=600" };
}

export function meta() {
  return pageMeta({ title: "阅读清单", description: `保存在这台设备上的 ${SITE.name} 阅读清单。`, path: "/starred", noindex: true });
}

function reportText(r: ImportReport): string {
  const parts = [`新增收藏 ${r.starredAdded} 条`, `已读记录 ${r.readAdded} 条`];
  if (r.titlesRestored) parts.push(`补全已有收藏标题 ${r.titlesRestored} 条`);
  if (r.starredSkipped || r.readSkipped) parts.push(`超出上限或格式不对而跳过 ${r.starredSkipped + r.readSkipped} 条`);
  if (r.themeApplied) parts.push("已沿用导入的主题");
  if (r.readFailed) parts.push("已读记录没能保存（浏览器存储已满或不可用）");
  return parts.join("，");
}


export default function StarredPage() {
  const starred = useStarred();
  const read = useReadSet();
  const issues = useReadingIssues();
  const partial = !!(issues.read || issues.starred);
  // Keep the view on this history entry, including when a detail fails to load.
  // Do not send preferences or item IDs in the URL.
  const { pathname, search, hash, state } = useLocation();
  const navigate = useNavigate();
  const sort = state?.readingList?.sort === "published" ? "published" : "saved";
  const unread = state?.readingList?.unread === true;
  function updateView(next: { sort?: string; unread?: boolean }) {
    void navigate({ pathname, search, hash }, {
      replace: true,
      preventScrollReset: true,
      state: { ...state, readingList: { sort, unread, ...next } },
    });
  }
  const [availability, setAvailability] = useState<Record<string, BookmarkAvailability>>(() => Object.create(null));
  const timeOf = (s:typeof starred[number]) => availability[s.id]?.publicationTime ?? s.publicationTime ?? publicationTime({publishedAt:s.publishedAt,research:s.publishedDate ? {bibliography:{publishedDate:s.publishedDate}} : null});
  const visible = starred.filter(s => issues.read || !unread || !read.has(s.id)).slice().sort((a,b) => {
    if(sort === "saved") return compareSaved(a, b);
    const at = timeOf(a).date, bt = timeOf(b).date;
    if(!at || !bt) return at ? -1 : bt ? 1 : compareSaved(a, b);
    return `${bt} ${timeOf(b).time || ""}`.localeCompare(`${at} ${timeOf(a).time || ""}`) || compareSaved(a, b);
  });
  const [mounted, setMounted] = useState(false);
  const [checking, setChecking] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [backup, setBackup] = useState<ReturnType<typeof backupParts> | null>(null);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  useEffect(() => setMounted(true), []);

  const starredIds = starred.map((s) => s.id).join(",");
  const unconfirmed = starred.filter(s => !Object.hasOwn(availability, s.id)).length;
  // A retry must never re-enable an entry already confirmed as withdrawn.
  const confirmed = useRef<Record<string, BookmarkAvailability>>(Object.create(null));
  useEffect(() => {
    const ids = starredIds ? starredIds.split(",") : [];
    const known: Record<string, BookmarkAvailability> = Object.create(null);
    for (const id of ids) {
      if (Object.hasOwn(confirmed.current, id)) known[id] = confirmed.current[id]!;
    }
    confirmed.current = known;
    setAvailability(known);
    const pending = ids.filter(id => !Object.hasOwn(known, id));
    setChecking(pending.length > 0);
    if (!pending.length) return;
    const controller = new AbortController();
    void loadBookmarkAvailability(pending, {
      signal: controller.signal,
      onBatch(batch) {
        if (controller.signal.aborted) return;
        // Keep a completed batch even if editing the list restarts the other requests.
        confirmed.current = Object.assign(Object.create(null), confirmed.current, batch);
        setAvailability(confirmed.current);
      },
    }).finally(() => {
      if (!controller.signal.aborted) setChecking(false);
    });
    return () => controller.abort();
  }, [starredIds, attempt]);

  useEffect(() => { setBackup(null); }, [starred, read]);

  const download = (text: string, suffix = "") => {
    try {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([text], { type: "application/json" }));
      a.download = `${SITE.mcpPrefix}-local-data${partial ? "-partial" : ""}-${new Date().toISOString().slice(0, 10)}${suffix}.json`;
      try { a.click(); } finally { URL.revokeObjectURL(a.href); }
    } catch {
      setNotice({ kind: "error", text: "下载未完成，请检查浏览器下载设置后重试。" });
    }
  };

  const doExport = () => {
    try {
      const files = backupParts(exportBundle(partial));
      if (!files.parts.length && !files.recovery) throw new Error("empty");
      setNotice(partial ? { kind: "ok", text: "备份仅包含可读取的记录。请保留原来的浏览器数据和完整备份。" } : null);
      if (files.parts.length === 1 && !files.recovery) download(files.parts[0]!);
      else setBackup(files);
    } catch {
      retryLocalReading();
      setNotice({ kind: "error", text: "导出未完成，请重新读取本机记录后重试。" });
    }
  };

  const doImport = async (file: File | undefined) => {
    if (!file) return;
    try {
      if (file.size > IMPORT_MAX_CHARS * 3 + 3) throw new Error("文件过大，请选择本站导出的备份文件。");
      const report = await restoreReading(await file.text());
      setNotice({ kind: report.readFailed ? "error" : "ok", text: reportText(report) });
    } catch (e) {
      retryLocalReading();
      setNotice({ kind: "error", text: e instanceof Error && !(e instanceof DOMException) ? e.message : "文件读取失败，请选择可读取的备份文件。" });
    }
  };

  const action = "inline-flex min-h-11 min-w-11 items-center text-[12.5px] text-ink-3 transition-colors hover:text-accent";
  return (
    <div className="reading-list-page pb-12">
      <header className="flex flex-col gap-2 pb-4 pt-5 sm:flex-row sm:items-start sm:justify-between lg:pt-1">
        <div>
          <span className="journal-kicker">YOUR READING LIST</span><h1 className="mt-3 text-[30px] font-semibold leading-[1.3] text-ink">阅读清单</h1>
          <p className="mt-1.5 text-[13px] text-ink-3">本机收藏的 {SITE.name} 内容，适合稍后阅读和回看。</p>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 sm:pt-1.5">
          <button type="button" onClick={() => fileRef.current?.click()} className={action}>
            导入文件
          </button>
          {mounted && (starred.length > 0 || read.size > 0) && (
            <button type="button" onClick={doExport} className={`${action} inline-flex items-center gap-1`}>
              <IconDownload size={13} /> {partial ? "仅导出可读取记录" : "导出"}
            </button>
          )}
          <input ref={fileRef} type="file" aria-label="导入阅读清单备份" accept="application/json,.json" hidden onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ""; void doImport(file); }} />
        </div>
      </header>
      <p className="rounded-tile border border-line bg-surface px-4 py-2.5 text-[12.5px] text-ink-3">收藏和已读记录保存在当前浏览器，换设备前请先导出。发表时间以资料页为准。标有「本机记录」的日期来自收藏或导入时的记录，可能已更新。</p>
      <p className="mt-2 text-[12.5px] leading-relaxed text-ink-3">本机最多保存 {STARRED_LIMIT} 条收藏。达到上限后会暂停新增。请先导出备份，再移除不需要的收藏。</p>
      {backup && (
        <section className="mt-3 rounded-tile border border-line bg-surface px-4 py-2 text-[13px]" aria-label="分卷备份">
          {backup.parts.length > 0 && <p>备份已分为 {backup.parts.length} 份。请逐份下载，恢复时按顺序导入全部文件。更改清单后需重新导出。</p>}
          <div className="flex flex-wrap gap-x-4">
            {backup.parts.map((part,i) => <button type="button" key={i} className={action} onClick={() => download(part, `-${i+1}-of-${backup.parts.length}`)}>下载第 {i+1} 份</button>)}
          </div>
          {backup.recovery && <><p role="alert">存在单条超大收藏，无法直接导入，已从常规备份中分离。请另存原始内容并保留本机数据。</p>
            <button type="button" className={action} onClick={() => download(backup.recovery!, "-manual")}>另存超大收藏供手动恢复</button></>}
        </section>
      )}
      {mounted && partial && (
        <div role="alert" className="mt-3 rounded-tile border border-line bg-surface px-4 py-2 text-[13px]">
          <p>{issues.starred && issues.read ? "收藏和已读记录" : issues.starred ? "收藏" : "已读记录"}未能完整读取。
            {issues.starred === "invalid" || issues.read === "invalid"
              ? "部分记录格式异常，已暂停改写受影响的记录。请保留原始数据并备份可读取的记录。"
              : "请检查浏览器是否允许本站使用本机存储。请勿清除浏览器数据。"}
          </p>
          <button type="button" className={action} onClick={() => { retryLocalReading(); setNotice(null); }}>重新读取</button>
        </div>
      )}
      {mounted && starred.length > 0 && <div className="reading-list-toolbar"><span>{visible.length} 条资料</span><label>排序<select value={sort} onChange={e => updateView({ sort: e.target.value })}><option value="saved">最近收藏</option><option value="published">最近发表</option></select></label><label><input type="checkbox" disabled={!!issues.read} checked={!issues.read && unread} onChange={e => updateView({ unread: e.target.checked })} /> 仅看未读</label></div>}
      {mounted && starred.length > 0 && (
        <div className="mt-2 text-[12.5px] text-ink-3">
          <p>使用资料编号核验公开状态和发表时间，收藏标题、摘要和已读记录留在本机。<Link to="/privacy" className="underline">查看隐私说明</Link></p>
          <div role="status">
            {checking ? "正在核验公开状态…" : unconfirmed > 0 ? (
              <div className="flex flex-wrap items-center gap-x-3">
                <p>有 {unconfirmed} 条资料暂未核实公开状态，已保留本机收藏。</p>
                <button type="button" className={action} onClick={() => setAttempt(n => n + 1)}>重新核验</button>
              </div>
            ) : null}
          </div>
        </div>
      )}
      <Presence show={!!notice} enter="anim-notice-in" exit="anim-fade-out" duration={160}>
        <div
          role="status"
          className={`mt-3 flex items-start justify-between gap-3 rounded-tile px-4 py-2.5 text-[13px] ${notice?.kind === "ok" ? "bg-accent-soft text-accent-ink dark:text-accent" : "bg-hot-soft text-hot"}`}
        >
          {notice?.text}
          <button type="button" aria-label="关闭" onClick={() => setNotice(null)} className="grid min-h-11 min-w-11 shrink-0 place-items-center opacity-70 hover:opacity-100">
            <IconClose size={14} />
          </button>
        </div>
      </Presence>
      {!mounted || (issues.starred && !starred.length) ? null : starred.length === 0 ? (
        <div className="mt-3 flex flex-col items-center rounded-card border border-dashed border-line-strong px-6 py-12 text-center">
          <IconBookmark size={20} className="text-ink-4" />
          <p className="mt-3 text-[13px] text-ink-3">还没有收藏内容。点开任意一条内容，在详情页点击收藏即可添加。</p>
          <Link to="/" className="mt-4 text-[12.5px] font-medium text-accent hover:text-accent-ink">
            浏览导读 →
          </Link>
        </div>
      ) : (
        <ul className="mt-3 lg:space-y-3">
          {visible.map((s) => {
            const status = availability[s.id]?.status;
            const published = timeOf(s);
            const unavailable = status === "unavailable";
            const title = bookmarkTitle(s);
            const savedLabel = s.savedAtUnknown ? "收藏时间待核对" : "收藏于 " + fullDateTime(s.savedAt);
            return (
              <li key={s.id} className={`relative border-b border-line-soft py-4 lg:card lg:px-[18px] lg:py-[15px] ${unavailable ? "opacity-70" : "lg:card-hover"}`}>
                <div className="flex items-center gap-2 text-[12.5px] text-ink-4">
                  <span className="min-w-0 truncate text-ink-3">{shortSourceName(s.sourceName)}</span>
                  <span className="num">· {publicationLabel(published)}{published.date && " · 发表"}
                    {published.date && !availability[s.id]?.publicationTime && "（本机记录）"}</span>
                  <span className="ml-auto hidden shrink-0 sm:inline">
                    <span className="num">{savedLabel}</span>
                  </span>
                  <button type="button" aria-label="取消收藏" title="取消收藏" disabled={!!issues.starred} onClick={async () => { if (!await discardStar(s.id)) setNotice({ kind:"error", text:"未能取消收藏。请检查浏览器存储或稍后重试。" }); }} className="relative z-10 -my-1 ml-auto grid size-11 disabled:opacity-50 shrink-0 place-items-center rounded-full text-ink-4 transition-colors hover:bg-bg-sunk hover:text-ink sm:ml-0">
                    <IconClose size={14} />
                  </button>
                </div>
                <h2 className="mt-1.5 text-[16px] font-[650] leading-[1.55] text-ink [overflow-wrap:anywhere]">
                  {unavailable ? (
                    title
                  ) : (
                    <Link to={`/items/${s.id}`} className="transition-colors after:absolute after:inset-0 after:content-[''] hover:text-accent">
                      {title}
                    </Link>
                  )}
                </h2>
                {s.summary && <p className="mt-1.5 line-clamp-2 text-[14px] leading-[1.75] text-ink-3">{s.summary}</p>}
                <p className="mt-2 text-[11px] text-ink-4">{read.has(s.id) ? "已读 · " : ""}{savedLabel}</p>
                {!checking && !status && <p className="mt-2 text-[12.5px] text-ink-3">公开状态待核验</p>}
                {unavailable && <p className="mt-2 text-[12.5px] text-hot">这条内容已不再公开，收藏会保留直到你手动移除。</p>}
                {status === "summary-only" && <p className="mt-2 text-[12.5px] text-amber-ink">应来源方要求，这条内容现在只提供摘要。</p>}
              </li>
            );
          })}
        </ul>
      )}
      {mounted && starred.length > 0 && !visible.length && <p className="library-empty">当前阅读清单没有未读资料。</p>}
    </div>
  );
}
