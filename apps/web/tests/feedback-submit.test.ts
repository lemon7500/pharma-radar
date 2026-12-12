import assert from "node:assert/strict";
import { test } from "node:test";
import { FeedbackDraftStore, FeedbackSubmission, feedbackOriginPath } from "../app/lib/feedback-submit.ts";

const draft = { content: "摘要需要核对", email: "", pageUrl: "https://example.org/items/test" };

test("uncertain feedback responses reuse the receipt key, while edited material starts a new submission", async () => {
  const client = new FeedbackSubmission();
  const ids: string[] = [];
  const mock: typeof fetch = async (_input, init) => {
    const form = init!.body as FormData;
    ids.push(String(form.get("submissionId")));
    assert.deepEqual([form.get("content"), form.get("pageUrl")], [draft.content, draft.pageUrl]);
    if (ids.length === 1) throw new TypeError("Response lost");
    return Response.json({ id: 10 });
  };
  await assert.rejects(client.send(draft, null, mock));
  await client.send(draft, null, mock);
  assert.equal(ids[0], ids[1]);
  assert.match(ids[0]!, /^[a-f0-9-]{36}$/);
  client.complete();
  await client.send(draft, null, mock);
  assert.notEqual(ids[2], ids[1]);
  await client.send({ ...draft, email: "reader@example.org" }, null, mock);
  assert.notEqual(ids[3], ids[2]);
});

test("a stalled feedback request is cancelled and can be retried with the same receipt key", async () => {
  const client = new FeedbackSubmission();
  let firstId: string | null = null;
  const hold = setTimeout(() => {}, 200);
  try {
    await assert.rejects(client.send(draft, null, async (_input, init) => {
      firstId = String((init!.body as FormData).get("submissionId"));
      return new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true }));
    }, 20), (error: unknown) => error instanceof Error && error.name === "TimeoutError");
    await client.send(draft, null, async (_input, init) => {
      assert.equal(String((init!.body as FormData).get("submissionId")), firstId);
      return Response.json({ id: 10 });
    });
  } finally { clearTimeout(hold); }
});

function slot(initial: string | null = null) {
  let value = initial;
  return {
    getItem: () => value,
    setItem: (_key: string, raw: string) => { value = raw; },
    removeItem: () => { value = null; },
  };
}

test("the legacy draft stays with its own article, even on successful submission of another", () => {
  const raw = JSON.stringify({ ...draft, email: "local@example.invalid" });
  const storage = slot(raw);
  const other = new FeedbackDraftStore("test");
  assert.equal(other.open(() => storage, draft.pageUrl + "-other"), null);
  assert.equal(other.save({ ...draft, content: "different" }), "other");
  assert.equal(other.save(null), "other");
  assert.equal(storage.getItem(), raw);
  const restored = new FeedbackDraftStore("test").open(() => storage, "");
  assert.deepEqual(restored?.draft, JSON.parse(raw));
});

test("a stale tab cannot replace or erase another tab's work", () => {
  const storage = slot();
  const first = new FeedbackDraftStore("test");
  const second = new FeedbackDraftStore("test");
  first.open(() => storage, "");
  second.open(() => storage, "");
  first.save(draft);
  const written = storage.getItem();
  assert.equal(second.save({ ...draft, email: "late@example.invalid" }), "changed");
  assert.equal(second.save(null), "changed");
  assert.equal(storage.getItem(), written);
  storage.removeItem();
  assert.equal(first.save(draft), "changed");
  assert.equal(storage.getItem(), null);
});

test("refresh after timeout keeps the plain-text key and sends only expected form fields", async () => {
  const storage = slot();
  const store = new FeedbackDraftStore("test");
  store.open(() => storage, draft.pageUrl);
  const client = new FeedbackSubmission();
  const id = client.prepare(draft, null);
  assert.equal(store.save(draft, false, id), "ok");
  const fresh = new FeedbackDraftStore("test");
  const saved = fresh.open(() => storage, draft.pageUrl)!;
  const retry = new FeedbackSubmission();
  retry.restore(saved.draft, saved.submissionId);
  const extra = { ...saved.draft, savedAt: "local only", submissionId: "injected" };
  await retry.send(extra, null, async (_url, init) => {
    const form = init!.body as FormData;
    assert.deepEqual([...form.keys()].sort(), ["content", "email", "pageUrl", "submissionId"]);
    assert.equal(form.get("submissionId"), id);
    return Response.json({ id: 1 });
  });
  assert.notEqual(retry.prepare({ ...draft, pageUrl: "" }, null), id);
  fresh.save({ ...draft, content: "changed" });
  assert.equal(JSON.parse(storage.getItem()!).submissionId, undefined);
  fresh.save(null);
  assert.equal(storage.getItem(), null);
});

test("a screenshot is never persisted and the text alone cannot reuse its submission key", () => {
  const storage = slot();
  const store = new FeedbackDraftStore("test");
  store.open(() => storage, "");
  const file = new File(["private byte string"], "private-name.png");
  const client = new FeedbackSubmission();
  const id = client.prepare(draft, file);
  assert.equal(client.prepare(draft, file), id);
  store.save(draft, true, id);
  assert.doesNotMatch(storage.getItem()!, /private|submissionId/);
  const restored = new FeedbackDraftStore("test").open(() => storage, "");
  assert.ok(restored);
  assert.equal(restored.missingScreenshot, true);
  assert.equal(restored.submissionId, undefined);
  assert.notEqual(client.prepare(draft, null), id);
});

test("missing or corrupt storage cannot silently discard drafts or report success", () => {
  const store = new FeedbackDraftStore("test");
  const deny = (): never => { throw new Error("blocked"); };
  assert.equal(store.open(deny, ""), null);
  assert.equal(store.save(draft), "unavailable");
  const broken = slot("{");
  assert.equal(store.open(() => broken, ""), null);
  assert.equal(store.save(null), "unavailable");
  assert.equal(broken.getItem(), "{");
  store.open(() => ({ ...slot(), setItem: deny }), "");
  assert.equal(store.save(draft), "unavailable");
  const retry = new FeedbackSubmission();
  retry.restore(draft, "not-a-uuid");
  assert.notEqual(retry.prepare(draft, null), "not-a-uuid");
});

test("editing or clearing the optional link does not move a draft to another article", () => {
  for (const pageUrl of ["", draft.pageUrl + "-other"]) {
    const storage = slot();
    const first = new FeedbackDraftStore("test");
    first.open(() => storage, draft.pageUrl);
    const edited = { ...draft, email: "local@example.invalid", pageUrl };
    const id = crypto.randomUUID();
    first.save(edited, false, id);
    const generic = new FeedbackDraftStore("test");
    assert.deepEqual(generic.open(() => storage, "")?.draft, edited);
    generic.save(edited, false, id);
    const restored = new FeedbackDraftStore("test").open(() => storage, draft.pageUrl)!;
    assert.deepEqual(restored.draft, edited);
    assert.equal(restored.submissionId, id);
    assert.equal(new FeedbackDraftStore("test").open(() => storage, draft.pageUrl + "-other"), null);
  }
});

test("an unconfirmed attachment can only reuse the same in-page file instance", () => {
  const client = new FeedbackSubmission();
  const image = () => new File(["test"], "test.png");
  const one = image();
  const id = client.prepare(draft, one);
  assert.equal(client.prepare(draft, one), id);
  assert.notEqual(client.prepare(draft, image()), id);
});

test("a manually entered article URL does not expose a generic screenshot draft to an article form", () => {
  const storage = slot();
  const generic = new FeedbackDraftStore("test");
  generic.open(() => storage, "");
  generic.save({ ...draft, email: "local@example.invalid" }, true);
  const article = new FeedbackDraftStore("test");
  assert.equal(article.open(() => storage, draft.pageUrl), null);
  assert.equal(article.save(null), "other");
  assert.equal(new FeedbackDraftStore("test").open(() => storage, "")?.missingScreenshot, true);
});

test("an attached article draft restores its marker only on the original article", () => {
  const storage = slot();
  const first = new FeedbackDraftStore("test");
  first.open(() => storage, draft.pageUrl);
  first.save(draft, true);
  assert.equal(new FeedbackDraftStore("test").open(() => storage, draft.pageUrl)?.missingScreenshot, true);
  assert.equal(new FeedbackDraftStore("test").open(() => storage, draft.pageUrl + "-other"), null);
});

test("automatic feedback context excludes other origins, credentials, queries and fragments", () => {
  const site = "https://example.org";
  assert.equal(feedbackOriginPath("/items/test?x=hidden#private", site), draft.pageUrl);
  assert.equal(feedbackOriginPath(draft.pageUrl, site), draft.pageUrl);
  for (const input of [null, "/feedback?item=other", "//example.org.invalid", "https://local@example.org/path", "data:,ignored"]) {
    assert.equal(feedbackOriginPath(input, site), "");
  }
});
