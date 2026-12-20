import assert from "node:assert/strict";
import { test } from "node:test";
import { anchorCorrection, libraryPanels, followOpening, focusVisibleTitle, openingFromList } from "../app/lib/library-return-focus.ts";

const list = { key: "page", pathname: "/all", search: "?area=mechanisms&page=2", hash: "" };
const item = "/items/example-11";
const detail = { key: "detail", pathname: item, search: "", hash: "" };
const feedback = { key: "form", pathname: "/feedback", search: "?item=example-11", hash: "" };

test("returning from a keyboard visit through feedback restores the original result entry", () => {
  const open = { list, item };
  assert.equal(followOpening(open, detail, false), "keep");
  assert.equal(followOpening(open, feedback, false), "keep");
  assert.equal(followOpening(open, detail, true), "keep");
  assert.equal(followOpening(open, list, true), "restore");
});

test("unrelated entries, different pages, anchors and uncommitted visits never restore", () => {
  const open = { list, item, detailKey: detail.key };
  assert.equal(followOpening({ list, item }, list, true), "forget");
  assert.equal(followOpening({ list, item }, detail, true), "forget");
  assert.equal(followOpening(open, list, false), "forget");
  for (const entry of [
    { ...list, key: "other" }, { ...list, search: "?page=3" }, { ...list, hash: "#main" },
    { ...detail, key: "other" }, { ...detail, pathname: "/items/example-12" },
    { ...feedback, search: "?item=example-12" }, { ...list, pathname: "/starred" },
  ]) assert.equal(followOpening(open, entry, true), "forget");
});

test("only a focused plain title activation in the library arms focus restoration", () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "Element");
  class Target {
    ownerDocument = { activeElement: this as Target | null };
    target = "";
    pathname = item;
    closest(selector: string) { return selector === ".library-results .research-record h3 a" ? this : null; }
    hasAttribute() { return false; }
    getAttribute() { return this.pathname; }
  }
  Object.defineProperty(globalThis, "Element", { configurable: true, value: Target });
  try {
    const target = new Target();
    const event = (extra = {}) => ({ target, detail: 0, button: 0, ...extra } as unknown as Parameters<typeof openingFromList>[0]);
    assert.deepEqual(openingFromList(event(), list), { list, item, keyboard: true });
    for (const change of [
      { detail: 1 }, { button: 1 }, { metaKey: true }, { ctrlKey: true }, { shiftKey: true },
      { altKey: true }, { defaultPrevented: true }, { target: null },
    ]) assert.equal(openingFromList(event(change), list), null);
    assert.equal(openingFromList(event(), { ...list, hash: "#result" }), null);
    assert.equal(openingFromList(event(), { ...list, pathname: "/starred" }), null);
    target.target = "_blank";
    assert.equal(openingFromList(event(), list), null);
    target.target = "";
    target.pathname = "/feedback";
    assert.equal(openingFromList(event(), list), null);
    target.pathname = item;
    target.ownerDocument.activeElement = null;
    assert.equal(openingFromList(event(), list), null);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "Element", descriptor);
    else Reflect.deleteProperty(globalThis, "Element");
  }
});

test("focus only an exposed match, preserve user focus and never request a scroll", () => {
  const calls: FocusOptions[] = [];
  const body = {};
  let busy = false, hit = false, present = true;
  const title = {
    pathname: item, closest: () => busy, contains: () => hit,
    getClientRects: () => present ? [{ left: 40, top: 70, width: 30, height: 18 }] : [],
    focus(options: FocusOptions) { calls.push(options); },
  };
  const doc = {
    body, activeElement: body, querySelectorAll: () => [title],
    elementFromPoint(x: number, y: number) { assert.deepEqual([x, y], [55, 79]); return null; },
  };
  const focus = (path = item) => focusVisibleTitle(path, doc as unknown as Document);
  focus();
  hit = true;
  focus("/items/other");
  busy = true;
  focus();
  busy = false;
  present = false;
  focus();
  present = true;
  doc.activeElement = {};
  focus();
  assert.deepEqual(calls, []);
  doc.activeElement = body;
  focus();
  assert.deepEqual(calls, [{ preventScroll: true }]);
});

function wrappedTitle(hitLine: number | null) {
  const calls: FocusOptions[] = [];
  const probes: number[] = [];
  const body = {}, cover = {};
  const title = {
    pathname: item, closest: () => null,
    getClientRects: () => [
      { left: 10, top: -22, width: 100, height: 20 },
      { left: 10, top: 2, width: 80, height: 20 },
      { left: 10, top: 26, width: 60, height: 20 },
    ],
    contains: (node: unknown) => node === title,
    focus(options: FocusOptions) { calls.push(options); },
  };
  const doc = {
    body, activeElement: body, querySelectorAll: () => [title],
    elementFromPoint(x: number, y: number) {
      probes.push(x, y);
      if (y < 0) return null;
      return y === hitLine ? title : cover;
    },
  };
  focusVisibleTitle(item, doc as unknown as Document);
  return { calls, probes };
}

test("a visible second line restores focus once without scrolling when line one is clipped", () => {
  const { calls, probes } = wrappedTitle(12);
  assert.deepEqual(probes, [60, -12, 50, 12]);
  assert.deepEqual(calls, [{ preventScroll: true }]);
});

test("a wrapped title with all lines clipped or covered never receives focus", () => {
  const { calls, probes } = wrappedTitle(null);
  assert.deepEqual(probes, [60, -12, 50, 12, 40, 36]);
  assert.deepEqual(calls, []);
});

function makePage(ids: string[], wide: boolean) {
  const filter = { open: wide }, dates = { open: true };
  const rows = ids.map(itemId => {
    const info = { open: false };
    return { info, dataset: { itemId }, querySelector: () => info };
  });
  const page = {
    querySelector: (selector: string) => selector === ".facet-disclosure" ? filter : dates,
    querySelectorAll: () => rows,
  } as unknown as HTMLElement;
  return { filter, dates, rows, panels: libraryPanels(page, wide)! };
}

test("library return reads the final panel choices and follows record IDs across a reorder", () => {
  const old = makePage(["one", "two", "three"], false);
  old.filter.open = true;
  old.dates.open = false;
  old.rows[0].info.open = true;
  old.rows[2].info.open = true;
  const state = old.panels.read();
  old.rows[0].info.open = false;
  const next = makePage(["two", "one", "four"], false);
  next.rows[0].info.open = true;
  next.panels.restore(state);
  assert.equal(next.filter.open, true);
  assert.equal(next.dates.open, false);
  assert.deepEqual(next.rows.map(row => row.info.open), [false, true, false]);
});

test("a different breakpoint keeps its own filter default on return", () => {
  for (const wide of [false, true]) {
    const old = makePage([], wide);
    old.dates.open = false;
    const next = makePage([], !wide);
    // A same-route POP may reuse a disclosure manually toggled on the next page.
    next.filter.open = wide;
    next.panels.restore(old.panels.read());
    assert.equal(next.filter.open, !wide);
    assert.equal(next.dates.open, false);
  }
});

test("an absent filter panel cannot override another route", () => {
  assert.equal(libraryPanels({ querySelector: () => null } as unknown as HTMLElement, false), undefined);
});

test("a list anchor follows the title when fonts change line wraps above it", () => {
  const saved = { width: 820, height: 1060, y: 2977, top: 488 };
  assert.equal(anchorCorrection(saved, { ...saved, top: 390 }), -98);
  assert.equal(anchorCorrection(saved, { ...saved, top: 514 }), 26);
  assert.equal(anchorCorrection(saved, { ...saved, top: 486 }), 0);
});

test("user scroll, a different viewport and large list changes take precedence over reflow", () => {
  const saved = { width: 820, height: 1060, y: 2977, top: 488 };
  for (const override of [{ y: 3050 }, { width: 390 }, { height: 1030 }, { top: 1170 }]) {
    assert.equal(anchorCorrection(saved, { ...saved, top: 390, ...override }), 0);
  }
});

test("a pointer can anchor an unsettled title without moving keyboard focus", () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "Element");
  class Link {
    ownerDocument = {
      activeElement: null as Link | null,
      fonts: { status: "loading" },
      defaultView: { innerWidth: 820, innerHeight: 1060, scrollY: 2977 },
    };
    pathname = item;
    closest() { return this; }
    hasAttribute() { return false; }
    getAttribute() { return item; }
    getBoundingClientRect() { return { top: 488, bottom: 510 }; }
  }
  Object.defineProperty(globalThis, "Element", { configurable: true, value: Link });
  try {
    const target = new Link();
    const activate = (detail = 1) => openingFromList({ target, detail, button: 0 } as unknown as Parameters<typeof openingFromList>[0], list);
    const anchor = { top: 488, width: 820, height: 1060, y: 2977 };
    assert.deepEqual(activate(), { list, item, keyboard: false, anchor });
    target.ownerDocument.activeElement = target;
    assert.deepEqual(activate(0), { list, item, keyboard: true, anchor });
    target.ownerDocument.fonts.status = "loaded";
    assert.equal(activate(), null);
    assert.deepEqual(activate(0), { list, item, keyboard: true });
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "Element", descriptor);
    else Reflect.deleteProperty(globalThis, "Element");
  }
});

test("native anchoring may already account for part of a late font shift", () => {
  const saved = { width: 820, height: 1060, y: 2977, top: 488 };
  const partial = { ...saved, y: 2928, top: 439 };
  assert.equal(anchorCorrection(saved, partial), 0);
  assert.equal(anchorCorrection(saved, partial, true), -49);
  assert.equal(anchorCorrection(saved, { ...saved, y: 3020, top: 519 }, true), 31);
  assert.equal(anchorCorrection(saved, { ...saved, y: 3020, top: 445 }, true), 0);
  assert.equal(anchorCorrection(saved, { ...saved, y: 2879 }, true), 0);
  assert.equal(anchorCorrection(saved, { ...saved, y: 2577, top: 288 }, true), 0);
});
