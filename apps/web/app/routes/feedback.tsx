import { SITE, withSubject } from "@aihot/industry/site";
import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { Presence } from "../components/ui/Presence";
import { pageMeta, siteUrl } from "../lib/seo";
import { KEYS } from "../lib/local-state";
import { IconCheck, IconClose, IconImage } from "../components/icons";
import { RingMark } from "../components/Logo";
import { AsideCard, ReadingLayout } from "../components/ui/Page";
import { FeedbackDraftStore, FeedbackSubmission, feedbackOriginPath, type DraftStatus, type FeedbackDraft as Draft } from "../lib/feedback-submit";

/** Shared caches may keep this page for five minutes. */
export function headers() {
  return { "Cache-Control": "public, max-age=0, s-maxage=300, stale-while-revalidate=600" };
}

export function meta() {
  return pageMeta({ title: "反馈", description: `告诉 ${SITE.name} 哪里可以做得更好：内容、功能、接入或来源方的更正与下架请求。`, path: "/feedback", image: "/og/pages/feedback.png", noindex: true });
}

const TIPS = ["出问题的页面或文章链接", "你看到了什么，原本想做什么", "有截图更好，记得先遮盖敏感信息"];

function FeedbackAside() {
  return (
    <>
      <AsideCard title="写清楚这几点，处理更快">
        <ol className="space-y-2.5">
          {TIPS.map((t, i) => (
            <li key={t} className="flex gap-2.5 text-[13px] leading-[1.6] text-ink-3">
              <span className="mono mt-px text-[11px] font-bold text-accent">{String(i + 1).padStart(2, "0")}</span>
              {t}
            </li>
          ))}
        </ol>
      </AsideCard>
      <AsideCard title="来源方">
        <p className="text-[13px] leading-[1.75] text-ink-3">如果你是来源方，希望更正、下架或调整展示方式，写明对应的文章链接和你的诉求即可。</p>
      </AsideCard>
    </>
  );
}

const MAX_IMAGE = 5 * 1024 * 1024;
const MAX_TEXT = 2000;

export default function FeedbackPage() {
  const [params] = useSearchParams();
  const itemId = params.get("item");
  const initialUrl = itemId && /^[a-zA-Z0-9_-]{1,128}$/.test(itemId)
    ? `${siteUrl()}/items/${encodeURIComponent(itemId)}`
    : feedbackOriginPath(params.get("from"), siteUrl());
  return <FeedbackForm key={initialUrl} initialUrl={initialUrl} />;
}

function FeedbackForm({ initialUrl }: { initialUrl: string }) {
  const [draft, setDraft] = useState<Draft>({ content: "", email: "", pageUrl: initialUrl });
  const [shot, setShot] = useState<{ file: File; url: string } | null>(null);
  const [state, setState] = useState<{ kind: "idle" | "sending" | "done" | "error"; message?: string; id?: number }>({ kind: "idle" });
  const [dragging, setDragging] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const sending = useRef(false);
  const submission = useRef(new FeedbackSubmission());

  const store = useRef(new FeedbackDraftStore(KEYS.feedbackDraft));
  const [storage, setStorage] = useState<DraftStatus>("ok");
  const [missingScreenshot, setMissingScreenshot] = useState(false);

  useEffect(() => {
    const saved = store.current.open(() => localStorage, initialUrl);
    setStorage(store.current.status);
    if (saved) {
      setDraft(saved.draft);
      setMissingScreenshot(saved.missingScreenshot);
      submission.current.restore(saved.draft, saved.submissionId);
    } else if (!initialUrl && document.referrer) {
      const from = feedbackOriginPath(document.referrer, location.origin);
      if (from) setDraft((d) => ({ ...d, pageUrl: from }));
    }
  }, [initialUrl]);

  // Persist edits directly. A pending debounce loses the final keystroke on navigation.
  function change(next: Draft, attached = Boolean(shot) || missingScreenshot) {
    if (sending.current) return;
    if (state.kind === "error") setState({ kind: "idle" });
    setDraft(next);
    setStorage(store.current.save(next, attached));
  }

  useEffect(() => {
    if (!shot) return;
    return () => URL.revokeObjectURL(shot.url);
  }, [shot]);

  const pick = (file: File | null | undefined) => {
    if (sending.current || state.kind === "done" || !file) return;
    if (!/^image\/(png|jpeg|webp)$/.test(file.type)) return setState({ kind: "error", message: "截图需要是 PNG、JPEG 或 WebP。" });
    if (file.size > MAX_IMAGE) return setState({ kind: "error", message: "截图原图不超过 5 MB。" });
    setMissingScreenshot(false);
    change(draft, true);
    setShot({ file, url: URL.createObjectURL(file) });
    setState({ kind: "idle" });
  };

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const file = [...(e.clipboardData?.files ?? [])].find((f) => f.type.startsWith("image/"));
      if (file) pick(file);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  });

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (sending.current) return;
    if (draft.content.trim().length < 2) return setState({ kind: "error", message: "请写下反馈内容。" });
    sending.current = true;
    setState({ kind: "sending" });
    try {
      const file = shot?.file ?? null;
      const id = submission.current.prepare(draft, file);
      const saved = store.current.save(draft, Boolean(file), id);
      setStorage(saved);
      if (saved === "changed" && storage !== "changed") {
        return setState({ kind: "error", message: "本机草稿已变动，另一窗口可能已提交。请核对后再点发送。" });
      }
      setMissingScreenshot(false);
      const res = await submission.current.send(draft, file);
      const body = await res.json().catch((error: unknown) => { if (res.ok) throw error; return {}; });
      if (!res.ok) {
        const detail = typeof body?.detail === "string" ? body.detail.trim() : "";
        return setState({ kind: "error", message: detail && detail.length <= 240 ? detail : "提交失败，请稍后再试。" });
      }
      if (!Number.isSafeInteger(body?.id) || body.id < 1) throw new Error("Invalid feedback receipt");
      setStorage(store.current.save(null));
      submission.current.complete();
      setState({ kind: "done", id: body.id });
      setDraft({ content: "", email: "", pageUrl: "" });
      setShot(null);
    } catch (error) {
      setState({ kind: "error", message: error instanceof Error && error.name === "TimeoutError"
        ? "等待响应超时，尚未确认是否收到。可在本页重试同一份反馈。"
        : "尚未收到有效回执。请保留本页，稍后重试。" });
    } finally {
      sending.current = false;
    }
  };

  if (state.kind === "done") {
    return (
      <ReadingLayout>
        <div className="card px-6 py-14 text-center">
          <div className="anim-pop-in mx-auto flex size-14 items-center justify-center rounded-full bg-accent text-accent-contrast">
            <IconCheck size={26} />
          </div>
          <h1 className="mt-6 text-[22px] font-semibold text-ink">收到了，谢谢你</h1>
          <p className="mt-2 text-[14px] text-ink-3">
            反馈编号 <span className="mono font-semibold text-ink">#{state.id}</span>，需要回复时我们会引用这个编号。
          </p>
          {storage !== "ok" && (
            <p role="status" className="mt-3 text-[13px] text-ink-3">
              {storage === "unavailable" ? "无法确认本机草稿是否清除，请勿重复提交。" :
                storage === "changed" ? "本机草稿已变动，本页未清除它。" : "本机的另一份草稿已保留。"}
            </p>
          )}
          <Link to="/" className="mt-8 inline-flex h-11 items-center rounded-full bg-ink px-6 text-[14px] font-medium text-bg transition-opacity hover:opacity-90">
            回到导读
          </Link>
        </div>
      </ReadingLayout>
    );
  }

  const field = "w-full rounded-card bg-bg-sunk text-ink outline-none ring-1 ring-inset ring-line-soft transition-[background-color,box-shadow] placeholder:text-ink-4 hover:ring-line-strong focus:bg-surface focus:shadow-[0_0_0_3px_var(--accent-soft)] focus:ring-accent dark:bg-bg-muted/60 dark:focus:bg-surface";
  const label = "mb-2 block text-[13px] font-semibold text-ink";
  const canSend = draft.content.trim().length >= 2 && state.kind !== "sending";
  return (
    <ReadingLayout aside={<FeedbackAside />}>
      <header>
        <h1 className="text-[24px] font-semibold leading-[1.3] text-ink">说说你的想法</h1>
        <p className="mt-2 text-[14.5px] leading-relaxed text-ink-3">发现 bug、想要的功能、看不顺眼的地方，都可以告诉我，我都会看到。</p>
      </header>

      <form
        onSubmit={submit}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          pick(e.dataTransfer.files[0]);
        }}
        className={`card mt-6 overflow-hidden transition-shadow ${dragging ? "shadow-[0_0_0_3px_var(--accent-soft)] ring-1 ring-accent" : ""}`}
      >
        <fieldset disabled={state.kind === "sending"} className="space-y-5 p-5 sm:p-6">
          {storage !== "ok" && (
            <div role="status" className="rounded-tile bg-bg-sunk px-4 py-3 text-[13px] leading-relaxed text-ink-2">
              {storage === "other" ? "另一页的草稿未填入此表单。" :
                storage === "changed" ? "另一窗口已更改草稿，本页不会覆盖它。" : "无法保存到本机。"}
              本次编辑仅保留在本页，离开前请提交或复制。
              {storage === "other" && (
                <a href="/feedback" target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center text-accent underline">
                  在新窗口查看原草稿
                </a>
              )}
            </div>
          )}
          <div>
            <label htmlFor="fb-content" className={label}>
              想说点什么？
            </label>
            <div className="relative">
              <textarea
                id="fb-content"
                required
                rows={9}
                maxLength={MAX_TEXT}
                value={draft.content}
                onChange={(e) => change({ ...draft, content: e.target.value })}
                placeholder="例如：我在搜索“中药”时遇到……我原本想……"
                className={`${field} block resize-y px-4 pb-8 pt-3.5 text-[14.5px] leading-relaxed`}
              />
              <span className="mono pointer-events-none absolute bottom-3 right-4 text-[11px] text-ink-4">
                {draft.content.length} / {MAX_TEXT}
              </span>
            </div>
          </div>

          <div>
            <label htmlFor="fb-page" className={label}>
              相关页面 <span className="font-normal text-ink-4">（选填）</span>
            </label>
            <input id="fb-page" type="url" value={draft.pageUrl} onChange={(e) => change({ ...draft, pageUrl: e.target.value })} placeholder="出现问题的文章或页面地址" className={`${field} h-11 px-4 text-[14.5px]`} />
            <p className="mt-2 text-[12px] leading-relaxed text-ink-4">从资料页进入时会自动附上地址。发送前可以核对、修改或清除。</p>
          </div>

          <div>
            <label htmlFor="fb-email" className={label}>
              邮箱 <span className="font-normal text-ink-4">（选填）</span>
            </label>
            <input id="fb-email" type="email" value={draft.email} onChange={(e) => change({ ...draft, email: e.target.value })} placeholder="留下邮箱，我可以回信联系你" className={`${field} h-11 px-4 text-[14.5px]`} />
          </div>

          <div>
            <span className={label}>
              截图 <span className="font-normal text-ink-4">（选填）</span>
            </span>
            {missingScreenshot && (
              <p role="status" className="mb-2 text-[13px] text-ink-2">草稿不保存截图。如需附图请重新选择。若上次未收到回执，请先确认是否已提交，重新选图会生成新的提交编号。</p>
            )}
            {shot ? (
              <div className="flex items-center gap-4 well rounded-card p-3">
                <img src={shot.url} alt="截图预览" className="h-16 w-24 shrink-0 rounded-control border border-line bg-surface object-cover" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-medium text-ink-2">{shot.file.name}</div>
                  <div className="mono mt-0.5 text-[11.5px] text-ink-4">{(shot.file.size / 1024 / 1024).toFixed(2)} MB</div>
                </div>
                <button type="button" aria-label="移除截图" onClick={() => { setShot(null); change(draft, false); }} className="grid size-11 shrink-0 place-items-center rounded-full text-ink-4 transition-colors hover:bg-surface hover:text-ink">
                  <IconClose size={15} />
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                className={`group flex w-full items-center gap-3.5 rounded-card border border-dashed px-4 py-3.5 text-left transition-colors ${dragging ? "border-accent bg-accent-softer" : "border-line-strong hover:border-ink-4 hover:bg-bg-sunk/60"}`}
              >
                <span className="grid size-10 shrink-0 place-items-center well rounded-tile text-ink-3 transition-colors group-hover:text-accent">
                  <IconImage size={19} />
                </span>
                <span className="min-w-0">
                  <span className="block text-[13.5px] font-semibold text-ink-2">添加一张问题截图</span>
                  <span className="mt-0.5 block text-[12px] leading-relaxed text-ink-4">粘贴或拖到这里也可以 · 请先遮盖敏感信息；PNG、JPEG 或 WebP，原图不超过 5 MB</span>
                </span>
              </button>
            )}
            <input ref={fileRef} type="file" aria-label="选择问题截图" accept="image/png,image/jpeg,image/webp" className="sr-only" onChange={(e) => { pick(e.target.files?.[0]); e.target.value = ""; }} />
          </div>

          <Presence show={state.kind === "error"} enter="anim-notice-in" exit="anim-fade-out" duration={160}>
            <p role="alert" className="rounded-tile bg-hot-soft px-3.5 py-2.5 text-[13px] text-hot">
              {state.kind === "error" ? state.message : ""}
            </p>
          </Presence>
        </fieldset>

        <div className="flex flex-col-reverse gap-4 border-t border-line-soft bg-bg-sunk/50 px-5 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6 dark:bg-bg-muted/30">
          <p className="text-[12px] leading-relaxed text-ink-4 sm:max-w-[400px]">
            请勿提交密钥、身份证件或与问题无关的敏感信息。提交即表示你知悉反馈内容、选填邮箱、页面信息和截图将按
            <Link to="/privacy" className="text-accent hover:underline">
              隐私说明
            </Link>
            处理。
          </p>
          <button
            type="submit"
            disabled={!canSend}
            className="inline-flex h-11 shrink-0 items-center justify-center gap-2 self-start rounded-full bg-accent px-6 text-[14px] font-medium text-accent-contrast transition-[background-color,opacity] hover:bg-accent-ink disabled:bg-line-strong disabled:text-ink-4 sm:self-auto"
          >
            {state.kind === "sending" && <RingMark className="size-4" spinning />}
            发送反馈
          </button>
        </div>
      </form>
    </ReadingLayout>
  );
}
