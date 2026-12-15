import assert from "node:assert/strict";
import { after, test } from "node:test";

const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
after(() => {
  if (previous) Object.defineProperty(globalThis, "window", previous);
  else Reflect.deleteProperty(globalThis, "window");
});

const item = (id: string) => ({ id, title: id, summary: null, sourceName: "Test", publishedAt: null, score: null, aiSelected: false });
let sequence = 0;
async function tabs() {
  const storage = new Map<string,string>();
  const browser: { locks?: object } = {};
  let inject: (() => void) | undefined;
  const localStorage = {
    getItem(key: string) { return storage.get(key) ?? null; },
    setItem(key: string, value: string) {
      const interrupt = inject;
      inject = undefined;
      interrupt?.();
      storage.set(key, value);
    },
  };
  Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage, navigator: browser } });
  const tab = (): Promise<typeof import("../app/lib/local-state.ts")> => import(`../app/lib/local-state.ts?write=${++sequence}`);
  const a = await tab(), b = await tab();
  const ids = () => (JSON.parse(storage.get(a.KEYS.starred) ?? "[]") as {id:string}[]).map(row => row.id);
  return { a, b, storage, browser, ids, beforeWrite(fn: () => void) { inject = fn; } };
}

function serialized() {
  let tail = Promise.resolve();
  const calls: string[] = [];
  return { calls, request(name: string, options: LockOptions, run: () => unknown) {
    assert.equal(options.mode, "exclusive");
    assert.ok(options.signal);
    calls.push(name);
    const next = tail.then(run);
    tail = next.then(() => {}, () => {});
    return next;
  } };
}

test("overlapping saves from independent tabs re-read only after obtaining the list lock", async () => {
  const { a, b, browser, ids, beforeWrite } = await tabs();
  const locks = serialized();
  browser.locks = locks;
  let second: ReturnType<typeof b.saveStar> | undefined;
  beforeWrite(() => { second = b.saveStar(item("b"), true); });
  assert.equal(await a.saveStar(item("a"), true), true);
  assert.equal(await second, true);
  assert.deepEqual(ids(), ["b", "a"]);
  assert.equal(locks.calls.length, 2);
  assert.equal(new Set(locks.calls).size, 1);
});

test("star, remove, read and v1 import join one exclusive queue without undoing other changes", async () => {
  const { a, b, browser, ids, storage } = await tabs();
  const locks = serialized();
  browser.locks = locks;
  const bundle = JSON.stringify({version:1,starred:[item("incoming")],read:["read"]});
  const results = await Promise.all([a.saveStar(item("old"),true), b.restoreReading(bundle), a.recordRead("article"), b.discardStar("old")]);
  assert.equal(results[1].starredAdded, 1);
  assert.equal(results[1].readAdded, 1);
  assert.deepEqual(ids(), ["incoming"]);
  assert.deepEqual(JSON.parse(storage.get(a.KEYS.read)!), ["article","read"]);
  assert.equal(locks.calls.length, 4);
  assert.equal(new Set(locks.calls).size, 1);
});

test("a lock denial does not trigger an unlocked retry or replace existing data", async () => {
  const { a, browser, storage, ids } = await tabs();
  assert.equal(await a.saveStar(item("kept"),true), true);
  browser.locks = { request: async () => { throw new Error("denied"); } };
  assert.equal(await a.saveStar(item("new"),true), null);
  assert.equal(await a.discardStar("kept"), false);
  assert.equal(await a.recordRead("new"), false);
  await assert.rejects(a.restoreReading('{"version":1,"read":["new"]}'), /稍后重试/);
  assert.deepEqual(ids(), ["kept"]);
  assert.equal(storage.size, 1);
  Object.defineProperty(browser, "locks", { get() { throw new Error("unavailable"); } });
  assert.equal(await a.saveStar(item("other"),true), null);
  assert.deepEqual(ids(), ["kept"]);
});

test("a blocked list write expires and cannot mutate after timeout", async () => {
  const { a, browser, storage } = await tabs();
  let delayed: (() => void) | undefined;
  browser.locks = { request: (_: string, options: LockOptions, run: () => void) => {
    delayed = run;
    return new Promise((_,reject) => options.signal!.addEventListener("abort", () => reject(options.signal!.reason), { once: true }));
  } };
  assert.equal(await a.saveStar(item("late"),true), null);
  assert.ok(delayed);
  assert.throws(delayed);
  assert.equal(storage.size, 0);
});

test("without Web Locks, v1 remains usable and preserves exact validation errors", async () => {
  const { a, b, ids, storage } = await tabs();
  assert.equal(await a.saveStar(item("old"),true),true);
  assert.equal(await b.saveStar(item("old"),true),true);
  assert.deepEqual(ids(), ["old"]);
  await assert.rejects(a.restoreReading("bad"), /JSON/);
  assert.equal(await b.discardStar("old"), true);
  assert.deepEqual(ids(), []);
  storage.set(a.KEYS.starred,"broken");
  assert.equal(await b.saveStar(item("new"),true),null);
  assert.equal(storage.get(a.KEYS.starred),"broken");
});

test("capacity is checked inside the lock even when two tabs compete for the last place", async () => {
  const { a, b, browser, storage, ids } = await tabs();
  browser.locks = serialized();
  storage.set(a.KEYS.starred,JSON.stringify(Array.from({length:a.STARRED_LIMIT-1},(_,i)=>item("id"+i))));
  assert.deepEqual(await Promise.all([a.saveStar(item("a"),true), b.saveStar(item("b"),true)]),[true,"limit"]);
  assert.equal(ids().length,a.STARRED_LIMIT);
  assert.equal(ids()[0],"a");
});
