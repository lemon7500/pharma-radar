export interface FeedbackDraft { content: string; email: string; pageUrl: string }

type StorageAccess = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export type DraftStatus = "ok" | "other" | "changed" | "unavailable";
interface RestoredDraft {
  draft: FeedbackDraft;
  submissionId?: string;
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
        submissionId: !saved.hasScreenshot && typeof saved.submissionId === "string" ? saved.submissionId : undefined,
      };
    } catch {
      return null;
    }
  }

  save(draft: FeedbackDraft | null, hasScreenshot = false, submissionId?: string): DraftStatus {
    if (!this.storage || this.status !== "ok") return this.status;
    try {
      if (this.storage.getItem(this.key) !== this.expected) return this.status = "changed";
      if (draft && (draft.content || draft.email)) {
        const { content, email, pageUrl } = draft;
        const next = JSON.stringify({
          content, email, pageUrl, contextUrl: this.contextUrl, savedAt: new Date().toISOString(),
          ...(hasScreenshot ? { hasScreenshot: true } : { submissionId }),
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

/** Reuse a submission identifier after an uncertain response; changed material is a new submission. */
export class FeedbackSubmission {
  private attempt: { draft: FeedbackDraft; file: File | null; id: string } | null = null;

  restore(draft: FeedbackDraft, id?: string) {
    if (id && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
      this.attempt = { draft: { ...draft }, id, file: null };
    }
  }

  prepare(draft: FeedbackDraft, file: File | null): string {
    const previous = this.attempt;
    if (!previous || previous.file !== file || previous.draft.content !== draft.content || previous.draft.email !== draft.email || previous.draft.pageUrl !== draft.pageUrl) {
      this.attempt = { draft: { ...draft }, file, id: crypto.randomUUID() };
    }
    return this.attempt!.id;
  }

  async send(draft: FeedbackDraft, file: File | null, fetcher: typeof fetch = fetch, timeoutMs = 30_000): Promise<Response> {
    const form = new FormData();
    form.set("submissionId", this.prepare(draft, file));
    form.set("content", draft.content);
    form.set("email", draft.email);
    form.set("pageUrl", draft.pageUrl);
    if (file) form.set("screenshot", file);
    return fetcher("/api/site/feedback", { method: "POST", body: form, signal: AbortSignal.timeout(timeoutMs) });
  }

  complete() { this.attempt = null; }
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
