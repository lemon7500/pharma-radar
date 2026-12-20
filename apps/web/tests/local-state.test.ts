import assert from "node:assert/strict";
import { after, test } from "node:test";
import { beijingDate, beijingTime } from "@aihot/contracts/time";

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
after(() => {
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else Reflect.deleteProperty(globalThis, "window");
});

let instance = 0;
async function reader(stars: unknown[] = []) {
  const values = new Map<string, string>([["aihot-starred-items", JSON.stringify(stars)]]);
  const writes: string[] = [];
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { writes.push(key); values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
    } },
  });
  // A fresh module has the same empty snapshot cache as a newly opened browser tab.
  const state: typeof import("../app/lib/local-state.ts") = await import(`../app/lib/local-state.ts?test=${instance++}`);
  return { state, values, writes };
}

const invalidDates = ["not-a-date", "", "999999-01-01", "+275760-09-13T00:00:00.000Z", null, 42, {}];
const displayDate = (value: string) => `${beijingDate(value)} ${beijingTime(value)}`;

const savedBookmark = (id: string) => ({ id, title: `Saved ${id}`, summary: null, sourceName: "Source", savedAt: "2026-10-01T00:00:00Z", publishedAt: null, score: null, aiSelected: false });
const savedBookmarks = (count: number) => Array.from({ length: count }, (_, index) => savedBookmark(`saved-${index}`));

test("the last available bookmark slot saves successfully without displacing any existing record", async () => {
  const existing = savedBookmarks(499);
  const { state, values, writes } = await reader(existing);
  assert.equal(state.toggleStar(savedBookmark("new")), true);
  const saved = JSON.parse(values.get(state.KEYS.starred)!);
  assert.equal(saved.length, state.STARRED_LIMIT);
  assert.equal(saved[0].id, "new");
  assert.deepEqual(saved.slice(1), existing);
  assert.deepEqual(writes, [state.KEYS.starred]);
  assert.equal(state.exportBundle().version, 1);
  assert.equal(state.KEYS.starred, "aihot-starred-items");
});

test("a full reading list rejects new bookmarks without writing or losing the oldest record", async () => {
  const existing = savedBookmarks(500);
  const { state, values, writes } = await reader(existing);
  const before = values.get(state.KEYS.starred);
  const snapshot = state.getStarred();
  assert.equal(state.toggleStar(savedBookmark("new")), "limit");
  assert.equal(state.toggleStar(savedBookmark("another")), "limit");
  assert.equal(values.get(state.KEYS.starred), before);
  assert.deepEqual(writes, []);
  assert.strictEqual(state.getStarred(), snapshot);
  assert.deepEqual(state.exportBundle().starred, existing);
  assert.equal(state.isStarred("new"), false);
  assert.equal(state.isStarred("saved-499"), true);
});

test("a reader can remove a bookmark from a full list and use the freed slot", async () => {
  const existing = savedBookmarks(500);
  const { state } = await reader(existing);
  assert.equal(state.toggleStar(existing[0]!), false);
  assert.equal(state.getStarred().length, 499);
  assert.equal(state.toggleStar(savedBookmark("new")), true);
  assert.equal(state.getStarred().length, 500);
  assert.equal(state.isStarred("saved-0"), false);
  assert.equal(state.isStarred("saved-499"), true);
  assert.equal(state.removeStar("saved-1"), true);
  assert.equal(state.getStarred().length, 499);
  assert.equal(state.toggleStar(savedBookmark("replacement")), true);
  assert.equal(state.getStarred().length, 500);
  assert.equal(state.isStarred("saved-499"), true);
});

test("import at capacity reports skipped additions and preserves existing bookmark contents", async () => {
  const existing = savedBookmarks(500);
  const { state } = await reader(existing);
  const report = state.importBundle(JSON.stringify({ version: 1, starred: [savedBookmark("incoming"), { ...existing[0], title: "Replacement title" }] }));
  assert.equal(report.starredAdded, 0);
  assert.equal(report.starredSkipped, 1);
  assert.deepEqual(state.getStarred(), existing);
  assert.equal(state.isStarred("incoming"), false);
});

test("an import fills only the remaining slot and the direct toggle respects the resulting limit", async () => {
  const existing = savedBookmarks(499);
  const { state, values, writes } = await reader(existing);
  const report = state.importBundle(JSON.stringify({ version: 1, starred: [savedBookmark("first"), savedBookmark("second")] }));
  assert.equal(report.starredAdded, 1);
  assert.equal(report.starredSkipped, 1);
  assert.equal(state.getStarred().length, 500);
  assert.equal(state.isStarred("first"), true);
  assert.equal(state.isStarred("second"), false);
  assert.deepEqual(state.getStarred().filter(item => item.id !== "first"), existing);
  const before = values.get(state.KEYS.starred);
  const beforeWrites = writes.length;
  assert.equal(state.toggleStar(savedBookmark("new")), "limit");
  assert.equal(values.get(state.KEYS.starred), before);
  assert.equal(writes.length, beforeWrites);
});

test("import normalizes invalid bookmark dates before persisting without dropping bookmarks", async () => {
  const { state, values } = await reader();
  const before = Date.now();
  const result = state.importBundle(JSON.stringify({ version: 1, starred: invalidDates.map((value, i) => ({
    id: `item-${i}`, title: `Title ${i}`, savedAt: value, publishedAt: value,
  })) }));
  assert.equal(result.starredAdded, invalidDates.length);
  const saved = JSON.parse(values.get(state.KEYS.starred)!);
  assert.equal(saved.length, invalidDates.length);
  for (const item of saved) {
    assert.equal(item.publishedAt, null);
    assert.ok(Date.parse(item.savedAt) >= before && Date.parse(item.savedAt) <= Date.now());
    assert.doesNotThrow(() => displayDate(item.savedAt));
  }
});

test("existing invalid dates are readable, exportable and removable after reopening the page", async () => {
  const { state } = await reader([{ id: "old", title: "Keep this bookmark", savedAt: "broken", publishedAt: "broken" }]);
  const stars = state.getStarred();
  assert.equal(stars.length, 1);
  assert.equal(stars[0]!.title, "Keep this bookmark");
  assert.equal(stars[0]!.publishedAt, null);
  assert.doesNotThrow(() => displayDate(stars[0]!.savedAt));
  assert.strictEqual(state.getStarred(), stars, "normalization preserves stable React snapshots");
  assert.deepEqual(state.exportBundle().starred, stars);
  state.removeStar("old");
  assert.deepEqual(state.getStarred(), []);
});

test("valid dates and existing bookmarks survive import unchanged", async () => {
  const item = { id: "valid", title: "Original title", savedAt: "2026-09-29T08:30:00+08:00", publishedAt: "2026-09-28T23:00:00Z" };
  const { state } = await reader([item]);
  const result = state.importBundle(JSON.stringify({ version: 1, starred: [{ ...item, title: "Replacement", savedAt: "broken" }] }));
  assert.equal(result.starredAdded, 0);
  const [saved] = state.getStarred();
  assert.equal(saved!.title, item.title);
  assert.equal(saved!.savedAt, item.savedAt);
  assert.equal(saved!.publishedAt, item.publishedAt);
});

test("direct bookmarks retain safe clock snapshots and export them without changing local data version", async () => {
  const {state}=await reader();
  const time={date:"2026-10-01",time:"09:35",precision:"time" as const};
  state.toggleStar({id:"clock",title:"Source record",summary:null,sourceName:"Source",publishedAt:"2026-10-01T01:35:00Z",publicationTime:time,score:null,aiSelected:false});
  assert.deepEqual(state.getStarred()[0]!.publicationTime,time);
  const bundle=state.exportBundle();
  assert.equal(bundle.version,1); assert.equal(state.KEYS.starred,"aihot-starred-items");
  assert.deepEqual(bundle.starred[0]!.publicationTime,time);
});

test("legacy dates retain their uncertainty on export and sort below a known save time", async () => {
  const legacy = { ...savedBookmark("old"), savedAt: "not-a-date" };
  const { state, values, writes } = await reader([legacy]);
  const first = state.exportBundle();
  assert.equal(first.starred[0]?.savedAtUnknown, true);
  assert.deepEqual(writes, []);
  const fromFile = JSON.stringify(first);
  const { state: restored } = await reader([savedBookmark("known")]);
  const result = restored.importBundle(fromFile);
  assert.equal(result.starredAdded, 1);
  const saved = restored.exportBundle().starred;
  assert.deepEqual(saved.map(item => item.id), ["known", "old"]);
  assert.equal(saved[0]?.savedAtUnknown, undefined);
  assert.equal(saved[1]?.savedAtUnknown, true);
  assert.equal(saved[1]?.savedAt, first.starred[0]?.savedAt);
  assert.deepEqual(JSON.parse(values.get(state.KEYS.starred)!), [legacy]);
});

test("missing or unreadable save dates never become confirmed times after re-import", async () => {
  const { state } = await reader();
  const items = [...invalidDates, undefined].map((savedAt,i) => ({ ...savedBookmark("bad-"+i), savedAt }));
  const added = state.importBundle(JSON.stringify({version: 1, starred: [...items,savedBookmark("valid")]}));
  assert.equal(added.starredAdded, items.length+1);
  const saved = state.exportBundle().starred;
  assert.deepEqual(saved.map(x=>x.id), ["valid", ...items.map(x=>x.id)]);
  for (const item of saved.slice(1)) {
    assert.equal(item.savedAtUnknown, true);
    assert.ok(Number.isFinite(Date.parse(item.savedAt)));
  }
  const second = await reader();
  second.state.importBundle(state.backupParts({ version: 1, theme: "auto", read: [], starred: saved }).parts[0]!);
  assert.deepEqual(second.state.exportBundle().starred, saved);
});

test("a blank bookmark keeps its ID and receives only its missing title from a later backup", async () => {
  const empty = { ...savedBookmark("untitled"), title: " \n ", summary: "Keep this" };
  const good = savedBookmark("visible");
  const {state,writes} = await reader([empty, good]);
  const file=JSON.stringify({version:1, starred:[{ ...empty, title:"  ", summary: null },{ ...empty, title:"Recovered", summary:null, savedAt:"bad" },{...good, title:"Not mine"}]});
  const first = await state.restoreReading(file);
  assert.equal(first.starredAdded, 0);
  assert.equal(first.titlesRestored, 1);
  assert.deepEqual(state.getStarred(), [{...empty,title:"Recovered"}, good]);
  assert.equal((await state.restoreReading(file)).titlesRestored, 0);
  assert.deepEqual(writes, [state.KEYS.starred]);
});

test("same-file duplicate supplies a missing title without replacing metadata or consuming two slots", async () => {
  const {state} = await reader(savedBookmarks(499));
  const item = {...savedBookmark("last"), title:"\u200b\u200f"};
  const file=JSON.stringify({version:1,starred:[item,{...item,title:"First valid",savedAt:"bad"},{...item,title:"Other"}]});
  const result=state.importBundle(file);
  assert.equal(result.starredAdded,1);
  assert.equal(result.starredSkipped,0);
  assert.deepEqual(state.getStarred().find(s=>s.id==="last"),{...item,title:"First valid"});
  assert.equal(state.getStarred().length,500);
});

test("untitled records stay removable and get a label without changes to stored data", async () => {
  const empty = {...savedBookmark("unlabelled"),title:" \u200b "};
  const {state,writes} = await reader([empty]);
  assert.match(state.bookmarkTitle(empty), /unlabelled/);
  assert.equal(state.bookmarkTitle({...empty,title:"有效标题"}),"有效标题");
  assert.deepEqual(state.exportBundle().starred,[empty]);
  assert.deepEqual(writes,[]);
  assert.equal(state.removeStar(empty.id),true);
});


test("repairing a full list never writes partial data or mutates an existing snapshot when storage refuses a write", async () => {
  const stars = savedBookmarks(500);
  stars[499]!.title = "  ";
  const {state, values} = await reader(stars);
  const snapshot = state.getStarred();
  const original = values.get(state.KEYS.starred);
  const storage = window.localStorage;
  const save = storage.setItem;
  storage.setItem = () => { throw new Error("full"); };
  const file = JSON.stringify({version:1, starred:[savedBookmark("saved-499")], read:["read"], theme:"dark"});
  try {
    await assert.rejects(state.restoreReading(file), /没有导入任何内容/);
    assert.strictEqual(state.getStarred(), snapshot);
    assert.equal(snapshot[499]?.title, "  ");
    assert.equal(values.get(state.KEYS.starred), original);
    assert.equal(values.has(state.KEYS.read), false);
    assert.equal(values.has(state.KEYS.theme), false);
  } finally { storage.setItem = save; }
  const result = await state.restoreReading(file);
  assert.equal(result.starredAdded, 0);
  assert.equal(result.titlesRestored, 1);
  assert.equal(state.getStarred().length, 500);
  assert.equal(state.getStarred()[499]?.title, "Saved saved-499");
  assert.equal((await state.restoreReading(file)).titlesRestored, 0);
});

test("only explicit calendar instants are ranked when a publication date is tied", async () => {
  const times = ["2026-01-09T12:00:00", "2026-02-30T09:00:00Z", "2026-01-08", "2026-01-08T09:00:00+08:00", "2026-01-08T01:30:00Z"];
  const {state} = await reader(times.map((savedAt,i)=>({...savedBookmark(String(i)),savedAt,publishedDate:"2026-01-07"})));
  const ordered = state.getStarred().slice().sort(state.compareSaved);
  assert.deepEqual(ordered.map(s=>s.id), ["4","3","0","1","2"]);
  assert.deepEqual(ordered.map(s=>!!s.savedAtUnknown),[false,false,true,true,true]);
  assert.equal(ordered[1]?.savedAt,times[3]);
  assert.equal(ordered[1]?.publishedDate,"2026-01-07");
});

test("unknown times survive an older v1 writer that retains only original fields", async () => {
  const known = { ...savedBookmark("known"), savedAt: "2026-01-09T12:00:00+08:00" };
  const marked = { ...savedBookmark("marked"), savedAtUnknown: true };
  const { state } = await reader([{ ...savedBookmark("missing"), savedAt: null }, marked, known]);
  const items = state.exportBundle().starred;
  const previous = items.map(({ savedAtUnknown: ignored, ...row }) => row);
  const newer = await reader(previous);
  const restored = newer.state.exportBundle().starred;
  assert.deepEqual(restored.map(s => !!s.savedAtUnknown), [true, true, false]);
  assert.equal(restored[2]?.savedAt, known.savedAt);
  assert.equal(Date.parse(restored[1]!.savedAt), Date.parse(marked.savedAt));
  assert.equal(displayDate(restored[1]!.savedAt), displayDate(marked.savedAt));
  assert.deepEqual(restored, items);
  const next = await reader();
  next.state.importBundle(JSON.stringify({ version: 1, starred: previous }));
  assert.deepEqual(next.state.exportBundle().starred, [known, ...items.slice(0, 2)]);
});

test("removing and re-saving a bookmark records a known instant again", async () => {
  const { state } = await reader([{ ...savedBookmark("same"), savedAt: "invalid" }]);
  const old = state.getStarred()[0]!;
  assert.equal(old.savedAtUnknown, true);
  assert(state.removeStar("same"));
  assert.equal(state.toggleStar(old, true), true);
  const saved = state.getStarred()[0]!;
  assert.equal(saved.savedAtUnknown, undefined);
  assert.match(saved.savedAt, /^\d{4}-/);
});

test("imported clock declarations are downgraded while unknown and invalid precision never become source clocks", async () => {
  const {state}=await reader();
  const records=[
    {id:"declared",publicationTime:{date:"2026-10-01",time:"09:35",precision:"time",privateEvidence:"PRIVATE"}},
    {id:"unknown",publicationTime:{date:null,time:null,precision:"unknown"}},
    {id:"false-unknown",publicationTime:{date:"2026-10-01",time:"09:35",precision:"unknown"}},
    {id:"bad-clock",publicationTime:{date:"2026-10-01",time:"25:35",precision:"time"}},
    {id:"bad-day",publicationTime:{date:"2026-02-30",time:"09:35",precision:"time"}},
  ].map(v=>({...v,title:v.id,savedAt:"2026-10-02T12:00:00Z",publishedAt:"2026-10-01T01:35:00Z"}));
  const report=state.importBundle(JSON.stringify({version:1,starred:records}));
  assert.equal(report.starredAdded,5);
  const saved=state.getStarred();
  assert.deepEqual(saved.find(v=>v.id==="declared")!.publicationTime,{date:"2026-10-01",time:null,precision:"day"});
  assert.deepEqual(saved.find(v=>v.id==="unknown")!.publicationTime,{date:null,time:null,precision:"unknown"});
  for(const id of ["false-unknown","bad-clock","bad-day"]) assert.equal(saved.find(v=>v.id===id)!.publicationTime,undefined);
  assert.doesNotMatch(JSON.stringify(state.exportBundle()),/PRIVATE|privateEvidence/);
});

test("a remounted document restores saved themes without changing the initial theme or writing to storage", async () => {
  const { state, values, writes } = await reader();
  for (const [stored, expected] of [["dark", "dark"], ['"light"', "light"], ['"dark"', "dark"], ["light", "light"]] as const) {
    values.set(state.KEYS.theme, stored);
    const element = { dataset: {} as DOMStringMap };
    state.restoreDocumentTheme(element);
    assert.equal(element.dataset.theme, expected);
  }
  const active = { dataset: { theme: "dark" } };
  state.restoreDocumentTheme(null);
  state.restoreDocumentTheme(active);
  assert.equal(active.dataset.theme, "dark");
  assert.deepEqual(writes, []);
});

test("boot and error recovery agree on the system theme even when local storage is inaccessible", async () => {
  const { state, values, writes } = await reader();
  const { runInNewContext } = await import("node:vm");
  values.set(state.KEYS.theme, "invalid");
  for (const blocked of [false, true]) {
    if (blocked) Object.defineProperty(window.localStorage, "getItem", { value() { throw new Error("unavailable"); } });
    for (const dark of [true, false]) {
      Object.assign(window, { matchMedia: () => ({ matches: dark }) });
      let initial = "";
      runInNewContext(state.THEME_BOOT_SCRIPT, { window, document: { documentElement: { setAttribute: (name: string, value: string) => {
        assert.equal(name, "data-theme");
        initial = value;
      } } }, localStorage: window.localStorage });
      const element = { dataset: {} as DOMStringMap };
      state.restoreDocumentTheme(element);
      assert.equal(initial, dark ? "dark" : "light");
      assert.equal(element.dataset.theme, initial);
    }
  }
  assert.deepEqual(writes, []);
});
