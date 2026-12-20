import assert from "node:assert/strict";
import { after, test } from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { parseHTML } from "linkedom";
import { transformSync } from "rolldown/utils";

// Mount the actual editor and ReasonDialog. Skip transitions so closing is synchronous.
const { window, document } = parseHTML("<html><body><main></main></body></html>");
// React checks input event support when react-dom loads.
Object.defineProperty(document, "oninput", { value: null, configurable: true });
Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
after(() => { for (const key of ["window", "document", "IS_REACT_ACT_ENVIRONMENT"]) Reflect.deleteProperty(globalThis, key); });
const animation = "data:text/javascript," + encodeURIComponent(
  "export function AnimatePresence({children}) {return children} export const motion={div:'div',form:'form'}",
);
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "./toast" || specifier === "../../features/admin/toast") {
      return { shortCircuit: true, url: "data:text/javascript,export function toast(){}" };
    }
    if (specifier === "motion/react") return { shortCircuit: true, url: animation };
    if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
      const url = new URL(specifier, context.parentURL);
      if (!/\.(?:tsx?|m?js|json)$/.test(url.pathname)) for (const suffix of [".ts", ".tsx"]) {
        const candidate = new URL(url.href + suffix);
        if (existsSync(candidate)) return nextResolve(candidate.href, context);
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "export default {};", shortCircuit: true };
    if (url.startsWith("file:") && url.endsWith(".tsx")) {
      const result = transformSync(fileURLToPath(url), readFileSync(new URL(url), "utf8"), { jsx: { runtime: "automatic" }, tsconfig: false });
      if (result.errors.length) throw new AggregateError(result.errors, "Could not render the TSX component");
      return { format: "module", source: result.code, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
after(() => hooks.deregister());

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { createMemoryRouter, RouterProvider, useLoaderData } = await import("react-router");
const { default: ContentItem } = await import("../app/routes/admin/content-item.tsx");

function data(id: string, version: number, storyId = 7) {
  return {
    article: { id, title: id, url: "/item", source_id: "test" },
    publication: { title: id, visibility: "public", indexable: version === 2 },
    override: { version, fields: version === 2 ? { summary: "newer summary" } : {} },
    discoveries: [], revisions: [], analyses: [], ledger: [], membership: [{ story_id: storyId, fact_id: 3 }], decisions: [], deliveries: [], history: [],
  };
}

test("content editor retains the audit reason through field edits and isolates drafts by article", async () => {
  let article = data("one", 1);
  const router = createMemoryRouter([{
    path: "/",
    loader: () => article,
    Component: () => createElement(ContentItem, { loaderData: useLoaderData() } as unknown as Parameters<typeof ContentItem>[0]),
  }], { hydrationData: { loaderData: { "0": article } } });
  const root = createRoot(document.querySelector("main")!);
  const click = async (label: string) => {
    const button = Array.from(document.querySelectorAll("button")).find(b => b.textContent === label);
    assert.ok(button, label);
    await act(() => button.click());
  };
  const reason = () => document.querySelector<HTMLTextAreaElement>('textarea[placeholder="为什么做这个改动"]')!;
  const enter = async (el: HTMLTextAreaElement | HTMLInputElement, value: string) => {
    // LinkeDOM leaves the type empty for an input without an explicit type.
    if (el instanceof window.HTMLInputElement && !el.type) el.type = "text";
    // Use the native setter to simulate a user edit rather than a React-controlled assignment.
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
    await act(() => { el.dispatchEvent(new window.Event("input", { bubbles: true })); });
  };
  const submit = async () => {
    await act(async () => {
      document.querySelector("form[role=dialog]")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    });
  };
  const realFetch = globalThis.fetch;
  const commands: Array<{ path: string; body: Record<string, unknown> }> = [];
  const slow = Promise.withResolvers<Response>();
  globalThis.fetch = async (path, init) => {
    commands.push({ path: String(path), body: JSON.parse(String(init?.body)) });
    if (commands.length === 1) return new Response("{}", { status: 409 });
    return commands.length === 2 ? slow.promise : new Response("{}");
  };
  try {
    await act(() => root.render(createElement(RouterProvider, { router })));
    await click("人工修正");
    await enter(reason(), "source verified");
    assert.equal(document.querySelector<HTMLButtonElement>('form[role=dialog] button[type=submit]')!.disabled, false, "initial reason must be recognized");
    await enter(document.querySelector<HTMLInputElement>('input[placeholder="one"]')!, "corrected");
    assert.equal(document.querySelector<HTMLInputElement>('input[placeholder="one"]')!.value, "corrected");
    assert.equal(reason().value, "source verified");
    assert.equal(document.querySelector<HTMLButtonElement>('form[role=dialog] button[type=submit]')!.disabled, false);
    article = data("one", 2);
    await act(async () => { await router.revalidate(); });
    assert.equal(reason().value, "source verified");
    await submit();
    assert.deepEqual(commands, [{
      path: "/api/admin/content/one/override",
      body: { version: 1, fields: { title: "corrected" }, clear: [], reason: "source verified" },
    }]);
    assert.equal(reason().value, "source verified", "conflict preserves the draft");
    await click("取消");
    await click("人工修正");
    assert.equal(reason().value, "");
    await enter(reason(), "fresh reason");
    await submit();
    assert.equal(commands[1].body.version, 2);
    await click("取消");
    await click("人工修正");
    await enter(reason(), "later draft");
    await act(async () => { slow.resolve(new Response("{}")); });
    assert.equal(reason().value, "later draft", "a delayed success cannot close a new edit");
    article = data("two", 1);
    await act(async () => { await router.navigate("/?item=two"); });
    assert.ok(!document.querySelector('[role=dialog]'), "previous draft must close");
    await click("人工修正");
    assert.equal(reason().value, "");
    assert.equal(document.querySelector<HTMLInputElement>('input[placeholder="two"]')!.value, "");
    await click("取消");

    await click("标记收录");
    await enter(reason(), "check indexing");
    article = data("two", 2);
    await act(async () => { await router.revalidate(); });
    assert.equal(reason().value, "check indexing");
    await submit();
    assert.equal(commands.length, 2, "indexing direction changed");
    await click("取消");

    await click("移出事件");
    await enter(reason(), "check membership");
    article = data("two", 2, 6);
    await act(async () => { await router.revalidate(); });
    assert.equal(reason().value, "check membership");
    await submit();
    assert.equal(commands.length, 2, "membership changed");
    await click("取消");

    article = data("two", 2);
    await act(async () => { await router.revalidate(); });
    await click("把这个事件并入…");
    const target = () => document.querySelector<HTMLInputElement>('input[placeholder="例如 1234"]')!;
    await enter(reason(), "check grouping");
    for (const bad of ["0", "7", "9007199254740993"]) {
      await enter(target(), bad);
      await submit();
      assert.equal(commands.length, 2);
    }
    await enter(target(), "9");
    assert.equal(reason().value, "check grouping");
    article = data("two", 2, 8);
    await act(async () => { await router.revalidate(); });
    assert.equal(reason().value, "check grouping");
    assert.equal(target().value, "9");
    await submit();
    assert.equal(commands.length, 2, "source event changed");
    await click("取消");
    await click("把这个事件并入…");
    assert.equal(target().value, "");
    await enter(target(), "9");
    await enter(reason(), "new event");
    await submit();
    assert.deepEqual(commands[2], { path: "/api/admin/stories/merge", body: { from: 8, into: 9, reason: "new event" } });

    await click("公开范围");
    await enter(reason(), "scope review");
    article = data("two", 3, 8);
    await act(async () => { await router.revalidate(); });
    assert.equal(reason().value, "scope review");
    await submit();
    assert.deepEqual(commands[3], {
      path: "/api/admin/content/two/visibility",
      body: { version: 2, visibility: "public", reason: "scope review" },
    });
  } finally {
    globalThis.fetch = realFetch;
    await act(() => root.unmount());
    router.dispose();
  }
});
