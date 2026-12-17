import { SITE } from "@aihot/industry/site";
import { useCallback, useEffect, useRef, useState } from "react";
import { Form, useRevalidator, useSearchParams } from "react-router";
import type { Route } from "./+types/feedback";
import { adminGet } from "../../lib/admin.server";
import { useAdminAction } from "../../features/admin/action";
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
  page: number;
  rows: Feedback[];
  counts: Record<string, number>;
  bans: Array<{ source_hash: string; reason: string | null; created_by: string | null; created_at: string }>;
}

export async function loader({ request }: Route.LoaderArgs) {
  return adminGet<Data>(request, `/api/admin/feedback${new URL(request.url).search}`);
}

export const meta: Route.MetaFunction = () => [{ title: `反馈 · ${SITE.name} 后台` }];

const TONE: Record<string, "accent" | "warn" | "ok" | "muted"> = { new: "accent", triaged: "warn", replied: "ok", resolved: "ok", spam: "muted" };

const ERASE_CHANNEL = "admin-feedback-changed";

function notifyErasure() {
  // No identifiers, drafts or reader data are shared with other tabs.
  try {
    const channel = new BroadcastChannel(ERASE_CHANNEL);
    channel.postMessage("refresh");
    channel.close();
  } catch { /* Foreground revalidation also works without BroadcastChannel. */ }
}

function useFeedbackRefresh() {
  const { revalidate } = useRevalidator();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let channel: BroadcastChannel | undefined;
    function refresh() {
      if (document.visibilityState !== "visible") return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (document.visibilityState === "visible" && navigator.onLine) void revalidate();
      }, 80);
    }
    function restore(event: PageTransitionEvent) {
      if (event.persisted) refresh();
    }
    try {
      channel = new BroadcastChannel(ERASE_CHANNEL);
      channel.onmessage = event => { if (event.data === "refresh") refresh(); };
    } catch { /* No cross-tab transport on this browser. */ }
    window.addEventListener("focus", refresh);
    window.addEventListener("online", refresh);
    window.addEventListener("pageshow", restore);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearTimeout(timer);
      channel?.close();
      window.removeEventListener("focus", refresh);
      window.removeEventListener("online", refresh);
      window.removeEventListener("pageshow", restore);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [revalidate]);
}

interface NoteDraft {
  original: string;
  value: string;
  erased: boolean;
}

function FeedbackCard({ f, draft, changeDraft }: {
  f: Feedback;
  draft: NoteDraft | undefined;
  changeDraft: (id: number, draft: NoteDraft | null) => void;
}) {
  const { run, pending } = useAdminAction();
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
        {f.email && <a className="text-accent" href={`mailto:${f.email}`}>{f.email}</a>}
        {f.page_url && <a className="min-w-0 max-w-[320px] truncate hover:text-accent" href={f.page_url} target="_blank" rel="noreferrer">{f.page_url}</a>}
        {f.from_source > 1 && <Badge tone="info" title="同一来源（IP 与浏览器家族的不可逆标识）">同来源 {f.from_source} 条</Badge>}
        {f.banned && <Badge tone="bad">来源已封禁</Badge>}
        {f.erased && <Badge tone="muted">资料已删除</Badge>}
        {!f.erased && !f.forwarded_at && f.status === "new" && (
          <Badge tone="warn" title={f.forward_error && f.forward_error !== "pending" ? `还没有转发到内部飞书群：${f.forward_error}` : "还没有转发到内部飞书群"}>未转发</Badge>
        )}
      </div>
      <p className="mt-2.5 whitespace-pre-wrap text-[14px] leading-relaxed text-ink">{f.content}</p>
      {f.screenshot === "local" && (
        <a href={`${base}/screenshot`} target="_blank" rel="noreferrer" className="mt-2 inline-block max-w-full">
          <img src={`${base}/screenshot`} alt="反馈截图" loading="lazy" className="max-h-48 rounded-control ring-1 ring-line" />
        </a>
      )}
      {f.screenshot === "feishu" && <p className="mt-2 text-[12.5px] text-ink-4">截图已随反馈转到内部飞书群。</p>}
      {f.screenshot === "gone" && <p className="mt-2 text-[12.5px] text-ink-4">截图未能转到飞书，已删除。</p>}
      <div className="mt-3 grid grid-cols-1 gap-2 md:grid-cols-[144px_minmax(0,1fr)_auto] md:items-start">
        <Select
          aria-label={`处理状态 #${f.id}`}
          value={f.status}
          disabled={!!pending}
          onChange={(e) => run("PATCH", base, { status: e.target.value, version }, { label: "status", success: "状态已更新" })}
        >
          {Object.entries(FEEDBACK_STATUS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </Select>
        <Textarea rows={1} aria-label={`处理备注 #${f.id}（仅内部可见）`} className="min-h-11! min-w-0" placeholder="处理备注（仅内部可见）" value={note} onChange={(e) => setDraft(e.target.value === original ? null : { value: e.target.value, original: draft?.original ?? original })} />
        <div className="flex flex-wrap gap-1.5">
          <Button size="md" disabled={!!pending || conflict || note === original} busy={pending === "note"} onClick={() => run("PATCH", base, { note: note || null, version }, { label: "note", success: "备注已保存" })}>
            保存备注
          </Button>
          <Button tone="ghost" onClick={() => setDialog(f.banned ? null : "ban")} disabled={f.banned} title="拒绝这个来源的后续反馈">封禁来源</Button>
          {!f.erased && <Button tone="ghost" disabled={!!pending} onClick={() => setDialog("erase")} title="按隐私说明删除提交者的资料">删除资料</Button>}
        </div>
      </div>
      {conflict && (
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
        onClose={closeDialog}
        onSubmit={async (reason) => {
          if (erasing.current || f.erased) return false;
          erasing.current = true;
          try {
            const result = await run("POST", `${base}/erase`, { reason }, { label: "erase", success: "资料已删除" });
            if (result === null) return false;
            notifyErasure();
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
  useFeedbackRefresh();
  const { rows, counts, bans, page } = loaderData;
  // Keep notes in this route only. A background refresh may move a row out of
  // the filter or page. Never reattach its pre-erasure draft to an erased record.
  const [drafts, setDrafts] = useState(() => new Map<number, NoteDraft>());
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
    <AdminPage title="反馈" subtitle="查看提交者反馈，记录处理进度与回复结果；确认生产环境已修复后再标记解决。">
      <div className="mb-4 flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between [&_a]:min-h-11">
        <FilterChips
          param="status"
          options={[{ value: "", label: "全部", count: total }, ...Object.entries(FEEDBACK_STATUS).map(([k, v]) => ({ value: k, label: v, count: counts[k] ?? 0 }))]}
        />
        <Form method="get" role="search" className="flex w-full max-w-xs items-center gap-2">
          {sp.get("status") && <input type="hidden" name="status" value={sp.get("status")!} />}
          {/* Only reset the field when navigating to different filters. Revalidation keeps unsent text. */}
          <Input key={sp.toString()} name="q" className="min-w-0" defaultValue={sp.get("q") ?? ""} placeholder="搜索内容、邮箱、页面" aria-label="搜索反馈" />
          <Button type="submit">搜索</Button>
        </Form>
      </div>
      {offPage.length > 0 && (
        <div role="status" className="mb-4 text-[13px] text-ink-2">
          以下反馈已移出当前列表。未保存的备注仅保留到离开反馈页或刷新浏览器，请切回相应列表查看。
          {offPage.map(id => <Button key={id} tone="ghost" onClick={() => changeDraft(id, null)}>放弃 #{id} 草稿</Button>)}
        </div>
      )}
      <div className="space-y-3">
        {rows.length ? rows.map((f) => {
          const draft = drafts.get(f.id);
          return <FeedbackCard key={`${f.id}-${f.erased}`} f={f} draft={draft?.erased === f.erased ? draft : undefined} changeDraft={changeDraft} />;
        }) : <Card><Empty>没有符合条件的反馈</Empty></Card>}
      </div>
      <div className="[&_a]:min-h-11"><Pager page={page} hasMore={rows.length === 50} /></div>
      {bans.length > 0 && (
        <Card className="mt-8" title="已封禁的来源">
          <ul className="wrap-anywhere space-y-2 text-[13px]">
            {bans.map((b) => (
              <li key={b.source_hash} className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  <span className="font-mono text-[12px] text-ink-3">{b.source_hash}</span> · {b.reason} · {b.created_by} · {bj(b.created_at, true)}
                </span>
                <Button size="sm" tone="ghost" onClick={() => run("DELETE", `/api/admin/feedback-bans/${encodeURIComponent(b.source_hash)}`, undefined, { label: `unban-${b.source_hash}`, success: "已解除封禁" })}>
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
