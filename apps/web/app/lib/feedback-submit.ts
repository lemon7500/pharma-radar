export interface FeedbackDraft { content: string; email: string; pageUrl: string }

type StorageAccess = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export type DraftStatus = "ok" | "other" | "changed" | "unavailable";
function isDraftKey(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

interface RestoredDraft {
  draft: FeedbackDraft;
  submissionId?: string;
  attachmentSeed?: string;
  missingScreenshot: boolean;
}

/** Keep the v1 slot. A stale form must leave a newer draft alone, including after a late response. */
export class FeedbackDraftStore {
  private expected: string | null = null;
  private storage: StorageAccess | null = null;
  private contextUrl = "";
  private key: string;
  status: DraftStatus = "unavailable";

  constructor(key: string) { this.key = key; }

  open(access: () => StorageAccess, page: string): RestoredDraft | null {
    this.status = "unavailable";
    this.contextUrl = page;
    try {
      this.storage = access();
      this.expected = this.storage.getItem(this.key);
      if (this.expected === null) {
        this.status = "ok";
        return null;
      }
      const saved = JSON.parse(this.expected);
      if (!saved || typeof saved.content !== "string" || typeof saved.email !== "string" || typeof saved.pageUrl !== "string") return null;
      // The optional link is editable. A reader may replace it with a DOI or remove it.
      this.contextUrl = typeof saved.contextUrl === "string" ? saved.contextUrl : saved.pageUrl;
      if (page && page !== this.contextUrl) {
        this.status = "other";
        return null;
      }
      this.status = "ok";
      return {
        draft: { content: saved.content, email: saved.email, pageUrl: saved.pageUrl },
        missingScreenshot: saved.hasScreenshot === true,
        submissionId: !saved.hasScreenshot && isDraftKey(saved.submissionId) ? saved.submissionId : undefined,
        attachmentSeed: saved.hasScreenshot === true && isDraftKey(saved.attachmentSeed) ? saved.attachmentSeed : undefined,
      };
    } catch {
      return null;
    }
  }

  check(): DraftStatus {
    if (this.storage && this.status === "ok") {
      try {
        if (this.storage.getItem(this.key) !== this.expected) this.status = "changed";
      } catch { this.status = "unavailable"; }
    }
    return this.status;
  }

  save(draft: FeedbackDraft | null, hasScreenshot = false, retryKey?: string): DraftStatus {
    if (!this.storage || this.check() !== "ok") return this.status;
    try {
      if (draft && (draft.content || draft.email)) {
        const { content, email, pageUrl } = draft;
        // Reselecting the same draft's attachment does not replace another tab's snapshot.
        if (hasScreenshot && this.expected !== null) {
          const saved = JSON.parse(this.expected);
          if (saved.hasScreenshot === true && saved.attachmentSeed === retryKey && isDraftKey(retryKey)
              && saved.content === content && saved.email === email && saved.pageUrl === pageUrl) return this.status;
        }
        const next = JSON.stringify({
          content, email, pageUrl, contextUrl: this.contextUrl, savedAt: new Date().toISOString(),
          ...(hasScreenshot ? { hasScreenshot: true, attachmentSeed: isDraftKey(retryKey) ? retryKey : undefined }
            : { submissionId: retryKey }),
        });
        this.storage.setItem(this.key, next);
        this.expected = next;
      } else if (this.expected !== null) {
        this.storage.removeItem(this.key);
        this.expected = null;
      }
    } catch {
      this.status = "unavailable";
    }
    return this.status;
  }
}

// UUIDv8 binds the upload to one draft and the exact submitted fields. Only the random
// seed survives reload. File bytes, file name, digest and derived ID stay out of storage.
async function uploadId(seed: string, draft: FeedbackDraft, file: File): Promise<string> {
  const header = JSON.stringify(["feedback-v1", seed, draft.content, draft.email, draft.pageUrl, file.type]);
  const data = await new Blob([header, file]).arrayBuffer();
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", data), 0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const h = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
  return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join("-");
}

/** A competing tab must not queue a second POST after the first one finishes. */
export async function tryFeedbackSend(send: () => Promise<void>, browser: { readonly locks?: Pick<LockManager, "request"> }): Promise<boolean> {
  let entered = false;
  try {
    const locks = browser.locks;
    if (locks) {
      return await locks.request("pharma-radar-feedback-send", { ifAvailable: true }, async lock => {
        entered = true;
        if (!lock) return false;
        await send();
        return true;
      });
    }
  } catch (error) {
    // Private browsing can deny the API. Never run the callback twice on a fetch error.
    if (entered || !(error instanceof DOMException && error.name === "SecurityError")) throw error;
  }
  await send();
  return true;
}

export class ScreenshotPreparationError extends Error {}

/** A slow file provider must not hold the form lock or trigger a late fetch. */
async function prepareUpload(seed: string, draft: FeedbackDraft, file: File, signal: AbortSignal) {
  let rejectRead!: (reason: unknown) => void;
  const aborted = new Promise<never>((_, reject) => { rejectRead = reject; });
  const onAbort = () => rejectRead(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const id = await Promise.race([uploadId(seed, draft, file), aborted]);
    signal.throwIfAborted();
    return id;
  } catch {
    throw new ScreenshotPreparationError(signal.aborted ? "读取截图超时，反馈尚未发送。请重新选图或稍后重试。" : "无法读取截图，反馈尚未发送。请重新选图。");
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export class FeedbackSubmission {
  private text: { draft: FeedbackDraft; id: string } | null = null;
  // Keep only the latest submitted or restored text in memory for undo after a lost receipt.
  private retryText: typeof this.text = null;
  private seed?: string;

  restore(draft: FeedbackDraft, id?: string, attachmentSeed?: string) {
    this.text = isDraftKey(id) ? { draft: { ...draft }, id } : null;
    this.retryText = this.text;
    this.seed = isDraftKey(attachmentSeed) ? attachmentSeed : undefined;
  }

  attachmentSeed(): string {
    return this.seed ??= crypto.randomUUID();
  }

  // Another tab or a reload may only see the last edit if saving at submit time fails.
  saveEdit(store: FeedbackDraftStore, draft: FeedbackDraft, attached = false, legacyAttachment = false): DraftStatus {
    if (attached || (!draft.content && !draft.email)) this.text = null;
    let key: string | undefined;
    if (typeof crypto.randomUUID === "function") {
      if (attached && !legacyAttachment) key = this.attachmentSeed();
      if (!attached && (draft.content || draft.email)) key = this.prepareText(draft);
    }
    return store.save(draft, attached, key);
  }

  prepareText(draft: FeedbackDraft): string {
    const match = [this.text, this.retryText].find(entry => entry && entry.draft.content === draft.content
      && entry.draft.email === draft.email && entry.draft.pageUrl === draft.pageUrl);
    this.text = match ?? { draft: { ...draft }, id: crypto.randomUUID() };
    return this.text.id;
  }

  async send(draft: FeedbackDraft, file: File | null, fetcher: typeof fetch = fetch, timeoutMs = 30_000): Promise<Response> {
    const form = new FormData();
    const signal = AbortSignal.timeout(timeoutMs);
    const id = file ? await prepareUpload(this.attachmentSeed(), draft, file, signal) : this.prepareText(draft);
    form.set("submissionId", id);
    form.set("content", draft.content);
    form.set("email", draft.email);
    form.set("pageUrl", draft.pageUrl);
    if (file) form.set("screenshot", file, "screenshot");
    signal.throwIfAborted();
    if (!file) this.retryText = this.text;
    return fetcher("/api/site/feedback", { method: "POST", body: form, signal });
  }

  complete() { this.text = null; this.retryText = null; this.seed = undefined; }
}

/** Only prefill the public path. Query strings and fragments can contain private state. */
export function feedbackOriginPath(input: string | null, origin: string): string {
  if (!input) return "";
  try {
    const url = new URL(input, origin);
    if (url.origin !== origin || url.username || url.password || url.pathname === "/feedback") return "";
    return url.origin + url.pathname;
  } catch {
    return "";
  }
}
