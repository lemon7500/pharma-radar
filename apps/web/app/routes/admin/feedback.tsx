import { allowsFeedbackForwarding } from "@aihot/contracts/feedback";
import { SITE } from "@aihot/industry/site";
import { useCallback, useEffect, useRef, useState } from "react";
import { Form, redirectDocument, useSearchParams } from "react-router";
import type { Route } from "./+types/feedback";
import { adminGet, feedbackTarget } from "../../lib/admin.server";
import { useAdminAction } from "../../features/admin/action";
import { toast } from "../../features/admin/toast";
import { bj } from "../../features/admin/format";
import { FEEDBACK_STATUS } from "../../features/admin/labels";
import { AdminPage, Badge, Button, Card, Empty, FilterChips, Input, Pager, ReasonDialog, Select, Textarea, Time } from "../../features/admin/ui";

interface Feedback {
  id: number;
  erased: boolean;
  content: string;
  email: string | null;
  page_url: string | null;
  /** local (viewable here until forwarded), feishu (in the internal chat), gone (could not be forwarded), or null. */
  screenshot: "local" | "feishu" | "gone" | null;
  source_hash: string;
  status: string;
  note: string | null;
  forwarded_at: string | null;
  forward_error: string | null;
  created_at: string;
  updated_at: string;
  banned: boolean;
  from_source: number;
}

interface Data {
  deferred?: true;
  page: number;
  rows: Feedback[];
  counts: Record<string, number>;
  bans: Array<{ source_hash: string; reason: string | null; created_by: string | null; created_at: string }>;
}

export async function loader({ request }: Route.LoaderArgs) {
  // Authenticate direct and data requests without serializing private rows into
  // the document or the router's long-lived loader data.
  await adminGet(request, "/api/admin/me");
  // Old tabs treat deferred rows as a real empty list. Only those clients
  // still ask the server for this route's data during navigation.
  const url = new URL(request.url);
  if (url.pathname.endsWith(".data")) {
    const target = new URL(feedbackTarget(url), url.origin);
    target.searchParams.set("updated", "1");
    throw redirectDocument("/admin/feedback?" + target.searchParams);
  }
  return feedbackShell();
}

function feedbackShell(): Data {
  return { rows: [], counts: {}, bans: [], page: 1, deferred: true };
}

// The parent loader still checks the session. Every navigation gets a fresh
// shell so that the mounted page reads the current filter via the protected API.
export function clientLoader() {
  return feedbackShell();
}

export const meta: Route.MetaFunction = () => [{ title: `反馈 · ${SITE.name} 后台` }, { name: "referrer", content: "strict-origin" }];

const TONE: Record<string, "accent" | "warn" | "ok" | "muted"> = { new: "accent", triaged: "warn", replied: "ok", resolved: "ok", spam: "muted" };

const ERASE_CHANNEL = "admin-feedback-changed";

function validFeedbackList(data: Data) {
  const optional = (text: unknown) => text === null || typeof text === "string";
  const date = (at: string) => typeof at === "string" && Number.isFinite(Date.parse(at));
  const ids = new Set<string>();
  return !!data && Number.isSafeInteger(data.page) && data.page > 0 &&
    !!data.counts && typeof data.counts === "object" && !Array.isArray(data.counts) &&
    Object.values(data.counts).every(n => Number.isSafeInteger(n) && n >= 0) &&
    Array.isArray(data.bans) && data.bans.every(b => b && typeof b.source_hash === "string" &&
      optional(b.reason) && optional(b.created_by) && date(b.created_at)) &&
    Array.isArray(data.rows) && data.rows.every(f => {
      // PostgreSQL bigint identifiers may arrive as decimal strings.
      if (!f || !["string", "number"].includes(typeof f.id) || !/^[1-9]\d*$/.test(String(f.id)) ||
          ids.has(String(f.id))) return false;
      ids.add(String(f.id));
      return typeof f.content === "string" && typeof f.erased === "boolean" &&
        typeof f.status === "string" && Object.hasOwn(FEEDBACK_STATUS, f.status) &&
        typeof f.banned === "boolean" && typeof f.source_hash === "string" &&
        [f.email, f.page_url, f.note, f.forward_error].every(optional) &&
        Number.isSafeInteger(f.from_source) && date(f.created_at) && date(f.updated_at);
    });
}

type ReadMode = "conflict" | "retry" | "refresh" | "invalidate";

// Notes live above the list. Only an explicit edit comparison can keep the
// previous locked rows on failure. Background checks must hide stale data.
export function feedbackReadPolicy(mode: ReadMode, pendingPrivacyCheck = false) {
  return {
    keepWhileChecking: mode !== "invalidate",
    keepOnFailure: !pendingPrivacyCheck && (mode === "conflict" || mode === "retry"),
  };
}
function useFeedbackList(source: Data) {
  const [state, setState] = useState<{
    source: Data;
    result?: Data;
    failed?: boolean;
  }>();
  const live = useRef<Data | null>(source);
  const current = useRef<AbortController | null>(null);
  const privacyCheck = useRef(false);
  const check = useCallback(async (mode: ReadMode = "conflict") => {
    if (live.current !== source) return;
    current.current?.abort();
    const request = new AbortController();
    current.current = request;
    // A late write conflict can supersede a foreground check. Carry its
    // failure policy through the replacement read until the last one settles.
    const policy = feedbackReadPolicy(mode, privacyCheck.current);
    privacyCheck.current = !policy.keepOnFailure;
    setState(prev => ({ source, result: policy.keepWhileChecking && prev?.source === source ? prev.result : undefined }));
    const timer = setTimeout(() => request.abort(), 15_000);
    try {
      const response = await fetch("/api/admin/feedback" + window.location.search, {
        credentials: "same-origin", cache: "no-store", redirect: "error",
        signal: request.signal,
      });
      if (request.signal.aborted) throw new Error("cancelled");
      if (response.status === 401 || response.status === 403) {
        setState({ source, failed: true });
        const params = new URLSearchParams(window.location.search);
        const status = params.get("status");
        const page = params.get("page");
        const target = new URLSearchParams();
        if (status && Object.hasOwn(FEEDBACK_STATUS, status)) target.set("status", status);
        if (!params.has("q") && page && /^[1-9]\d{0,5}$/.test(page)) target.set("page", page);
        const returnTo = "/admin/feedback" + (target.size ? "?" + target : "");
        window.location.replace("/admin/login?" + new URLSearchParams({ return: returnTo }));
        return;
      }
      if (!response.ok) throw new Error("feedback_read_failed");
      const result: Data = await response.json();
      if (!validFeedbackList(result)) throw new Error("invalid_feedback_list");
      if (request.signal.aborted) throw new Error("cancelled");
      if (request === current.current) {
        setState({ source, result, failed: false });
        if (mode === "conflict") toast("已读取最新反馈。上次修改未提交，请核对后再操作。");
      }
    } catch {
      if (request === current.current) {
        setState(prev => ({ source, result: policy.keepOnFailure && prev?.source === source ? prev.result : undefined, failed: true }));
      }
    } finally {
      if (request === current.current) privacyCheck.current = false;
      clearTimeout(timer);
    }
  }, [source]);
  useEffect(() => {
    live.current = source;
    if (source.deferred) void check("invalidate");
    return () => {
      live.current = null;
      current.current?.abort();
      current.current = null;
      privacyCheck.current = false;
    };
  }, [source, check]);
  const refresh = useCallback(() => { void check("refresh"); }, [check]);
  const clearList = useCallback(() => { void check("invalidate"); }, [check]);
  const match = state?.source === source ? state : undefined;
  return {
    data: match?.result ?? source, check, refresh, clearList,
    checking: match ? match.failed === undefined : !!source.deferred, failed: !!match?.failed,
  };
}

function useFeedbackRefresh(refresh: () => void, clearList: () => void) {
  // An erase may finish after the initiating card has left this filter.
  const clearCurrent = useRef<(() => void) | undefined>(undefined);
  const sender = useRef<BroadcastChannel | undefined>(undefined);
  useEffect(() => {
    clearCurrent.current = clearList;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let channel: BroadcastChannel | undefined;
    function recheck() {
      clearTimeout(timer);
      if (document.visibilityState !== "visible") return;
      // An offline hint must hide private rows immediately. Still attempt
      // the read. An ordinary online check keeps open dialogs locked in place.
      if (!navigator.onLine) clearList();
      else refresh();
    }
    function foreground() {
      clearTimeout(timer);
      if (document.visibilityState !== "visible") return;
      if (!channel || !navigator.onLine) recheck();
      else timer = setTimeout(recheck, 80);
    }
    function invalidate() {
      clearTimeout(timer);
      clearList();
    }
    function restore(event: PageTransitionEvent) {
      if (event.persisted) invalidate();
    }
    try {
      channel = new BroadcastChannel(ERASE_CHANNEL);
      sender.current = channel;
      channel.onmessage = event => {
        if (event.data === "refresh") invalidate();
      };
    } catch { /* Refresh on foreground if the browser lacks cross-tab transport. */ }
    window.addEventListener("focus", foreground);
    window.addEventListener("online", recheck);
    window.addEventListener("pageshow", restore);
    document.addEventListener("visibilitychange", foreground);
    return () => {
      clearTimeout(timer);
      clearCurrent.current = undefined;
      sender.current = undefined;
      channel?.close();
      window.removeEventListener("focus", foreground);
      window.removeEventListener("online", recheck);
      window.removeEventListener("pageshow", restore);
      document.removeEventListener("visibilitychange", foreground);
    };
  }, [refresh, clearList]);
  return useCallback(() => {
    clearCurrent.current?.();
    // The sender is the same channel used for reception. Other tabs need a
    // refresh, but no identifiers, drafts or reader data should leave this tab.
    try {
      if (sender.current) sender.current.postMessage("refresh");
      else {
        // The route unmounted while the server was completing the request.
        const channel = new BroadcastChannel(ERASE_CHANNEL);
        try { channel.postMessage("refresh"); } finally { channel.close(); }
      }
    } catch { /* Refresh on focus. */ }
  }, []);
}

interface NoteDraft {
  original: string;
  value: string;
  erased: boolean;
}

// A delayed erase response may arrive after the operator has opened the
// erased record and started a new note. Only discard pre-erasure drafts.
export function afterFeedbackErase(prev: Map<number, NoteDraft>, id: number) {
  if (prev.get(id)?.erased !== false) return prev;
  const next = new Map(prev);
  next.delete(id);
  return next;
}

function FeedbackCard({ f, draft, changeDraft, onConflict, locked, onErase }: {
  onErase: (id: number) => void;
  onConflict: () => void;
  locked: boolean;
  f: Feedback;
  draft: NoteDraft | undefined;
  changeDraft: (id: number, draft: NoteDraft | null) => void;
}) {
  const { run, pending, busy } = useAdminAction();
  const setDraft = (next: Omit<NoteDraft, "erased"> | null) => changeDraft(f.id, next && { ...next, erased: f.erased });
  const original = f.note ?? "";
  const note = draft?.value ?? original;
  const conflict = !!draft && draft.original !== original && note !== original;
  const erasing = useRef(false);
  const [dialog, setDialog] = useState<null | "ban" | "erase">(null);
  const base = `/api/admin/feedback/${f.id}`;
  const version = new Date(f.updated_at).toISOString();
  const closeDialog = useCallback(() => setDialog(null), []);
  return (
    <article className="wrap-anywhere rounded-panel bg-surface p-4 ring-1 ring-line">
      <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-ink-3">
        <span className="num font-medium text-ink-2">#{f.id}</span>
        <Badge tone={TONE[f.status] ?? "muted"}>{FEEDBACK_STATUS[f.status] ?? f.status}</Badge>
        <Time at={f.created_at} />
        {!f.erased && f.email && <a className="text-accent" href={`mailto:${f.email}`}>{f.email}</a>}
        {!f.erased && f.page_url && <a className="min-w-0 max-w-[320px] truncate hover:text-accent" href={f.page_url} target="_blank" rel="noreferrer">{f.page_url}</a>}
        {f.from_source > 1 && <Badge tone="info" title="同一来源（IP 与浏览器家族的不可逆标识）">同来源 {f.from_source} 条</Badge>}
        {f.banned && <Badge tone="bad">来源已封禁</Badge>}
        {f.erased && <Badge tone="muted">资料已删除</Badge>}
        {allowsFeedbackForwarding() && !f.erased && !f.forwarded_at && f.forward_error != null && f.status === "new" && (
          <Badge tone="warn" title="还没有转发到内部飞书群">未转发</Badge>
        )}
      </div>
      <p className="mt-2.5 whitespace-pre-wrap text-[14px] leading-relaxed text-ink">{f.erased ? "（已按要求删除）" : f.content}</p>
      {!f.erased && f.screenshot === "local" && (
        <a href={`${base}/screenshot`} target="_blank" rel="noreferrer" className="mt-2 inline-block max-w-full">
          <img src={`${base}/screenshot`} alt="反馈截图" loading="lazy" className="max-h-48 rounded-control ring-1 ring-line" />
        </a>
      )}
      {!f.erased && f.screenshot === "feishu" && <p className="mt-2 text-[12.5px] text-ink-4">{f.forwarded_at && Number.isFinite(Date.parse(f.forwarded_at)) ? "截图已随反馈转到内部飞书群。" : "截图已上传至飞书，尚未确认消息送达。"}</p>}
      {!f.erased && f.screenshot === "gone" && <p className="mt-2 text-[12.5px] text-ink-4">这张历史截图目前无法在后台查看。</p>}
      <div className="mt-3 grid grid-cols-1 gap-2 md:grid-cols-[144px_minmax(0,1fr)_auto] md:items-start">
        <Select
          aria-label={`处理状态 #${f.id}`}
          value={f.status}
          disabled={busy || locked}
          onChange={(e) => run("PATCH", base, { status: e.target.value, version }, { label: "status", success: "状态已更新", onConflict })}
        >
          {Object.entries(FEEDBACK_STATUS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </Select>
        <Textarea rows={1} aria-label={`处理备注 #${f.id}（仅内部可见）`} className="min-h-11! min-w-0" placeholder="处理备注（仅内部可见）" value={note} onChange={(e) => setDraft(e.target.value === original ? null : { value: e.target.value, original: draft?.original ?? original })} />
        <div className="flex flex-wrap gap-1.5">
          <Button size="md" disabled={busy || locked || conflict || note === original} busy={pending === "note"} onClick={() => run("PATCH", base, { note: note || null, version }, { label: "note", success: "备注已保存", onConflict })}>
            保存备注
          </Button>
          <Button tone="ghost" onClick={() => setDialog(f.banned ? null : "ban")} disabled={f.banned || locked} title="拒绝这个来源的后续反馈">封禁来源</Button>
          {!f.erased && <Button tone="ghost" disabled={busy || locked} onClick={() => setDialog("erase")} title="按隐私说明删除提交者的资料">删除资料</Button>}
        </div>
      </div>
      {conflict && !locked && (
        <div role="alert" className="mt-2 text-[13px] text-ink-2">
          <p>服务器上的备注已更新。你的草稿仍保留，请对照后再编辑。</p>
          <p className="whitespace-pre-wrap break-words">当前备注　{original || "（空）"}</p>
          <Button tone="ghost" onClick={() => setDraft(null)}>放弃草稿并使用当前备注</Button>
          <Button tone="ghost" onClick={() => setDraft({ value: note, original })}>保留草稿继续编辑</Button>
        </div>
      )}
      <ReasonDialog
        open={dialog === "ban"}
        title="封禁这个反馈来源"
        description="同一来源之后提交反馈会被拒绝。来源标识不可还原成 IP。"
        danger
        confirmLabel="封禁"
        busy={pending === "ban"}
        confirmDisabled={locked || busy || f.banned}
        onClose={closeDialog}
        onSubmit={async (reason) => (await run("POST", "/api/admin/feedback-bans", { sourceHash: f.source_hash, reason }, { label: "ban", success: "已封禁" })) !== null}
      />
      <ReasonDialog
        open={!f.erased && dialog === "erase"}
        busy={pending === "erase"}
        title="删除提交者资料"
        description="删除正文、邮箱、页面地址和截图，只保留处理记录。不可恢复。"
        danger
        confirmLabel="删除"
        confirmDisabled={locked || busy || f.erased}
        onClose={closeDialog}
        onSubmit={async (reason) => {
          if (erasing.current || f.erased) return false;
          erasing.current = true;
          try {
            const result = await run("POST", `${base}/erase`, { reason }, { label: "erase", success: "资料已删除", revalidate: false });
            if (result === null) return false;
            onErase(f.id);
            return true;
          } finally {
            erasing.current = false;
          }
        }}
      />
    </article>
  );
}

export default function FeedbackAdmin({ loaderData }: Route.ComponentProps) {
  const { data, check, checking, failed, refresh, clearList } = useFeedbackList(loaderData);
  const locked = checking || failed;
  const notifyErase = useFeedbackRefresh(refresh, clearList);
  const { rows, counts, bans, page } = data;
  // Keep notes in this route only. A background refresh may move a row out of
  // the filter or page. Never reattach its pre-erasure draft to an erased record.
  const [drafts, setDrafts] = useState(() => new Map<number, NoteDraft>());
  const onErase = useCallback((id: number) => {
    setDrafts(prev => afterFeedbackErase(prev, id));
    notifyErase();
  }, [notifyErase]);
  const changeDraft = useCallback((id: number, draft: NoteDraft | null) => {
    setDrafts(prev => {
      const next = new Map(prev);
      if (draft) next.set(id, draft);
      else next.delete(id);
      return next;
    });
  }, []);
  useEffect(() => {
    setDrafts(prev => {
      let next = prev;
      for (const f of rows) {
        const draft = prev.get(f.id);
        if (draft && (draft.erased !== f.erased || draft.value === (f.note ?? ""))) {
          if (next === prev) next = new Map(prev);
          next.delete(f.id);
        }
      }
      return next;
    });
  }, [rows]);
  const offPage = [...drafts.keys()].filter(id => !rows.some(f => f.id === id));
  const [sp] = useSearchParams();
  const { run } = useAdminAction();
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  return (
    <AdminPage title="反馈" subtitle={allowsFeedbackForwarding() ? "记录处理进度和回复结果，确认线上问题已修复后再标记解决。" : "新反馈仅在本站后台处理。请记录回复结果，确认线上问题已修复后再标记解决。"}>
      <div className="mb-4 flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between [&_a]:min-h-11">
        {!data.deferred && <FilterChips
          param="status"
          options={[{ value: "", label: "全部", count: total }, ...Object.entries(FEEDBACK_STATUS).map(([k, v]) => ({ value: k, label: v, count: counts[k] ?? 0 }))]}
        />}
        <Form method="get" role="search" className="flex w-full max-w-xs items-center gap-2">
          {sp.get("status") && <input type="hidden" name="status" value={sp.get("status")!} />}
          {/* Only reset the field when navigating to different filters. Revalidation keeps unsent text. */}
          <Input key={sp.toString()} name="q" className="min-w-0" defaultValue={sp.get("q") ?? ""} placeholder="搜索内容、邮箱、页面" aria-label="搜索反馈" />
          <Button type="submit">搜索</Button>
        </Form>
      </div>
      {sp.get("updated") === "1" && (
        <p role="status" className="mb-4 text-sm text-ink">
          反馈页已更新。请重新输入搜索词，并核对更新前尚未保存的备注。
        </p>
      )}
      <noscript>请启用 JavaScript 后重新打开反馈页，以读取受保护的反馈。</noscript>
      {locked && (
        <div role="alert" className="mb-4 text-sm text-ink">
          {failed ? <>{data.deferred ? "暂时无法加载反馈。" : "暂时无法核对最新反馈。"}请保留本页，稍后再试。 <Button onClick={() => check("retry")}>重新核对</Button></>
            : data.deferred ? "正在加载反馈…" : "正在核对最新反馈，暂时无法提交修改。"}
        </div>
      )}
      {!data.deferred && offPage.length > 0 && (
        <div role="status" className="mb-4 text-[13px] text-ink-2">
          以下反馈已移出当前列表。未保存的备注仅保留到离开反馈页或刷新浏览器，请切回相应列表查看。
          {offPage.map(id => <Button key={id} tone="ghost" onClick={() => changeDraft(id, null)}>放弃 #{id} 草稿</Button>)}
        </div>
      )}
      <div className="space-y-3">
        {data.deferred ? null : rows.length ? rows.map((f) => {
          const draft = drafts.get(f.id);
          return <FeedbackCard key={`${f.id}-${f.erased}`} f={f} locked={locked} onConflict={check} onErase={onErase} draft={draft?.erased === f.erased ? draft : undefined} changeDraft={changeDraft} />;
        }) : <Card><Empty>没有符合条件的反馈</Empty></Card>}
      </div>
      {!data.deferred && <div className="[&_a]:min-h-11"><Pager page={page} hasMore={rows.length === 50} /></div>}
      {bans.length > 0 && (
        <Card className="mt-8" title="已封禁的来源">
          <ul className="wrap-anywhere space-y-2 text-[13px]">
            {bans.map((b) => (
              <li key={b.source_hash} className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  <span className="font-mono text-[12px] text-ink-3">{b.source_hash}</span> · {b.reason} · {b.created_by} · {bj(b.created_at, true)}
                </span>
                <Button size="sm" tone="ghost" disabled={locked} onClick={() => run("DELETE", `/api/admin/feedback-bans/${encodeURIComponent(b.source_hash)}`, undefined, { label: `unban-${b.source_hash}`, success: "已解除封禁" })}>
                  解除
                </Button>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </AdminPage>
  );
}
