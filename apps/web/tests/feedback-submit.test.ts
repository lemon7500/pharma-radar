import assert from "node:assert/strict";
import { test } from "node:test";
import { FeedbackDraftStore, FeedbackSubmission, ScreenshotPreparationError, feedbackOriginPath, tryFeedbackSend } from "../app/lib/feedback-submit.ts";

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
  const id = client.prepareText(draft);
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
  assert.notEqual(retry.prepareText({ ...draft, pageUrl: "" }), id);
  fresh.save({ ...draft, content: "changed" });
  assert.equal(JSON.parse(storage.getItem()!).submissionId, undefined);
  fresh.save(null);
  assert.equal(storage.getItem(), null);
});

test("a screenshot is never persisted and the text alone cannot reuse its submission key", async () => {
  const storage = slot();
  const store = new FeedbackDraftStore("test");
  store.open(() => storage, "");
  const file = new File(["private byte string"], "private-name.png");
  const client = new FeedbackSubmission();
  const id = await sentId(client, draft, file);
  assert.equal(await sentId(client, draft, file), id);
  store.save(draft, true, client.attachmentSeed());
  assert.ok(!storage.getItem()!.includes(id));
  assert.doesNotMatch(storage.getItem()!, /private|submissionId/);
  const restored = new FeedbackDraftStore("test").open(() => storage, "");
  assert.ok(restored);
  assert.equal(restored.missingScreenshot, true);
  assert.equal(restored.submissionId, undefined);
  assert.notEqual(client.prepareText(draft), id);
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
  assert.notEqual(retry.prepareText(draft), "not-a-uuid");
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

async function sentId(client: FeedbackSubmission, value: typeof draft, file: File): Promise<string> {
  let id = "";
  await client.send(value, file, async (_input, init) => {
    const form = init!.body as FormData;
    assert.deepEqual([...form.keys()].sort(), ["content", "email", "pageUrl", "screenshot", "submissionId"]);
    assert.equal((form.get("screenshot") as File).name, "screenshot");
    id = String(form.get("submissionId"));
    return Response.json({ id: 1 });
  });
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  return id;
}

test("a restored screenshot retry uses the bytes and all fields even across file names and page reloads", async () => {
  const storage = slot();
  const first = new FeedbackDraftStore("test");
  first.open(() => storage, draft.pageUrl);
  const client = new FeedbackSubmission();
  const image = (bytes = "test", type = "image/png", name = "test.png") => new File([bytes], name, { type });
  const original = await sentId(client, draft, image());
  first.save(draft, true, client.attachmentSeed());
  const second = new FeedbackDraftStore("test");
  const restored = second.open(() => storage, "")!;
  const retry = new FeedbackSubmission();
  retry.restore(restored.draft, restored.submissionId, restored.attachmentSeed);
  second.save(restored.draft, true, retry.attachmentSeed());
  assert.equal(first.check(), "ok");
  assert.equal(await sentId(retry, draft, image("test", "image/png", "new.png")), original);
  assert.notEqual(await sentId(retry, draft, image("edit")), original);
  assert.notEqual(await sentId(retry, draft, image("test", "image/webp")), original);
  for (const key of ["content", "email", "pageUrl"]) {
    assert.notEqual(await sentId(retry, { ...draft, [key]: "different" }, image()), original);
  }
  assert.notEqual(await sentId(new FeedbackSubmission(), draft, image()), original);
  retry.complete();
  assert.notEqual(await sentId(retry, draft, image()), original);
});

test("a legacy screenshot draft ignores an invalid seed or misplaced plain-text id", () => {
  const storage = slot(JSON.stringify({ ...draft, hasScreenshot: true, attachmentSeed: "malformed", submissionId: crypto.randomUUID() }));
  const saved = new FeedbackDraftStore("test").open(() => storage, draft.pageUrl)!;
  assert.ok(saved.missingScreenshot);
  assert.equal(saved.attachmentSeed, undefined);
  assert.equal(saved.submissionId, undefined);
});

test("a storage notification detects a lost write without deleting the winning tab's draft", () => {
  const storage = slot();
  const a = new FeedbackDraftStore("test");
  a.open(() => storage, "");
  a.save(draft);
  storage.setItem("test", "another edit");
  assert.equal(a.check(), "changed");
  assert.equal(a.save(null), "changed");
  assert.equal(storage.getItem(), "another edit");
});

test("a held lock refuses parallel sends without queuing, exceptions do not trigger a fallback send", async () => {
  let calls = 0;
  const send = async () => { calls++; };
  const busy = { request: async (_: string, options: LockOptions, cb: LockGrantedCallback<Promise<boolean>>) => {
    assert.deepEqual(options, { ifAvailable: true });
    return cb(null);
  } } as Pick<LockManager, "request">;
  assert.equal(await tryFeedbackSend(send, { locks: busy }), false);
  assert.equal(calls, 0);
  assert.equal(await tryFeedbackSend(send, {}), true);
  const free = { request: async (_: string, _options: LockOptions, cb: LockGrantedCallback<Promise<boolean>>) => cb({} as Lock) } as Pick<LockManager, "request">;
  await assert.rejects(tryFeedbackSend(async () => { calls++; throw new Error("timeout"); }, { locks: free }), /timeout/);
  assert.equal(calls, 2);
  const denied = new DOMException("denied", "SecurityError");
  const blocked = { request: async () => { throw denied; } };
  assert.equal(await tryFeedbackSend(send, { locks: blocked }), true);
  assert.equal(await tryFeedbackSend(send, { get locks(): LockManager { throw denied; } }), true);
  await assert.rejects(tryFeedbackSend(async () => { calls++; throw denied; }, { locks: free }), { name: "SecurityError" });
  assert.equal(calls, 5);
});

test("a slow or unreadable attachment cannot start a late POST after the preparation deadline", async () => {
  const client = new FeedbackSubmission();
  const file = new File(["example"], "sensitive.png", { type: "image/png" });
  const seed = client.attachmentSeed();
  let requests = 0;
  const mock = async () => { requests++; return Response.json({ id: 1 }); };
  const original = Blob.prototype.arrayBuffer;
  let finish!: () => void;
  const hold = setTimeout(() => {}, 500);
  try {
    Blob.prototype.arrayBuffer = () => new Promise<ArrayBuffer>(resolve => { finish = () => resolve(new ArrayBuffer(1)); });
    await assert.rejects(client.send(draft, file, mock, 15), (e: unknown) =>
      e instanceof ScreenshotPreparationError && e.message.includes("超时"));
    finish();
    await new Promise(resolve => setTimeout(resolve, 20));
    Blob.prototype.arrayBuffer = async () => { throw new Error("file no longer available"); };
    await assert.rejects(client.send(draft, file, mock), ScreenshotPreparationError);
  } finally {
    clearTimeout(hold);
    Blob.prototype.arrayBuffer = original;
  }
  assert.equal(requests, 0);
  assert.equal(client.attachmentSeed(), seed);
  await client.send(draft, file, mock);
  assert.equal(requests, 1);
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

test("the first plain edit saves a random retry key that survives a quota error on submit", async () => {
  const storage = slot();
  const store = new FeedbackDraftStore("test");
  store.open(() => storage, draft.pageUrl);
  const client = new FeedbackSubmission();
  assert.equal(client.saveEdit(store, draft), "ok");
  const prior = storage.getItem()!;
  const key = JSON.parse(prior).submissionId;
  assert.match(key, /^[a-f0-9-]{14}4[a-f0-9-]{21}$/);
  storage.setItem = () => { throw new DOMException("full", "QuotaExceededError"); };
  assert.equal(store.save(draft, false, client.prepareText(draft)), "unavailable");
  assert.equal(storage.getItem(), prior);
  const seen = new Set<string>();
  const send: typeof fetch = async (_, init) => {
    const fields = init!.body as FormData;
    assert.deepEqual([...fields.keys()].sort(), ["content", "email", "pageUrl", "submissionId"]);
    seen.add(String(fields.get("submissionId")));
    return Response.json({ id: 1 });
  };
  await client.send(draft, null, send);
  for (const page of ["", draft.pageUrl]) {
    const restored = new FeedbackDraftStore("test").open(() => storage, page)!;
    const other = new FeedbackSubmission();
    other.restore(restored.draft, restored.submissionId);
    await tryFeedbackSend(async () => { await other.send(restored.draft, null, send); }, {});
  }
  assert.deepEqual([...seen], [key]);
  assert.equal(new FeedbackDraftStore("test").open(() => storage, draft.pageUrl + "-other"), null);
});

test("new intents do not inherit an old text key and image drafts only retain the attachment seed", () => {
  const storage = slot();
  const store = new FeedbackDraftStore("test");
  store.open(() => storage, "");
  const client = new FeedbackSubmission();
  const saved = () => JSON.parse(storage.getItem()!);
  client.saveEdit(store, draft);
  const first = saved().submissionId;
  client.saveEdit(store, { ...draft });
  assert.equal(saved().submissionId, first);
  for (const field of ["content", "email", "pageUrl"]) {
    const previous = saved().submissionId;
    client.saveEdit(store, { ...draft, [field]: "different" });
    assert.notEqual(saved().submissionId, previous);
    client.saveEdit(store, draft);
    assert.notEqual(saved().submissionId, previous);
  }
  const last = saved().submissionId;
  client.saveEdit(store, { ...draft, content: "" });
  assert.equal(storage.getItem(), null);
  client.saveEdit(store, draft);
  assert.notEqual(saved().submissionId, last);
  const priorImage = saved().submissionId;
  client.saveEdit(store, draft, true);
  assert.equal(saved().submissionId, undefined);
  assert.notEqual(saved().attachmentSeed, priorImage);
  assert.equal(saved().attachmentSeed, client.attachmentSeed());
  client.saveEdit(store, draft, true, true);
  assert.equal(saved().attachmentSeed, undefined);
  assert.equal(saved().submissionId, undefined);
  client.complete();
  client.saveEdit(store, draft);
  assert.notEqual(saved().submissionId, priorImage);
  assert.notEqual(new FeedbackSubmission().prepareText(draft), saved().submissionId);
});

test("opening unkeyed v1 text leaves it unchanged and an explicit edit upgrades it", () => {
  for (const submissionId of [undefined, "broken"]) {
    const raw = JSON.stringify({ ...draft, submissionId });
    const storage = slot(raw);
    const store = new FeedbackDraftStore("test");
    const previous = store.open(() => storage, draft.pageUrl)!;
    assert.equal(previous.submissionId, undefined);
    assert.equal(storage.getItem(), raw);
    const client = new FeedbackSubmission();
    client.restore(previous.draft, previous.submissionId);
    client.saveEdit(store, { ...draft, email: "example@example.invalid" });
    assert.match(JSON.parse(storage.getItem()!).submissionId, /^[a-f0-9-]{14}4[a-f0-9-]{21}$/);
  }
});

test("undoing a temporary edit or removing an attachment restores the last uncertain plain submission", async () => {
  const storage = slot();
  const store = new FeedbackDraftStore("test");
  store.open(() => storage, draft.pageUrl);
  const client = new FeedbackSubmission();
  client.saveEdit(store, draft);
  const id = JSON.parse(storage.getItem()!).submissionId;
  await assert.rejects(client.send(draft, null, async () => { throw new TypeError("response lost"); }));
  const restored = new FeedbackSubmission();
  restored.restore(draft, id);
  for (const cursor of [client, restored]) {
    cursor.saveEdit(store, { ...draft, content: "temporary" });
    assert.notEqual(JSON.parse(storage.getItem()!).submissionId, id);
    assert.ok(!storage.getItem()!.includes(id));
    cursor.saveEdit(store, draft);
    assert.equal(JSON.parse(storage.getItem()!).submissionId, id);
    cursor.saveEdit(store, draft, true);
    assert.ok(!storage.getItem()!.includes(id));
    cursor.saveEdit(store, draft);
    assert.equal(JSON.parse(storage.getItem()!).submissionId, id);
    cursor.complete();
    assert.notEqual(cursor.prepareText(draft), id);
  }
});
