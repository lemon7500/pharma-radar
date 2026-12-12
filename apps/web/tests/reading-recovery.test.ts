import assert from "node:assert/strict";
import { after, test } from "node:test";

const before = Object.getOwnPropertyDescriptor(globalThis, "window");
after(() => {
  if (before) Object.defineProperty(globalThis, "window", before);
  else Reflect.deleteProperty(globalThis, "window");
});
const stars = "aihot-starred-items", reads = "aihot-read-items";
const item = (id: string) => ({ id, title: id, summary: null, sourceName: "Test", publishedAt: null, score: null, aiSelected: false });
const raw = (...ids: string[]) => JSON.stringify(ids.map(id => ({ ...item(id), savedAt: "2026-10-01T12:00:00Z" })));
let instance = 0;
async function openList() {
  const values = new Map([[stars, raw("old")], [reads, '["old"]']]);
  const deny = new Set<string>();
  const writes: string[] = [];
  const localStorage = {
    getItem(key: string) {
      if (deny.has(key)) throw new DOMException("blocked", "SecurityError");
      return values.get(key) ?? null;
    },
    setItem(key: string, value: string) { writes.push(key); values.set(key, value); },
  };
  Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage } });
  const state: typeof import("../app/lib/local-state.ts") = await import(`../app/lib/local-state.ts?recovery=${instance++}`);
  return { values, state, writes, deny };
}

test("the last storage event may still be queued when another tab adds a star or read mark", async () => {
  const { state, values } = await openList();
  state.getStarred(); state.getReadIds();
  values.set(stars, raw("other", "old"));
  values.set(reads, '["other","old"]');
  assert.equal(state.toggleStar(item("third")), true);
  assert.equal(state.markRead("third"), true);
  assert.deepEqual(state.getStarred().map(x => x.id), ["third", "other", "old"]);
  assert.deepEqual(state.getReadIds(), ["third", "other", "old"]);
});

test("remove, merge and export each see the most recent stored records", async () => {
  const { state, values } = await openList();
  state.getStarred(); state.getReadIds();
  values.set(stars, raw("other", "old"));
  assert.equal(state.removeStar("old"), true);
  assert.deepEqual(state.getStarred().map(s => s.id), ["other"]);
  values.set(stars, raw("second", "other"));
  values.set(reads, '["other","old"]');
  state.importBundle(JSON.stringify({version:1, starred:[item("imported")], read:["read"]}));
  assert.deepEqual(new Set(state.getStarred().map(s => s.id)), new Set(["second","other","imported"]));
  assert.deepEqual(state.getReadIds(), ["other", "old", "read"]);
  values.set(stars, raw("fresh"));
  assert.equal(state.exportBundle().starred[0]!.id, "fresh");
});

test("a failed read is not treated as an empty list even if setItem would succeed", async () => {
  const { state, values, writes, deny } = await openList();
  state.getStarred(); state.getReadIds();
  deny.add(stars); deny.add(reads);
  assert.equal(state.toggleStar(item("new")), null);
  assert.equal(state.removeStar("old"), false);
  assert.equal(state.markRead("new"), false);
  assert.throws(() => state.exportBundle());
  assert.throws(() => state.importBundle(JSON.stringify({ version: 1, starred: [item("new")] })));
  assert.deepEqual(writes, []);
  assert.equal(values.get(stars), raw("old"));
  deny.clear();
  assert.equal(state.toggleStar(item("new")), true);
  assert.deepEqual(state.getStarred().map(x => x.id), ["new","old"]);
});

test("malformed or partially unreadable storage cannot be silently replaced", async () => {
  const { state, values, writes } = await openList();
  for (const value of ["", "{", "null", "{}", '[{"id":"ok","title":"OK"},null]', raw(...Array.from({length:501}, (_,i) => "a"+i))]) {
    values.set(stars,value);
    assert.equal(state.toggleStar(item("new")), null);
    assert.equal(state.removeStar("ok"), false);
    assert.equal(values.get(stars),value);
  }
  values.set(reads, '["ok",null]');
  assert.equal(state.markRead("more"), false);
  assert.deepEqual(writes, []);
});

test("read-only and duplicate imports leave unrelated and unchanged data untouched", async () => {
  const { state, values, writes } = await openList();
  const original = values.get(stars);
  const report = state.importBundle(JSON.stringify({version:1,read:["old","more","more"]}));
  assert.equal(report.readAdded,1);
  state.importBundle(JSON.stringify({version:1,starred:[item("old")],read:["more"]}));
  assert.deepEqual(writes,[reads]);
  assert.equal(values.get(stars),original);
});

test("an invalid version-one bundle is rejected before changing any key", async () => {
  const { state, writes } = await openList();
  for (const data of [{}, {starred:42,read:["new"]},{read:{},starred:[item("new")]},{starred:null},{theme:"invalid"}]) {
    assert.throws(() => state.importBundle(JSON.stringify({version:1,...data})));
  }
  assert.deepEqual(writes,[]);
});

test("invalid local read marks never prevent safe import of only bookmarks", async () => {
  const { state, values, writes } = await openList();
  values.set(reads,"broken");
  assert.equal(state.importBundle(JSON.stringify({version:1,starred:[item("new")]})).starredAdded,1);
  assert.equal(values.get(reads),"broken");
  assert.deepEqual(writes,[stars]);
});

test("an outdated star button respects explicit intent even when the same item changed in another tab", async () => {
  const { state, values, writes } = await openList();
  assert.equal(state.isStarred("x"),false);
  values.set(stars,raw("old","x"));
  assert.equal(state.toggleStar(item("x"),true),true);
  assert.equal(state.isStarred("x"),true);
  values.set(stars,raw("old"));
  assert.equal(state.toggleStar(item("x"),false),false);
  assert.equal(state.isStarred("x"),false);
  assert.deepEqual(writes,[]);
});

test("duplicate legacy keys and invalid entries are only recoverable as an explicitly partial copy", async () => {
  const { state, values, writes } = await openList();
  const first = { ...item("old"), title:"first" };
  values.set(stars,JSON.stringify([first, item("old")]));
  assert.equal(state.removeStar("old"),false);
  assert.throws(() => state.exportBundle());
  assert.deepEqual(state.getStarred().map(i => i.title),["first"]);
  values.set(stars,JSON.stringify([first, null]));
  assert.throws(() => state.exportBundle());
  assert.deepEqual(state.exportBundle(true).starred.map(i => i.title),["first"]);
  assert.deepEqual(writes,[]);
});

test("large merged exports split into normal importable v1 files with no record or read mark lost", async () => {
  const { state, values } = await openList();
  const large = "中".repeat(1_050_000);
  for (const id of ["new","more"]) state.importBundle(JSON.stringify({version:1,starred:[{ ...item(id), summary: large }]}));
  const exported = state.exportBundle();
  const { parts,recovery } = state.backupParts(exported);
  assert.equal(recovery,null);
  assert.equal(parts.length,2);
  values.clear();
  for (const part of parts) {
    assert.ok(part.length <= state.IMPORT_MAX_CHARS);
    state.importBundle(part);
  }
  assert.deepEqual(state.exportBundle(),exported);
});

test("only a single record too large for v1 goes to manual recovery", async () => {
  const {state}=await openList();
  const bundle = state.exportBundle();
  bundle.starred.push({ ...bundle.starred[0]!, id:"big",summary:"X".repeat(state.IMPORT_MAX_CHARS) });
  const result = state.backupParts(bundle);
  assert.equal(result.parts.length,1);
  assert.deepEqual(JSON.parse(result.parts[0]!).starred.map((s:{id:string})=>s.id),["old"]);
  assert.deepEqual(JSON.parse(result.recovery!).oversized,[bundle.starred[1]]);
  assert.throws(() => state.importBundle(result.recovery!));
});

test("legacy invalid bookmark dates remain stable across delayed export without masking another tab's edits", async () => {
  const { state, values, writes } = await openList();
  const legacy = { ...item("old"), savedAt: "broken", publishedAt: "broken" };
  values.set(stars, JSON.stringify([legacy]));
  const [seen] = state.getStarred();
  assert.equal(seen!.publishedAt, null);
  await new Promise(resolve => setTimeout(resolve, 24));
  assert.deepEqual(state.exportBundle().starred, [seen]);
  values.set(stars, JSON.stringify([{ ...legacy, title: "Corrected title" }]));
  const [updated] = state.exportBundle().starred;
  assert.equal(updated!.title, "Corrected title");
  assert.equal(updated!.savedAt, seen!.savedAt);
  const valid = "2026-10-12T11:00:00Z";
  values.set(stars, JSON.stringify([{ ...legacy, savedAt: valid }]));
  assert.equal(state.exportBundle().starred[0]!.savedAt, valid);
  assert.deepEqual(writes, []);
});
