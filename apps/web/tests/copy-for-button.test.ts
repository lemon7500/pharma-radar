import assert from "node:assert/strict";
import { test } from "node:test";
import { copyForButton } from "../app/lib/copy-for-button.ts";

function setup(t: import("node:test").TestContext, accepted = false) {
  const text = "https://example.test/all?focus=ai-pharma";
  const body = { appendChild(el: unknown) { assert.equal(el, field); } };
  let copies = 0, removals = 0, restores = 0;
  const doc = {
    body, activeElement: null as unknown, hidden: false, hasFocus: () => true,
    createElement(name: string) { assert.equal(name, "textarea"); return field; },
    execCommand(command: string) {
      assert.equal(command, "copy");
      assert.equal(field.value, text);
      assert.equal(field.readOnly, true);
      copies++;
      return true;
    },
  };
  const field = {
    value: "", readOnly: false,
    focus() { doc.activeElement = this; },
    select() {},
    remove() { if (doc.activeElement === this) doc.activeElement = body; removals++; },
  };
  const button = {
    isConnected: true, ownerDocument: doc,
    focus(options: FocusOptions) {
      assert.ok(options.preventScroll);
      restores++;
      doc.activeElement = this;
    },
  };
  doc.activeElement = button;
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  let requested = "";
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {
    clipboard: { async writeText(value: string) { requested = value; if (!accepted) throw Error("denied"); } },
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "navigator", original);
    else Reflect.deleteProperty(globalThis, "navigator");
  });
  return {
    doc, button, field,
    start: () => copyForButton(button as unknown as HTMLButtonElement, text),
    counts() { assert.equal(requested, text); return [copies, removals, restores]; },
  };
}

test("clipboard success leaves keyboard focus and selection alone", async t => {
  const a = setup(t, true);
  assert.equal(await a.start(), true);
  assert.deepEqual(a.counts(), [0, 0, 0]);
  assert.equal(a.doc.activeElement, a.button);
});

test("legacy copy restores the initiating keyboard button without scrolling", async t => {
  const a = setup(t);
  assert.equal(await a.start(), true);
  assert.deepEqual(a.counts(), [1, 1, 1]);
  assert.equal(a.doc.activeElement, a.button);
});

for (const change of ["tab", "unmount", "hidden", "window", "another field already active"]) {
  test("a denied clipboard write skips selection after " + change, async t => {
    const a = setup(t);
    const other = {};
    if (change === "another field already active") a.doc.activeElement = other;
    const copying = a.start();
    if (change === "tab") a.doc.activeElement = other;
    if (change === "unmount") a.button.isConnected = false;
    if (change === "window") a.doc.hasFocus = () => false;
    if (change === "hidden") a.doc.hidden = true;
    assert.equal(await copying, false);
    assert.deepEqual(a.counts(), [0, 0, 0]);
  });
}

for (const failure of ["false", "exception", "focus moved during copy"]) {
  test("legacy copy cleans up on " + failure, async t => {
    const a = setup(t);
    const other = {};
    const moved = failure === "focus moved during copy";
    a.doc.execCommand = () => {
      if (moved) a.doc.activeElement = other;
      if (failure === "exception") throw Error("unavailable");
      return false;
    };
    assert.equal(await a.start(), false);
    assert.deepEqual(a.counts(), [0, 1, moved ? 0 : 1]);
    assert.equal(a.doc.activeElement, moved ? other : a.button);
  });
}

test("pointer activation from the body does not force focus to the button", async t => {
  const a = setup(t);
  a.doc.activeElement = a.doc.body;
  assert.equal(await a.start(), true);
  assert.deepEqual(a.counts(), [1, 1, 0]);
  assert.equal(a.doc.activeElement, a.doc.body);
});

for (const step of ["focus", "select"] as const) {
  test("focus redirected during " + step + " cannot copy unrelated text", async t => {
    const a = setup(t);
    const other = {};
    a.field[step] = () => { a.doc.activeElement = other; };
    assert.equal(await a.start(), false);
    assert.deepEqual(a.counts(), [0, 1, 0]);
    assert.equal(a.doc.activeElement, other);
  });
}
