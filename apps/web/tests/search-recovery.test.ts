import assert from "node:assert/strict";
import { after, test } from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import "react-dom";
import "react/jsx-runtime";
import { createMemoryRouter, MemoryRouter, Outlet, RouterProvider, useLoaderData } from "react-router";
import { transformSync } from "rolldown/utils";
import { FACET_GROUPS } from "@aihot/contracts/research";
import type { PoolResponse } from "@aihot/contracts/site";
import { libraryBusyHref, librarySearchFields, librarySearchHref, safeLibraryRetryHref } from "../app/lib/library-search.ts";

// Exercise the real loader and views with controlled local data; no service or network calls.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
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
const { loader, default: AllPage, SearchBusy } = await import("../app/routes/all.tsx");
const { PageLoadError, currentPageRetryHref, restoreRetryAnchor, timelineRetryHash } = await import("../app/components/ui/PageLoadError.tsx");
const { default: FeedbackAdmin } = await import("../app/routes/admin/feedback.tsx");
const { ErrorBoundary } = await import("../app/root.tsx");

const pool = (q: string): PoolResponse => ({
  filters: { channel: "all", category: null, tag: null, topic: null, q, tab: "time", sort: "newest" },
  items: [], page: 1, pageCount: 1, total: 0, todayCount: 0, freshness: "fresh", generatedAt: "2026-10-11T00:00:00Z",
});
const render = (router: ReturnType<typeof createMemoryRouter>) => renderToStaticMarkup(createElement(RouterProvider, { router }));
function idle(router: ReturnType<typeof createMemoryRouter>): Promise<void> {
  if (router.state.initialized && router.state.navigation.state === "idle") return Promise.resolve();
  return new Promise(resolve => { const unsubscribe = router.subscribe(state => { if (state.initialized && state.navigation.state === "idle") { unsubscribe(); resolve(); } }); });
}

test("library revisit links keep only committed search fields on both topics, including empty results", async () => {
  for (const focus of ["tcm-natural-products", "ai-pharma"]) {
    const fields = { focus, q: "研究 A+B", area: "mechanisms", from: "2026-01-02", to: "2026-12-10", view: "selected", sort: "oldest", page: "2" };
    const path = "/all?" + new URLSearchParams(fields) + "&q=ignored&cursor=old&search=1&utm_medium=test&returnTo=other#private";
    const html = await renderReaderPage(path, AllPage, { data: { ...pool(fields.q), total: 31, page: 2, pageCount: 2 } });
    assertLibraryLink(html, "打开检索链接", fields);
    assert.ok(html.includes('aria-label="复制检索链接"'));
    assert.ok(html.includes("已提交的关键词"));
  }
  const html = await renderReaderPage("/all?q=new", AllPage, { data: pool("new") });
  assertLibraryLink(html, "打开检索链接", { q: "new" });
  const empty = await renderReaderPage("/all?q=new&page=3#private", AllPage, { data: { ...pool("new"), page: 3 } });
  assertLibraryLink(empty, "打开检索链接", { q: "new" });
});

test("pending requests and out-of-range pages cannot share obsolete results", async () => {
  const pending = await inFlight("/all?q=old", "/all?q=new", AllPage, { data: pool("old") });
  const stale = await renderReaderPage("/all?q=old&page=2", AllPage, { data: { ...pool("old"), total: 2, page: 2 } });
  for (const html of [pending, stale]) {
    assert.ok(!html.includes("复制检索链接"));
    assert.ok(!html.includes("打开检索链接"));
  }
});

test("topic links reach the right RSS cards without carrying filters or promising a custom feed", async () => {
  const { default: Topic } = await import("../app/routes/topic.tsx");
  const agent = await import("../app/routes/agent.tsx");
  const original = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ ok: true });
  try {
    const load = (path: string) => agent.loader({ request: new Request("https://local.example" + path) } as Parameters<typeof agent.loader>[0]);
    for (const [slug, category] of [["tcm-natural-products", "tcm"], ["ai-pharma", "ai-pharma"], ["legacy", null]] as const) {
      const topic = { slug, name: slug, definition: "", total: 0, indexable: false, related: [] };
      const html = await renderReaderPage("/topics/" + slug + "?area=mechanisms&from=2026-01-01", Topic, {
        data: { topic, items: [], page: 1, pageCount: 1, filteredTotal: 0, area: "mechanisms" },
      });
      const path = "/agent?tab=rss" + (category ? "#rss-" + slug : "");
      assert.ok(html.includes('href="' + path + '"'), slug);
      assert.equal(html.includes("订阅近 7 天分类精选"), !!category);
      if (!category) continue;
      const output = await renderReaderPage(path, agent.default, await load(path));
      const card = output.split('id="rss-' + slug + '"')[1]?.split('id="rss-')[0];
      assert.ok(card?.includes("/feed/category/" + category + ".xml"));
      assert.ok(card?.includes("/feed/full/category/" + category + ".xml"));
      assert.ok(card?.includes('href="/topics/' + slug + '"'));
      assert.ok(output.includes("最近 7 天的精选"));
    }
    assert.equal((await load("/agent?tab=invalid")).tab, "mcp");
    const next = await inFlight("/agent", "/agent?tab=rss", agent.default, await load("/agent"));
    assert.ok(next.includes('id="rss-ai-pharma"'));
    const bad = await inFlight("/agent?tab=rss", "/agent?tab=bad", agent.default, await load("/agent?tab=rss"));
    assert.ok(bad.includes('id="rss-ai-pharma"'));
  } finally { globalThis.fetch = original; }
});

test("shareable retries use the loader's scalar and multi-facet normalization while preserving dates, sorting and paging", () => {
  const params = new URLSearchParams("q=%20CAR-T%20&q=ignored&sort=oldest&page=51&from=2026-01-01&to=2026-10-11&view=selected&tab=relevance&search=1&cursor=stale&returnTo=https://outside.example&channel=invalid");
  for (const group of FACET_GROUPS) {
    const first = group.values[0]!.key, last = group.values.at(-1)!.key;
    params.append(group.param, `${first},bad-value,${last}`);
    params.append(group.param, first);
  }
  const href = librarySearchHref(params);
  const restored = new URL(href, "http://local").searchParams;
  assert.equal(restored.get("q"), "CAR-T");
  assert.equal(restored.get("sort"), "oldest");
  assert.equal(restored.get("page"), "50");
  assert.equal(restored.get("from"), "2026-01-01");
  assert.equal(restored.get("to"), "2026-10-11");
  assert.equal(restored.get("view"), "selected");
  assert.equal(restored.get("tab"), "relevance");
  for (const group of FACET_GROUPS) assert.equal(restored.get(group.param), [...new Set([group.values[0]!.key, group.values.at(-1)!.key])].join(","));
  for (const key of ["search", "cursor", "returnTo", "channel"]) assert.equal(restored.has(key), false);
  assert.deepEqual(librarySearchFields(restored), librarySearchFields(params));
  assert.equal(librarySearchHref(new URLSearchParams("page=-9&q=%20%20")), "/all");
  assert.equal(new URL(librarySearchHref(new URLSearchParams({ q: "x".repeat(201) })), "http://local").searchParams.get("q")!.length, 200);
});

test("busy retry targets reject external, script, encoded and non-library paths", () => {
  for (const target of [null, "", "//outside.example/all?q=x", "https://outside.example/all?q=x", "javascript:alert(1)", "/all/../admin", "/all%2f..%2fadmin", "/all\\..\\admin", "/all-other?q=x", "/all/search-busy?retry=/all", "%2Fall?q=x", "/all?q=x#fragment", " /all?q=x"]) {
    assert.equal(safeLibraryRetryHref(target), "/all", `unsafe target: ${target}`);
  }
  const values = ["//outside.example", "javascript:alert(1)", "#literal", "药学与天然产物"];
  for (const q of values) {
    const href = safeLibraryRetryHref("/all?" + new URLSearchParams({ q, returnTo: "//outside.example" }));
    const url = new URL(href, "http://local");
    assert.equal(url.origin, "http://local"); assert.equal(url.pathname, "/all");
    assert.equal(url.hash, ""); assert.equal(url.searchParams.get("q"), q); assert.equal(url.searchParams.has("returnTo"), false);
  }
});

test("a busy API response redirects to a recovery page whose retry executes the same normalized request", async () => {
  const original = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = async input => { requests.push(String(input)); return requests.length === 1 ? Response.json({ code: "search_busy" }, { status: 503 }) : Response.json(pool("__busy__")); };
  try {
    const params = new URLSearchParams({ q: " __busy__ ", focus: "tcm-natural-products", area: "mechanisms", sort: "oldest", page: "2", from: "2026-01-01", to: "2026-10-11" });
    let recovery = "";
    await assert.rejects(loader({ request: new Request("http://local/all?" + params), params: {}, context: {} } as Parameters<typeof loader>[0]), error => {
      assert.ok(error instanceof Response); assert.equal(error.status, 302);
      recovery = error.headers.get("Location")!; return true;
    });
    assert.equal(new URL(recovery, "http://local").pathname, "/all/search-busy");
    const retry = safeLibraryRetryHref(new URL(recovery, "http://local").searchParams.get("retry"));
    assert.equal(recovery, libraryBusyHref(params));
    const restored = new URL(retry, "http://local").searchParams;
    for (const key of ["focus", "area", "sort", "page", "from", "to"]) assert.equal(restored.get(key), params.get(key));
    assert.equal(restored.get("q"), "__busy__");
    await loader({ request: new Request("http://local" + retry), params: {}, context: {} } as Parameters<typeof loader>[0]);
    assert.equal(requests.length, 2); assert.equal(requests[0], requests[1], "retry preserves the actual API request, not just the label");
    const html = renderToStaticMarkup(createElement(MemoryRouter, { initialEntries: [recovery] }, createElement(SearchBusy)));
    assert.ok(html.includes("按原条件重试")); assert.ok(html.includes("浏览全部资料"));
    assert.ok(html.includes(`href="${retry.replaceAll("&", "&amp;")}"`));
    const hostile = renderToStaticMarkup(createElement(MemoryRouter, { initialEntries: ["/all/search-busy?retry=" + encodeURIComponent("//outside.example/all")] }, createElement(SearchBusy)));
    assert.ok(!hostile.includes("outside.example")); assert.ok(hostile.includes('href="/all"'));
  } finally { globalThis.fetch = original; }
});

test("timeline retries retain publication days, topic filters and pages only where day headings exist", () => {
  const retry = (pathname: string, search: string, hash: string) =>
    currentPageRetryHref(pathname, search, timelineRetryHash({ pathname, search, hash }));
  for (const [path, query] of [["/", "?focus=tcm-natural-products&page=2"], ["/topics/ai-pharma", ""],
    ["/topics/tcm-natural-products/page/3", "?area=mechanisms&from=2024-02-01"]]) {
    for (const hash of ["#day-2024-02-29", "#day-unknown"]) assert.equal(retry(path, query, hash), path + query + hash);
    for (const hash of ["", "#day-2025-02-29", "#day-2026-13-01", "#day-unknown-x", "#day-2026-01-01?x", "#day-%0a", "#main"]) {
      assert.equal(retry(path, query, hash), path + query);
    }
  }
  for (const path of ["/all", "/topics", "/topics/test/edit", "/admin", "/items/test"]) {
    assert.equal(retry(path, "", "#day-unknown"), path);
  }
  assert.equal(retry("/topics/test", "?view=areas", "#day-unknown"), "/topics/test?view=areas");
});

test("failed timeline documents keep a fragment-free SSR fallback and preserve the original query", async () => {
  for (const path of ["/?focus=tcm-natural-products&page=2", "/topics/test/page/2?area=mechanisms"]) {
    const router = createMemoryRouter([{ id: "root", path: "*", ErrorBoundary,
      loader: () => { throw new Response("fixture", { status: 503 }); } }], { initialEntries: [path + "#day-2026-01-05"] });
    try {
      await idle(router);
      const html = render(router);
      assert.match(html, /重新加载此页/);
      assert.ok(html.includes(`href="${path.replaceAll("&", "&amp;")}"`));
      assert.ok(!html.includes("#day-2026-01-05"));
    } finally { router.dispose(); }
  }
});

test("restricted history access cannot interrupt a successfully loaded detail", () => {
  const denied = () => { throw new Error("unavailable"); };
  for (const view of [{ get history() { return denied(); } }, { history: { get state() { return denied(); } } }]) {
    assert.doesNotThrow(() => restoreRetryAnchor(view as unknown as Window));
  }
});

test("fragment recovery runs once after an explicit retry and respects the current history entry", () => {
  for (const mode of ["outside", "seen", "scrolled", "different", "missing", "denied", "ordinary", "invalid"]) {
    const calls: string[] = [];
    const hash = mode === "invalid" ? "#with space" : "#research-citation";
    const entry = { idx: 2, key: "paper", usr: { source: "library" } };
    const history = {
      state: mode === "ordinary" ? entry : { ...entry, retryAnchor: hash },
      replaceState(state: typeof entry) { if (mode === "denied") throw Error("unavailable"); this.state = state; },
    };
    const view = { history, location: { hash: mode === "different" ? "#research-object" : hash },
      scrollY: mode === "scrolled" ? 200 : 0, innerHeight: 840,
      document: { getElementById(id: string) {
        if (mode === "missing") return null;
        return { getBoundingClientRect: () => ({ top: mode === "seen" ? 200 : 1000 }), scrollIntoView: () => calls.push(id) };
      } },
    } as unknown as Window;
    restoreRetryAnchor(view);
    restoreRetryAnchor(view);
    assert.deepEqual(calls, mode === "outside" ? ["research-citation"] : [], mode);
    if (mode !== "denied") assert.deepEqual(history.state, entry);
  }
});

test("short-screen retries correct the error document offset once without overriding new scrolling", () => {
  for (const { previous, y, top, scroll } of [
    { previous: 228, y: 228, top: 3427, scroll: true },
    { previous: 228.5, y: 229, top: -50, scroll: true },
    { previous: 228, y: 0, top: 290, scroll: true },
    { previous: 228, y: 228, top: 10, scroll: false },
    { previous: 228, y: 310, top: 3000, scroll: false },
    { previous: "228", y: 228, top: 3000, scroll: false },
    { previous: -2, y: -2, top: 3000, scroll: false },
    { previous: undefined, y: 228, top: 3000, scroll: false },
  ]) {
    const entry = { idx: 2, key: "day", usr: { source: "topic" } };
    const hash = "#day-2026-12-10", calls: string[] = [];
    const history = { state: { ...entry, retryAnchor: hash, retryScrollY: previous },
      replaceState(state: typeof entry) { Object.assign(this, { state }); } };
    const view = { history, location: { hash }, scrollY: y, innerHeight: 320,
      document: { getElementById: (id: string) => ({
        getBoundingClientRect: () => ({ top }), scrollIntoView: () => calls.push(id),
      }) },
    } as unknown as Window;
    restoreRetryAnchor(view);
    restoreRetryAnchor(view);
    assert.deepEqual(calls, scroll ? ["day-2026-12-10"] : []);
    assert.deepEqual(history.state, entry);
  }
});

test("an item error stays under the library shell, keeps its safe fragment and distinguishes 503 from 404", async () => {
  const itemRoute = await import("../app/routes/item.tsx");
  const href = "/items/test?context=record#research-citation";
  assert.equal(currentPageRetryHref("/items/test", "?context=record", "#research-citation"), href);
  for (const bad of ["//other.test", "#bad\n", "?#test", "#a b"]) {
    assert.equal(currentPageRetryHref("/items/test", "?context=record", bad), "/items/test?context=record");
  }
  assert.equal(currentPageRetryHref("//other.test", "", "#research-citation"), "/");
  for (const status of [503, 404]) {
    const router = createMemoryRouter([{
      id: "shell", Component: () => createElement("main", { id: "retained-shell" }, createElement(Outlet)),
      ErrorBoundary: () => createElement("main", null, "lost shell"),
      children: [{ path: "/items/:id", id: "paper", ErrorBoundary: itemRoute.ErrorBoundary,
        loader: () => { throw new Response("fixture", { status }); } }],
    }], { initialEntries: [href] });
    try {
      await idle(router);
      const html = render(router);
      assert.ok(html.includes("retained-shell"));
      assert.equal(html.includes("重新加载此页"), status === 503);
      assert.equal(html.includes("内容已不再公开"), status === 404);
      if (status === 503) assert.ok(html.includes('href="/items/test?context=record"'));
      assert.ok(!html.includes("fixture"));
      const tags = itemRoute.meta({ error: router.state.errors?.paper, loaderData: undefined } as Parameters<typeof itemRoute.meta>[0]);
      assert.match(JSON.stringify(tags), status === 503 ? /暂时无法加载/ : /内容不存在/);
      assert.match(JSON.stringify(tags), /noindex/);
    } finally { router.dispose(); }
  }
});

test("retrying a failed detail twice keeps the original item and list history keys", async () => {
  const itemRoute = await import("../app/routes/item.tsx");
  let requests = 0;
  const router = createMemoryRouter([
    { path: "/all", Component: () => createElement("p", null, "results") },
    { path: "/items/:id", ErrorBoundary: itemRoute.ErrorBoundary, Component: () => createElement("p", null, "article"),
      loader: () => { if (++requests < 3) throw new Response(null, { status: 503 }); return null; } },
  ], { initialEntries: ["/all?q=study&focus=ai-pharma&page=2"] });
  try {
    const list = router.state.location;
    await router.navigate("/items/example");
    const detail = router.state.location;
    assert.match(render(router), /重新加载此页/);
    await router.revalidate();
    assert.match(render(router), /重新加载此页/);
    assert.equal(router.state.location.key, detail.key);
    await router.revalidate();
    assert.match(render(router), /article/);
    assert.equal(router.state.location.key, detail.key);
    assert.equal(requests, 3);
    await router.navigate(-1);
    assert.deepEqual(router.state.location, list);
  } finally { router.dispose(); }
});

test("pending pagination keeps the old page's inert footprint without pushing results down", async () => {
  const item = { id: "study", title: "Study", source: { name: "Journal" }, contentStage: "index",
    publicationTime: { date: "2026-01-01", precision: "date" } };
  const data = { data: { ...pool("study"), items: [item], page: 2, pageCount: 4, total: 100 } };
  const html = await inFlight("/all?q=study&page=2", "/all?q=study&page=3", AllPage, data);
  assert.match(html, /role="status" class="[^"]*\bfixed\b/);
  assert.match(html, /<div inert="" class="invisible"><nav aria-label="分页"/);
  assert.match(html, /aria-current="page"[^>]*>2<\/a>/);
  assert.match(html, /href="\/items\/study"/);
});

test("temporary failures render a same-page reload link usable without JavaScript while 404s do not encourage retries", () => {
  const path = "/all", search = "?q=__error__&focus=tcm-natural-products&area=mechanisms&sort=oldest&page=2";
  const retryHref = currentPageRetryHref(path, search);
  const html = (status: number) => renderToStaticMarkup(createElement(MemoryRouter, { initialEntries: [retryHref] }, createElement(PageLoadError, { status, retryHref })));
  assert.ok(html(503).includes("重新加载此页"));
  assert.ok(html(503).includes(`href="${retryHref.replaceAll("&", "&amp;")}"`));
  assert.ok(html(503).includes("保存在当前浏览器的收藏"));
  assert.ok(!html(503).includes("已经加载过的内容不受影响"));
  assert.ok(!html(404).includes("重新加载此页"));
  assert.ok(html(404).includes("内容已不再公开"));
  for (const pathname of ["//outside.example/path", "/\\outside.example/path", "https://outside.example/path", "javascript:alert(1)", "/all?redirect=outside", "/all#x", "/all\n"]) assert.equal(currentPageRetryHref(pathname, search), "/");
  assert.equal(currentPageRetryHref("/item/paper-id", "?from=all&page=2"), "/item/paper-id?from=all&page=2");
  assert.equal(currentPageRetryHref("/all", "//outside.example"), "/all");
});

test("slow library navigation announces pending work without replacing the old result, then clears on success or cancellation", async () => {
  const releases = new Map<string, (data: { data: PoolResponse }) => void>();
  const router = createMemoryRouter([{ path: "/all", Component: AllPage, loader: ({ request }) => {
    const q = new URL(request.url).searchParams.get("q") || "old";
    if (q.startsWith("slow")) return new Promise<{ data: PoolResponse }>(resolve => releases.set(q, resolve));
    return { data: pool(q) };
  } }], { initialEntries: ["/all?q=old&focus=tcm-natural-products"] });
  try {
    await idle(router);
    assert.ok(!render(router).includes("上一次的结果"));
    const pending = router.navigate("/all?q=slow-next&focus=tcm-natural-products");
    const loading = render(router);
    assert.ok(loading.includes('role="status"')); assert.ok(loading.includes('aria-busy="true"'));
    assert.ok(loading.includes("暂时保留上一次的结果"));
    assert.ok(loading.includes("“old”")); assert.ok(!loading.includes("“slow-next”"));
    releases.get("slow-next")!({ data: pool("slow-next") }); await pending; await idle(router);
    const completed = render(router);
    assert.ok(!completed.includes("上一次的结果")); assert.ok(completed.includes('aria-busy="false"'));
    assert.ok(completed.includes("“slow-next”"));
    const cancelled = router.navigate("/all?q=slow-cancel");
    assert.ok(render(router).includes("上一次的结果"));
    await router.navigate("/all?q=after-cancel"); await idle(router);
    assert.ok(!render(router).includes("上一次的结果"));
    assert.ok(render(router).includes("“after-cancel”"));
    releases.get("slow-cancel")!({ data: pool("slow-cancel") }); await cancelled;
    assert.ok(render(router).includes("“after-cancel”"), "a cancelled result must not replace the newer query");
  } finally { router.dispose(); }
});

test("a slow request failing through the real root boundary clears pending status and preserves its reload URL", async () => {
  let fail!: (error: Response) => void;
  const href = "/all?q=slow-error&focus=tcm-natural-products&area=mechanisms&sort=oldest&page=2";
  const router = createMemoryRouter([{ id: "root", path: "/all", Component: AllPage, ErrorBoundary, loader: ({ request }) => {
    if (new URL(request.url).searchParams.get("q") === "slow-error") return new Promise((_resolve, reject) => { fail = reject; });
    return { data: pool("old") };
  } }], { initialEntries: ["/all?q=old"] });
  try {
    await idle(router);
    const pending = router.navigate(href);
    assert.ok(render(router).includes("上一次的结果"));
    fail(new Response("unavailable", { status: 503 })); await pending; await idle(router);
    const failed = render(router);
    assert.ok(!failed.includes("上一次的结果")); assert.ok(!failed.includes('aria-busy="true"'));
    assert.ok(failed.includes("重新加载此页"));
    assert.ok(failed.includes(`href="${href.replaceAll("&", "&amp;")}"`));
    assert.ok(failed.includes("保存在当前浏览器的收藏"));
  } finally { router.dispose(); }
});

const { default: HomePage } = await import("../app/routes/home.tsx");
const { handoffStep, ordinaryVisit } = await import("../app/lib/library-return-focus.ts");

test("a queued library visit follows only its own committed topic history entry", () => {
  assert.equal(handoffStep("area", "area", "all"), "wait");
  assert.equal(handoffStep("area", undefined, "area"), "open");
  assert.equal(handoffStep("area", "other", "area"), "cancel");
  assert.equal(handoffStep("area", undefined, "all"), "cancel");
  assert.equal(handoffStep("area", undefined, "same-url-new-key"), "cancel");
});

test("a topic handoff leaves modified, external-target and already handled clicks alone", () => {
  function visit(patch: object) {
    return ordinaryVisit({ button: 0, defaultPrevented: false, metaKey: false, ctrlKey: false, altKey: false,
      shiftKey: false, currentTarget: { target: "", hasAttribute: () => false }, ...patch });
  }
  assert.ok(visit({ detail: 0 }));
  assert.ok(visit({ detail: 1 }));
  for (const patch of [{ defaultPrevented: true }, { metaKey: true }, { ctrlKey: true }, { altKey: true },
    { shiftKey: true }, { button: 1 }, { button: 2 }, { currentTarget: { target: "_blank" } },
    { currentTarget: { target: "", hasAttribute: () => true } }]) assert.ok(!visit(patch));
});

const topicRoute = await import("../app/routes/topic.tsx");
const { default: TopicPage } = topicRoute;

test("topic failures keep the handoff shell mounted and distinguish an unavailable page from a missing one", async () => {
  const path = "/topics/ai-pharma/page/2?area=mechanisms&from=2026-01-05";
  for (const status of [503, 404]) {
    const router = createMemoryRouter([{
      id: "root", Component: () => createElement("main", null, createElement(Outlet)),
      ErrorBoundary: () => createElement("p", null, "lost shell"),
      children: [{ path: "/topics/:slug/page/:page", ErrorBoundary: topicRoute.ErrorBoundary,
        loader: () => { throw new Response("fixture", { status }); } }],
    }], { initialEntries: [path + "#day-2026-01-05"] });
    try {
      await idle(router);
      const html = render(router);
      assert.match(html, /<main>/);
      assert.equal(html.includes("重新加载此页"), status === 503);
      if (status === 503) assert.ok(html.includes('href="' + path.replaceAll("&", "&amp;") + '"'));
      assert.ok(!html.includes("#day-2026-01-05"));
      const tags = topicRoute.meta({ error: Object.values(router.state.errors!)[0], loaderData: undefined } as Parameters<typeof topicRoute.meta>[0]);
      assert.match(JSON.stringify(tags), status === 503 ? /暂时无法加载/ : /专题不存在/);
      assert.equal(topicRoute.headers({ errorHeaders: new Headers() } as Parameters<typeof topicRoute.headers>[0])["Cache-Control"], "no-store");
    } finally { router.dispose(); }
  }
});
const readerDates = { from: "2026-01-01", to: "2026-10-11" };
const focusOptions = FACET_GROUPS.find(group => group.param === "focus")!.values;
const bothFoci = focusOptions.slice(0, 2).map(option => option.key);

async function renderReaderPage(path: string, Component: typeof AllPage, data: object) {
  const router = createMemoryRouter([{ path: "*", Component, loader: () => data }], { initialEntries: [path] });
  try {
    await idle(router);
    return render(router);
  } finally { router.dispose(); }
}

function assertLibraryLink(html: string, label: string, expected: Record<string, string>) {
  const link = [...html.matchAll(/<a\b[^>]*>[\s\S]*?<\/a>/g)]
    .map(match => match[0]).find(anchor => anchor.replace(/<[^>]+>/g, "").includes(label));
  const href = link?.match(/\bhref="([^"]+)"/)?.[1];
  assert.ok(href, "Missing link for " + label);
  const url = new URL(href.replaceAll("&amp;", "&"), "http://local");
  assert.equal(url.origin + url.pathname, "http://local/all");
  assert.equal(url.hash, "");
  assert.deepEqual([...url.searchParams].sort(), Object.entries(expected).sort(), label);
}

function assertSearchScope(html: string, expected: Record<string, string>) {
  const form = html.match(/<form\b[^>]*\brole="search"[^>]*>[\s\S]*?<\/form>/)?.[0];
  assert.ok(form, "Missing search form");
  assert.match(form, /<form\b[^>]*\bmethod="get"/i);
  assert.match(form, /<form\b[^>]*\baction="\/all"/);
  const inputs = [...form.matchAll(/<input\b[^>]*>/g)].map(match => match[0]);
  const hidden = inputs.filter(input => input.includes('type="hidden"'));
  assert.equal(inputs.filter(input => input.includes('name="q"') && !hidden.includes(input)).length, 1);
  const fields = hidden.map(input => [input.match(/\bname="([^"]+)"/)?.[1], input.match(/\bvalue="([^"]*)"/)?.[1]]);
  assert.deepEqual(fields.sort(), Object.entries(expected).sort());
}

test("publication range reports a reversed shared link and clears both bounds without losing scope", async () => {
  const scope = { q: "RNA", focus: "ai-pharma", area: "mechanisms", sort: "oldest", view: "selected" };
  const query = new URLSearchParams({ ...scope, from: "2026-05-01", to: "2026-04-30", search: "1", cursor: "old", page: "3" });
  const html = await renderReaderPage("/all?" + query, AllPage, { data: pool(scope.q) });
  const field = html.match(/<input[^>]*type="date"[^>]*name="to"[^>]*>/)?.[0] ?? "";
  assert.match(field, /aria-invalid="true"/);
  const id = field.match(/aria-describedby="([^"]+)"/)?.[1];
  assert.ok(id && html.includes('id="' + id + '" role="alert"'));
  assert.match(html, /截止发表日期不能早于起始发表日期/);
  assertLibraryLink(html, "清除日期", scope);
});

test("publication range accepts one bound, the same date, a leap day and a chronological interval", async () => {
  for (const query of ["", "from=2026-01-02", "to=2024-02-29", "from=2026-01-01&to=2026-01-01", "from=2024-12-31&to=2025-01-01"]) {
    const html = await renderReaderPage("/all?" + query, AllPage, { data: pool("") });
    assert.doesNotMatch(html, /aria-invalid="true"|role="alert"/);
    for (const [name, day] of new URLSearchParams(query)) {
      assert.match(html, new RegExp('type="date"[^>]*name="' + name + '"[^>]*value="' + day + '"'));
    }
  }
});

test("publication range identifies the invalid endpoint of an old link", async () => {
  for (const [name, day, label] of [["from", "2025-02-29", "起始"], ["to", "broken", "截止"]]) {
    const html = await renderReaderPage("/all?" + name + "=" + day, AllPage, { data: pool("") });
    const field = html.match(new RegExp('<input[^>]*type="date"[^>]*name="' + name + '"[^>]*>'))?.[0] ?? "";
    assert.match(field, /aria-invalid="true"/);
    const id = field.match(/aria-describedby="([^"]+)"/)?.[1];
    assert.ok(id && html.includes('id="' + id + '" role="alert"'));
    assert.ok(html.includes("请填写有效的" + label + "发表日期"));
    assertLibraryLink(html, "清除日期", {});
  }
});

test("publication range follows both bounds of the pending destination in either direction", async () => {
  const data = { data: pool("") };
  const bad = "/all?from=2026-04-30&to=2026-04-01", single = "/all?to=2026-04-01";
  const removed = await inFlight(bad, single, AllPage, data);
  assert.doesNotMatch(removed, /截止发表日期不能早于|aria-invalid="true"|2026-04-30/);
  assert.match(removed, /name="to"[^>]*value="2026-04-01"/);
  const added = await inFlight(single, bad, AllPage, data);
  assert.match(added, /截止发表日期不能早于/);
});

test("home and both topic views explain a reversed publication range and retain a way to clear it", async () => {
  const query = "from=2026-10-02&to=2026-10-01";
  const home = await renderReaderPage("/?focus=ai-pharma&" + query, HomePage, {
    overview: { refreshAt: null, hot: null, total: 0, updatedAt: null, foci: [], areas: [] }, pool: pool(""),
  });
  assert.match(home, /截止发表日期不能早于/);
  assert.match(home, /href="\/\?focus=ai-pharma"[^>]*>清除日期</);
  const topic = { slug: "ai-pharma", name: "Test", definition: "", total: 0, indexable: false, related: [] };
  for (const view of ["", "&view=areas"]) {
    const html = await renderReaderPage("/topics/ai-pharma?area=mechanisms&" + query + view, TopicPage, {
      data: { topic, items: [], page: 1, pageCount: 1, filteredTotal: 0, area: "mechanisms" },
    });
    assert.match(html, /截止发表日期不能早于/);
    assert.ok(html.includes('href="/topics/ai-pharma?area=mechanisms' + view.replace("&", "&amp;") + '"'));
  }
});

test("home search and research area links carry the editorial scope, both foci and publication dates without paging", async () => {
  assert.equal(bothFoci.length, 2);
  const scope = { view: "selected", focus: bothFoci.join(","), ...readerDates };
  const data = pool("");
  const html = await renderReaderPage("/?" + new URLSearchParams({ ...scope, page: "2", cursor: "stale" }), HomePage, {
    overview: { refreshAt: null, hot: null, total: 0, updatedAt: null,
      foci: focusOptions.map(f => ({ ...f, description: "", total: 0 })),
      areas: [{ key: "mechanisms", label: "药理机制", total: 0 }] },
    pool: { ...data, page: 2, pageCount: 3, filters: { ...data.filters, selectedOnly: true } },
  });
  assertSearchScope(html, scope);
  assert.match(html, /药理机制<\/span><span>查看 →<\/span>/);
  assertLibraryLink(html, "药理机制", { ...scope, area: "mechanisms" });
});

test("topic-to-library links translate the topic identity and keep only the area and date range", async () => {
  for (const [slug, key] of [["tcm-natural-products", "focus"], ["legacy-topic", "topic"]] as const) {
    const params = new URLSearchParams({ view: "areas", area: "mechanisms", ...readerDates, page: "2", unexpected: "ignore" });
    const html = await renderReaderPage("/topics/" + slug + "/page/2?" + params, TopicPage, {
      data: { topic: { slug, name: "研究专题", definition: "", total: 0, indexable: false, related: [] },
        items: [], page: 2, pageCount: 3, filteredTotal: 0, area: "mechanisms" },
    });
    assertLibraryLink(html, "在资料库组合筛选", { [key]: slug, area: "mechanisms", ...readerDates });
  }
});

test("editorial selection is visible and can be removed independently or with the other facets", async () => {
  const search = { q: "RNA", sort: "oldest", ...readerDates };
  const filtered = { ...search, area: "mechanisms", focus: "tcm-natural-products" };
  const params = new URLSearchParams({ ...filtered, view: "selected", page: "2" });
  const data = pool(search.q);
  const html = await renderReaderPage("/all?" + params, AllPage, {
    data: { ...data, page: 2, pageCount: 3, filters: { ...data.filters, selectedOnly: true, sort: search.sort } },
  });
  assertLibraryLink(html, "编辑精选", filtered);
  assertLibraryLink(html, "清除筛选", search);
});

test("library search preserves repeated valid area and focus keys as single fields and drops stale or unknown input", async () => {
  const params = new URLSearchParams("q=old&area=mechanisms&area=translation&area=bad-value&channel=invalid&page=3&search=1&cursor=stale&returnTo=ignore");
  for (const focus of bothFoci) params.append("focus", focus);
  params.append("focus", "bad-value");
  const html = await renderReaderPage("/all?" + params, AllPage, { data: pool("old") });
  assertSearchScope(html, { area: "mechanisms,translation", focus: bothFoci.join(",") });
});

test("topic empty states offer a real way out with and without area and date filters", async () => {
  const base = "/topics/tcm-natural-products";
  const topic = { slug: "tcm-natural-products", name: "研究专题", definition: "", total: 0, indexable: false, related: [] };
  for (const [query, area, target] of [
    ["?area=mechanisms&from=2026-01-01", "mechanisms", base + "?from=2026-01-01"],
    ["?from=2026-01-01&view=areas", null, base + "?view=areas"],
    ["", null, "/all"],
  ] as const) {
    const html = await renderReaderPage(base + query, TopicPage, {
      data: { topic, items: [], page: 1, pageCount: 1, filteredTotal: 0, area },
    });
    const empty = html.match(/class="library-empty"[^>]*>[\s\S]*?<a\b[^>]*href="([^"]+)"/);
    assert.equal(empty?.[1], target);
  }
});

async function inFlight(path: string, destination: string, Component: typeof AllPage, data: object) {
  let release!: () => void;
  const router = createMemoryRouter([{ path: "*", Component, loader: ({ request }) => {
    if (new URL(request.url).pathname + new URL(request.url).search === destination)
      return new Promise<object>(resolve => { release = () => resolve(data); });
    return data;
  } }], { initialEntries: [path] });
  try {
    await idle(router);
    const pending = router.navigate(destination);
    const html = render(router);
    release(); await pending;
    return html;
  } finally { router.dispose(); }
}

test("while a query loads, the next library action includes its intent without treating old results as new", async () => {
  const path = "/all?q=older&page=2&view=selected";
  const next = { q: "newer", focus: "ai-pharma", area: "mechanisms", view: "selected", ...readerDates };
  const data = { data: { ...pool("older"), page: 2, pageCount: 3 } };
  const html = await inFlight(path, "/all?" + new URLSearchParams(next), AllPage, data);
  assertLibraryLink(html, "发表最早", { ...next, sort: "oldest" });
  assertLibraryLink(html, "编辑精选", { q: "newer", focus: "ai-pharma", area: "mechanisms", ...readerDates });
  assertSearchScope(html, { focus: "ai-pharma", area: "mechanisms", view: "selected", ...readerDates });
  assert.match(html, /aria-label="移除研究环节筛选：药理机制"/);
  assert.match(html, /name="from"[^>]*value="2026-01-01"/);
  assert.match(html, /“older”/);
  assert.doesNotMatch(html, /暂时没有匹配的资料|aria-label="分页"/);
});

test("the first pending render already displays the destination query without a delayed reset", async () => {
  const data = { data: pool("older") };
  const next = await inFlight("/all?q=older", "/all?q=%20newer%20", AllPage, data);
  assert.match(next, /<input\b[^>]*name="q"[^>]*value="newer"/);
  const cleared = await inFlight("/all?q=older", "/all?focus=ai-pharma", AllPage, data);
  assert.match(cleared, /<input\b[^>]*name="q"[^>]*value=""/);
});

test("a pending selection on the timeline can be combined with another topic", async () => {
  const foci = focusOptions.map(f => ({ ...f, description: "", total: 1 }));
  const data = { overview: { refreshAt: null, hot: null, total: 0, updatedAt: null, foci, areas: [] }, pool: pool("") };
  const html = await inFlight("/", "/?focus=" + bothFoci[0], HomePage, data);
  assert.ok(html.includes('href="/?focus=' + encodeURIComponent(bothFoci.join(",")) + '"'));
  assert.match(html, /role="status"/);
  assert.ok(html.indexOf('aria-busy="true"') > html.indexOf('role="status"'));
  assert.doesNotMatch(html, /当前条件下暂无资料/);
});

test("topic navigation carries pending area and dates only for the same topic", async () => {
  const path = "/topics/ai-pharma";
  const topic = { slug: "ai-pharma", name: "Test", definition: "", total: 0, indexable: false, related: [] };
  const data = { data: { topic, items: [], page: 1, pageCount: 1, filteredTotal: 0, area: null } };
  const query = "?area=mechanisms&from=2026-01-01";
  const same = await inFlight(path + "/page/2", path + query, TopicPage, data);
  assertLibraryLink(same, "在资料库组合筛选", { focus: "ai-pharma", area: "mechanisms", from: "2026-01-01" });
  assert.match(same, /role="status"/);
  const other = await inFlight(path, "/topics/other" + query, TopicPage, data);
  assertLibraryLink(other, "在资料库组合筛选", { focus: "ai-pharma" });
});

test("an unrelated destination never supplies filters to a page still on screen", async () => {
  const html = await inFlight("/all?q=older", "/items/another?focus=ai-pharma&q=other", AllPage, { data: pool("older") });
  assertLibraryLink(html, "发表最早", { q: "older", sort: "oldest" });
  assert.doesNotMatch(html, /上一次的结果|aria-busy="true"/);
});

test("about only caches complete statistics and keeps a measured zero", async () => {
  const about = await import("../app/routes/about.tsx");
  const original = globalThis.fetch;
  const stats = { sources: 0, sourceKinds: {}, heatOnlySources: 0, items: 10, selected: 3,
    dailies: 0, day: { collected: 0, selected: 1 }, sampleSources: [], latest: [] };
  try {
    for (const sample of [null, {}, { ...stats, day: null }, { ...stats, sources: -1 },
      { ...stats, latest: [null] }, { ...stats, sourceKinds: { rss: "unknown" } }, stats]) {
      globalThis.fetch = async input => String(input).endsWith("/stats")
        ? Response.json(sample, { status: sample ? 200 : 503 }) : Response.json({});
      const result = await about.loader({ request: new Request("http://local/about") });
      const cache = new Headers(result.init?.headers).get("Cache-Control") ?? "";
      if (sample === stats) {
        assert.deepEqual(result.data.stats, stats);
        assert.match(cache, /s-maxage=300/);
      } else {
        assert.equal(result.data.stats, null);
        assert.match(cache, /no-store/);
      }
    }
  } finally { globalThis.fetch = original; }
});

test("about remains usable without inventing a source count when statistics are unavailable", async () => {
  const about = await import("../app/routes/about.tsx");
  const html = await renderReaderPage("/about", about.default, { contact: {}, stats: null });
  assert.doesNotMatch(html, /上百|\d+ 个信源|\d+个信源|\{sources\}/);
  assert.match(html, /统计数据暂时无法加载/);
  assert.match(html, /href="\/\?view=selected"/);
  assert.match(html, /href="\/feedback"/);
  assert.doesNotMatch(html, /看今天的精选|初始按小时检查|抓到的都存下来/);
});

test("about distinguishes measured zero from unavailable stats and labels enabled sources", async () => {
  const about = await import("../app/routes/about.tsx");
  for (const sources of [0, 5]) {
    const stats = { sources, sourceKinds: {}, heatOnlySources: 0, items: 10, selected: 3,
      dailies: 0, day: { collected: 0, selected: 1 }, sampleSources: [], latest: [] };
    const html = await renderReaderPage("/about", about.default, { contact: {}, stats });
    assert.match(html.replace(/<[^>]+>/g, ""), new RegExp(sources + "个已启用信源"));
    assert.doesNotMatch(html, /统计数据暂时无法加载|进了精选|上百|\{sources\}/);
  }
});

test("outdated pages link to page one without dropping a reader's valid criteria", async () => {
  const sp = { q: "old", focus: "ai-pharma", area: "mechanisms", sort: "oldest", ...readerDates };
  const data = { ...pool("old"), page: 9, pageCount: 1, total: 7 };
  const html = await renderReaderPage("/all?" + new URLSearchParams({ ...sp, page: "9", cursor: "stale" }), AllPage, { data });
  assertLibraryLink(html, "返回第 1 页", sp);
  assert.doesNotMatch(html, /没有匹配|清除条件，浏览/);
  const topic = { slug: "ai-pharma", name: "Test", definition: "", total: 7, indexable: false, related: [] };
  const issue = await renderReaderPage("/topics/ai-pharma/page/9?area=mechanisms&page=9&cursor=stale", TopicPage, {
    data: { topic, items: [], page: 9, pageCount: 1, filteredTotal: 7, area: "mechanisms" },
  });
  assert.match(issue, /href="\/topics\/ai-pharma\?area=mechanisms"[^>]*>返回第 1 页/);
  const overview = { refreshAt: null, hot: null, total: 7, updatedAt: null, foci: [], areas: [] };
  const home = await renderReaderPage("/?page=9&focus=ai-pharma&cursor=stale", HomePage, { pool: data, overview });
  assert.match(home, /href="\/\?focus=ai-pharma"[^>]*>返回第 1 页/);
});

async function failedPage(href: string, status: number | null) {
  const router = createMemoryRouter([{ id: "root", path: "*", ErrorBoundary, loader: () => {
    if (status === null) throw new TypeError("offline-fixture");
    throw new Response("internal-fixture", { status });
  } }], { initialEntries: [href] });
  try {
    await idle(router);
    return render(router);
  } finally { router.dispose(); }
}

test("an interrupted admin read offers a document GET and a separate current-session logout", async () => {
  for (const status of [502, 503, 504, null]) {
    for (const path of ["/admin", "/admin/runs", "/admin/sources?view=all&page=2"]) {
      const html = await failedPage(path, status);
      assert.ok(html.includes(`href="${path.replaceAll("&", "&amp;")}"`));
      assert.match(html, /请先核对处理结果/);
      assert.match(html, /重新读取此页/);
      assert.match(html, /<form\b(?=[^>]*\bmethod="post")(?=[^>]*\baction="\/api\/auth\/logout")[^>]*>/);
      assert.equal(html.split("<form").length, 2);
      assert.doesNotMatch(html, /收藏|浏览资料库|offline-fixture|internal-fixture|logout-all|type="password"/);
    }
  }
});

test("login offers a protected document only after a positive session check and exposes no cookie or identity", async () => {
  const login = await import("../app/routes/admin-login.tsx");
  const previous = globalThis.fetch;
  const session = "aihot_admin=" + "A".repeat(43);
  const calls: string[] = [];
  const open = (to: string, extra = "") => login.loader({
    request: new Request("http://local/admin/login?" + new URLSearchParams({ return: to }) + extra, {
      headers: { cookie: "unrelated=private; " + session + "; other=discard", authorization: "private" },
    }),
  } as Parameters<typeof login.loader>[0]);
  try {
    globalThis.fetch = async (url, init) => {
      calls.push(new URL(String(url)).pathname);
      assert.equal(new URL(String(url)).hostname, "127.0.0.1");
      assert.equal(new URL(String(url)).search, "");
      assert.deepEqual([...new Headers(init?.headers)], [["cookie", session]]);
      assert.equal(init?.method, "GET");
      assert.equal(init?.cache, "no-store");
      assert.equal(init?.redirect, "error");
      assert.ok(init?.signal);
      return new Response(null, { status: 204, headers: { "x-private": "unrelated" } });
    };
    const dest = "/admin/runs?page=3";
    const state = await open(dest);
    const html = await renderReaderPage("/admin/login", login.default, state);
    assert.deepEqual(calls, ["/api/auth/check"]);
    assert.equal(state.resume, dest);
    assert.match(html, /href="\/admin\/runs\?page=3"/);
    assert.match(html, /继续使用后台/);
    assert.match(html, /action="\/api\/auth\/logout"/);
    assert.match(html, /reauth=1/);
    assert.match(html, /打开登录表单不会退出当前账号/);
    assert.doesNotMatch(html, /暂时无法确认登录状态/);
    assert.doesNotMatch(JSON.stringify(state) + html, /unrelated|private|discard|aihot_admin|AAAAAA|type="password"|autoFocus|\/auth\/password/);
    for (const to of ["/admin/login", "/admin/login?return=loop", "/admin/other", "/admin/%2Fexample", "/admin/extra/path"]) {
      assert.equal((await open(to)).resume, "/admin/runs");
    }
    for (const to of ["/admin", "/admin/content/doc_123", "/admin/sources/", "/admin/feedback?status=new", "/admin/audit"]) {
      assert.equal((await open(to)).resume, to);
    }
    const before = calls.length;
    await assert.rejects(open("/admin/feedback?q=private&page=7&status=new"), (e: unknown) =>
      e instanceof Response && e.headers.get("Location") === "/admin/login?return=%2Fadmin%2Ffeedback%3Fstatus%3Dnew");
    assert.equal(calls.length, before);
  } finally { globalThis.fetch = previous; }
});

test("login skips probes for missing, malformed or ambiguous cookies and preserves explicit login and errors", async () => {
  const login = await import("../app/routes/admin-login.tsx");
  const previous = globalThis.fetch;
  const session = "aihot_admin=" + "A".repeat(43);
  const calls: string[] = [];
  try {
    globalThis.fetch = async (url, init) => {
      calls.push(new URL(String(url)).pathname);
      assert.ok(!new Headers(init?.headers).has("cookie"));
      return Response.json({ password: true, feishu: true });
    };
    const open = (cookie: string, search = "") => login.loader({
      request: new Request("http://local/admin/login?return=%2Fadmin%2Fruns" + search, { headers: { cookie } }),
    } as Parameters<typeof login.loader>[0]);
    for (const cookie of ["", "visitor=app", session.slice(1), session + "X", session + "; " + session, session + "; aihot_admin =broken", "aihot_admin=%ZZ"]) {
      const state = await open(cookie);
      assert.equal(state.resume, null);
      assert.ok(state.password && state.feishu);
    }
    const html = await renderReaderPage("/admin/login", login.default, await open(session, "&reauth=1"));
    assert.match(html, /type="password"/);
    assert.match(html, /name="return" value="\/admin\/runs"/);
    assert.match(html, /用飞书登录/);
    assert.doesNotMatch(html, /继续使用后台/);
    assert.match((await open(session, "&error=too-many")).message!, /暂停尝试/);
    assert.match((await open(session, "&error=wrong")).message!, /管理员密码/);
    assert.equal(calls.length, 10);
    assert.ok(calls.every(p => p === "/api/auth/options"));
  } finally { globalThis.fetch = previous; }
});

test("unavailable checks fall back to existing login options without forwarding credentials", async () => {
  const login = await import("../app/routes/admin-login.tsx");
  const previous = globalThis.fetch;
  try {
    for (const status of [200, 204, 301, 401, 403, 429, 503, null]) {
      const routes: string[] = [];
      globalThis.fetch = async (url, init) => {
        const path = new URL(String(url)).pathname;
        routes.push(path);
        if (path === "/api/auth/options") {
          assert.ok(!new Headers(init?.headers).has("cookie"));
          return Response.json({ password: true, feishu: false });
        }
        if (!status) throw new DOMException("private-fixture", "TimeoutError");
        return new Response(status === 204 ? null : "private-fixture", {
          status, headers: status === 301 || status === 204 ? { location: "https://example.invalid/" } : {},
        });
      };
      const state = await login.loader({ request: new Request("http://local/admin/login", {
        headers: { cookie: "aihot_admin=" + "B".repeat(43) },
      }) } as Parameters<typeof login.loader>[0]);
      assert.deepEqual(routes, ["/api/auth/check", "/api/auth/options"]);
      assert.equal(state.resume, null);
      assert.ok(state.password && !state.feishu);
      assert.equal(state.checkPending, status !== 401);
      const html = await renderReaderPage("/admin/login", login.default, state);
      assert.equal(html.includes("暂时无法确认登录状态"), status !== 401);
      assert.match(html, /type="password"/);
      assert.doesNotMatch(JSON.stringify(state) + html, /private-fixture|BBBB|example.invalid/);
    }
  } finally { globalThis.fetch = previous; }
});

test("login offers one retry when both checks fail and never promises a disabled option", async () => {
  const login = await import("../app/routes/admin-login.tsx");
  const previous = globalThis.fetch;
  try {
    for (const mode of ["down", "disabled", "password"]) {
      globalThis.fetch = async url => {
        if (String(url).endsWith("/api/auth/check") || mode === "down") throw new Error("unavailable");
        return Response.json({ password: mode === "password", feishu: false });
      };
      const state = await login.loader({ request: new Request("http://local/admin/login?return=%2Fadmin%2Fruns", {
        headers: { cookie: "aihot_admin=" + "B".repeat(43) },
      }) } as Parameters<typeof login.loader>[0]);
      const html = await renderReaderPage("/admin/login", login.default, state);
      assert.equal(html.split('href="/admin/login?return=%2Fadmin%2Fruns"').length, 2);
      assert.ok(html.includes("暂时无法确认登录状态"));
      assert.doesNotMatch(html, /或用下方方式登录|继续使用后台|用飞书登录/);
      assert.equal(html.includes('type="password"'), mode !== "disabled");
    }
  } finally { globalThis.fetch = previous; }
});

test("explicit sign-in survives canonical login redirects without retaining search or reauth values", async () => {
  const login = await import("../app/routes/admin-login.tsx");
  const previous = globalThis.fetch;
  const calls: string[] = [];
  const open = (url: string) => login.loader({
    request: new Request(new URL(url, "http://local"), { headers: { cookie: "aihot_admin=" + "A".repeat(43) } }),
  } as Parameters<typeof login.loader>[0]);
  try {
    globalThis.fetch = async (url, init) => {
      const path = new URL(String(url)).pathname;
      calls.push(path);
      if (path === "/api/auth/check") return new Response(null, { status: 204 });
      assert.equal(path, "/api/auth/options");
      assert.ok(!new Headers(init?.headers).has("cookie"));
      return Response.json({ password: true, feishu: false });
    };
    for (const [raw, clean, mode] of [
      ["/admin/feedback.data?q=hidden-text&page=7&status=resolved", "/admin/feedback?status=resolved", "&reauth=1"],
      ["/admin/feedback?status=new&q=hidden-text", "/admin/feedback?status=new", "&reauth=hidden-text&reauth=1"],
      ["/admin/runs.data?_routes=hidden-text&page=2", "/admin/runs?page=2", "&reauth="],
      ["/admin/feedback.data?q=hidden-text", "/admin/feedback", ""],
    ]) {
      calls.length = 0;
      let location = "";
      await assert.rejects(open("/admin/login?" + new URLSearchParams({ return: raw }) + mode), (e: unknown) => {
        assert(e instanceof Response);
        assert.equal(e.status, 302);
        location = e.headers.get("Location")!;
        return true;
      });
      assert.deepEqual(calls, []);
      const state = await open(location);
      const html = await renderReaderPage("/admin/login", login.default, state);
      assert.doesNotMatch(location + JSON.stringify(state) + html, /hidden-text|aihot_admin|AAAAAA/);
      assert.equal(state.returnTo, clean);
      if (mode) {
        assert.equal(state.resume, null);
        assert.deepEqual(calls, ["/api/auth/options"]);
        assert.equal(location, "/admin/login?" + new URLSearchParams({ return: clean, reauth: "1" }));
        assert.match(html, /type="password"/);
        assert.doesNotMatch(html, /继续使用后台/);
      } else {
        assert.equal(state.resume, clean);
        assert.deepEqual(calls, ["/api/auth/check"]);
        assert.match(html, /继续使用后台/);
        assert.doesNotMatch(html, /type="password"/);
      }
    }
  } finally { globalThis.fetch = previous; }
});

test("an unsuccessful sign-in offers a safe session check without automatically resending the password", async () => {
  const login = await import("../app/routes/admin-login.tsx");
  const previous = globalThis.fetch;
  const calls: string[] = [];
  const traffic: [string, boolean, boolean][] = [];
  const cookie = "aihot_admin=" + "H".repeat(43);
  const open = (path: string) => login.loader({
    request: new Request(new URL(path, "http://local"), { headers: { cookie } }),
  } as Parameters<typeof login.loader>[0]);
  try {
    for (const available of [true, false]) {
      calls.length = 0;
      traffic.length = 0;
      globalThis.fetch = async (url, init) => {
        const path = new URL(String(url)).pathname;
        calls.push(path);
        traffic.push([init?.method ?? "GET", !!init?.body, new Headers(init?.headers).has("cookie")]);
        if (path === "/api/auth/check") return new Response(null, { status: 204 });
        return available ? Response.json({ password: true, feishu: false }) : new Response(null, { status: 503 });
      };
      const state = await open("/admin/login?return=%2Fadmin%2Fruns&error=wrong&extra=private-fixture");
      const html = await renderReaderPage("/admin/login", login.default, state);
      assert.equal(state.resume, null);
      assert.deepEqual(calls, ["/api/auth/options"]);
      assert.match(html, /服务暂时不可用/);
      assert.doesNotMatch(html, /autofocus|private-fixture|HHHHHH|继续使用后台/i);
      assert.match(html, /type="password"/);
      const retry = /href="(\/admin\/login\?return=%2Fadmin%2Fruns)"/g;
      assert.equal(html.match(retry)?.length, 1);
      assert.match(html, available ? /检查已有登录/ : /重新检查登录方式/);
      const restored = await open(retry.exec(html)![1]!);
      assert.equal(restored.resume, "/admin/runs");
      assert.equal(restored.password, false);
      assert.deepEqual(calls, ["/api/auth/options", "/api/auth/check"]);
      const limited = await renderReaderPage("/admin/login", login.default, await open("/admin/login?error=too-many"));
      assert.match(limited, /暂停尝试/);
      assert.doesNotMatch(limited, /检查已有登录|autofocus/i);
      const explicit = await open("/admin/login?return=%2Fadmin%2Fruns&error=wrong&reauth=private-fixture");
      const form = await renderReaderPage("/admin/login", login.default, explicit);
      assert.match(form, /type="password"/);
      assert.doesNotMatch(form, /检查已有登录|private-fixture|继续使用后台|autofocus/i);
      if (available) assert.doesNotMatch(form, /重新检查登录方式/);
      else {
        const href = form.match(/href="(\/admin\/login\?return=%2Fadmin%2Fruns&amp;reauth=1)"/)?.[1];
        assert.ok(href);
        assert.equal((await open(href.replace("&amp;", "&"))).resume, null);
      }
      assert.equal(traffic.length, available ? 4 : 5);
      assert.deepEqual(calls, traffic.map((_, i) => i === 1 ? "/api/auth/check" : "/api/auth/options"));
      assert.deepEqual(traffic, calls.map(path => ["GET", false, path === "/api/auth/check"]));
    }
  } finally { globalThis.fetch = previous; }
});

test("old feedback sign-in destinations are cleaned before checking login options", async () => {
  const { loader: signIn } = await import("../app/routes/admin-login.tsx");
  const previous = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => { requests++; return Response.json({}); };
  try {
    const load = (target: string) => signIn({
      request: new Request("http://local/admin/login?" + new URLSearchParams({ return: target, error: "wrong" })),
    } as Parameters<typeof signIn>[0]);
    for (const [before, after] of [
      ["/admin/feedback.data?q=private&page=2&status=resolved", "/admin/feedback?status=resolved"],
      ["/admin/feedback?status=spam&q=private", "/admin/feedback?status=spam"],
      ["/admin/runs.data?_routes=internal&page=2", "/admin/runs?page=2"],
    ] as const) {
      const count = requests;
      await assert.rejects(load(before), (response: unknown) => {
        assert(response instanceof Response);
        assert.equal(response.status, 302);
        assert.equal(response.headers.get("Location"), "/admin/login?" + new URLSearchParams({ return: after, error: "wrong" }));
        return true;
      });
      assert.equal(requests, count);
      const page = await load(after);
      assert.equal(page.returnTo, after);
      assert.equal(page.canRecheck, true);
      assert.equal(requests, count + 1);
    }
    assert.equal((await load("/admin/../outside")).returnTo, "/admin");
  } finally {
    globalThis.fetch = previous;
  }
});

test("admin access errors distinguish sign-in, rate limits and unavailable pages from reader routes", async () => {
  const login = await failedPage("/admin/login?return=%2Fadmin%2Fruns", 503);
  assert.match(login, /重新打开登录页/);
  assert.match(login, /href="\/admin\/login\?return=%2Fadmin%2Fruns"/);
  assert.doesNotMatch(login, /<form|退出登录/);
  const unauthorized = await failedPage("/admin/runs", 401);
  assert.match(unauthorized, /href="\/admin\/login"/);
  assert.doesNotMatch(unauthorized, /重新读取此页|<form/);
  for (const status of [403, 404, 429]) {
    const html = await failedPage("/admin/runs", status);
    assert.match(html, status === 429 ? /避免连续刷新/ : /访问权限/);
    assert.doesNotMatch(html, /重新读取此页|href="\/admin\/runs"|internal-fixture|收藏/);
    assert.match(html, /退出登录/);
  }
  const reader = await failedPage("/administrator", 503);
  assert.match(reader, /保存在当前浏览器的收藏/);
  assert.doesNotMatch(reader, /退出登录/);
});

test("feedback search submits the active status and query without paging or internal notes", async () => {
  const data = {
    page: 2, bans: [], counts: { new: 51 },
    rows: [{ id: 31, status: "new", content: "示例", note: "内部记录", erased: false,
      created_at: "2026-12-17T10:00:00Z", updated_at: "2026-12-17T10:00:00Z" }],
  };
  function Page() {
    return createElement(FeedbackAdmin, { loaderData: useLoaderData() } as Parameters<typeof FeedbackAdmin>[0]);
  }
  const router = createMemoryRouter([{ path: "/admin/feedback", Component: Page, loader: () => data }], {
    initialEntries: ["/admin/feedback?status=new&q=A%2BB&page=2"],
  });
  try {
    await idle(router);
    const html = render(router);
    const search = html.match(/<form\b[^>]*role="search"[\s\S]*?<\/form>/)?.[0];
    assert.ok(search);
    assert.match(search, /method="get"/);
    assert.match(search, /name="status"[^>]*value="new"/);
    assert.match(search, /name="q"[^>]*value="A\+B"/);
    assert.match(search, /<button[^>]*type="submit"/);
    assert.doesNotMatch(search, /name="page"|内部记录/);
    assert.match(html, /aria-label="处理备注 #31/);
    assert.match(html, /aria-label="处理状态 #31"/);
    await router.navigate("/admin/feedback");
    const plain = render(router).match(/<form\b[^>]*role="search"[\s\S]*?<\/form>/)?.[0];
    assert.ok(plain);
    assert.doesNotMatch(plain, /name="status"|A\+B/);
  } finally { router.dispose(); }
});

test("only opted-in conflicts request an in-place check and never replay or navigate", async () => {
  const { useAdminAction } = await import("../app/features/admin/action.ts");
  const previous = globalThis.fetch;
  const path = "/admin/feedback?status=triaged&q=A%2BB&page=2";
  const reads: string[] = [];
  const writes: string[] = [];
  let run!: ReturnType<typeof useAdminAction>["run"];
  function Probe() {
    run = useAdminAction().run;
    return null;
  }
  const router = createMemoryRouter([{
    path: "/admin/feedback", Component: Probe, loader: ({ request }) => {
      reads.push(new URL(request.url).search);
      return {};
    },
  }], { initialEntries: [path] });
  try {
    await idle(router);
    render(router);
    const edit = { note: "尚未提交", version: "2026-12-17T10:00:00Z" };
    let status = 409;
    globalThis.fetch = async (url, init) => {
      writes.push(init?.method + " " + url);
      return Response.json({ detail: "conflict" }, { status });
    };
    const endpoint = "/api/admin/feedback/31";
    let checks = 0;
    const options = { label: "note", onConflict: () => { checks++; } };
    assert.equal(await run("PATCH", endpoint, edit, options), null);
    assert.equal(checks, 1);
    assert.deepEqual(reads, [path.slice(path.indexOf("?"))]);
    assert.deepEqual(writes, ["PATCH " + endpoint]);
    assert.equal(await run("PATCH", endpoint, edit), null);
    status = 503;
    assert.equal(await run("PATCH", endpoint, edit, options), null);
    assert.equal(checks, 1);
    assert.equal(reads.length, 1);
    assert.equal(writes.length, 3);
    assert.equal(router.state.location.pathname + router.state.location.search, path);
  } finally {
    globalThis.fetch = previous;
    router.dispose();
  }
});

test("feedback bootstrap authorizes the request without serializing private rows or query text", async () => {
  const { loader } = await import("../app/routes/admin/feedback.tsx");
  const previous = globalThis.fetch;
  let status = 200;
  const paths: string[] = [];
  globalThis.fetch = async input => {
    paths.push(new URL(String(input)).pathname);
    return Response.json({ rows: [{ content: "private-sample" }], name: "fixture-admin" }, { status });
  };
  const load = () => loader({
    request: new Request("http://local/admin/feedback?status=resolved&q=search-example&page=3"),
  } as Parameters<typeof loader>[0]);
  try {
    const shell = await load();
    assert.deepEqual(paths, ["/api/admin/me"]);
    assert.doesNotMatch(JSON.stringify(shell), /private-sample|fixture-admin|search-example/);
    assert.deepEqual(shell, { rows: [], counts: {}, bans: [], page: 1, deferred: true });
    status = 401;
    await assert.rejects(load(), (res: unknown) =>
      res instanceof Response && res.status === 302 &&
      res.headers.get("Location") === "/admin/login?return=%2Fadmin%2Ffeedback%3Fstatus%3Dresolved");
    status = 503;
    await assert.rejects(load(), (res: unknown) =>
      typeof res === "object" && res !== null && "init" in res &&
      (res.init as ResponseInit)?.status === 503);
  } finally {
    globalThis.fetch = previous;
  }
});

test("only legacy feedback data loads upgrade the document, after authorization", async () => {
  const route = await import("../app/routes/admin/feedback.tsx");
  const original = globalThis.fetch;
  let code = 200;
  const reads: string[] = [];
  globalThis.fetch = async input => {
    reads.push(new URL(String(input)).pathname);
    return Response.json({ name: "fixture-admin" }, { status: code });
  };
  const read = (path: string) => route.loader({
    request: new Request("http://local" + path),
  } as Parameters<typeof route.loader>[0]);
  const legacy = "/admin/feedback.data?status=new&q=private-search&page=3&_routes=routes%2Fadmin%2Ffeedback";
  const trailing = "/admin/feedback/_.data?status=resolved&q=private-search&page=7";
  const encoded = "/ADMIN/%66eedback/_.data?status=triaged&%71=private-search";
  const reload = (expected: string) => (err: unknown) =>
    err instanceof Response && err.status === 302 && err.headers.get("Location") === expected &&
    err.headers.has("X-Remix-Reload-Document");
  try {
    await assert.rejects(read(legacy), reload("/admin/feedback?status=new&updated=1"));
    await assert.rejects(read("/admin/feedback.data?status=spam&page=3"), reload("/admin/feedback?status=spam&page=3&updated=1"));
    await assert.rejects(read("/admin/feedback.data?status=invalid&page=0&q=&return=other"), reload("/admin/feedback?updated=1"));
    await assert.rejects(read(trailing), reload("/admin/feedback?status=resolved&updated=1"));
    await assert.rejects(read(encoded), reload("/admin/feedback?status=triaged&updated=1"));
    const shell = await read("/admin/feedback?status=new&updated=1");
    assert.deepEqual(await route.clientLoader(), shell);
    assert.notEqual(await route.clientLoader(), shell);
    assert.notEqual(await route.clientLoader(), await route.clientLoader());
    code = 401;
    await assert.rejects(read(legacy), reload("/admin/login?return=%2Fadmin%2Ffeedback%3Fstatus%3Dnew"));
    await assert.rejects(read(trailing), reload("/admin/login?return=%2Fadmin%2Ffeedback%3Fstatus%3Dresolved"));
    await assert.rejects(read(encoded), reload("/admin/login?return=%2Fadmin%2Ffeedback%3Fstatus%3Dtriaged"));
    code = 503;
    await assert.rejects(read(legacy), (err: unknown) =>
      typeof err === "object" && err !== null && "init" in err &&
      (err.init as ResponseInit)?.status === 503);
    assert.deepEqual(reads, Array(10).fill("/api/admin/me"));
  } finally {
    globalThis.fetch = original;
  }
});

test("expired trailing-slash admin routes point back to the page and retain business filters", async () => {
  const { loginTarget } = await import("../app/lib/admin.server.ts");
  const { loader: signIn } = await import("../app/routes/admin-login.tsx");
  const previous = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return Response.json({}); };
  try {
    const open = (path: string) => signIn({
      request: new Request("http://local/admin/login?" + new URLSearchParams({ return: path })),
    } as Parameters<typeof signIn>[0]);
    for (const [path, target] of [
      ["/admin/runs/_.data?page=3&_routes=admin-layout", "/admin/runs?page=3"],
      ["/admin/content/a_b/_.data?_routes=admin-layout", "/admin/content/a_b"],
      ["/admin/sources/_.data?enabled=1&_routes=a&_routes=b", "/admin/sources?enabled=1"],
      ["/admin/audit/_.data?area=ai&area=drug", "/admin/audit?area=ai&area=drug"],
      ["/admin/_.data?_routes=admin-layout", "/admin"],
      ["/admin.data?page=2&_routes=admin-layout", "/admin?page=2"],
      ["/admin/feedback/_.data?q=private&page=4&status=new", "/admin/feedback?status=new"],
    ] as const) {
      const before = calls;
      assert.equal(loginTarget(new URL("http://local" + path)), target);
      await assert.rejects(open(path), (error: unknown) => error instanceof Response &&
        error.status === 302 && error.headers.get("Location") === "/admin/login?" + new URLSearchParams({ return: target }));
      assert.equal(calls, before);
      assert.equal((await open(target)).returnTo, target);
      assert.equal(calls, before + 1);
    }
    for (const p of ["/admin/content/a_b", "/admin/content/_", "/admin/runs/?page=4"]) {
      assert.equal((await open(p)).returnTo, p);
    }
    for (const p of ["/admin.data.extra", "/admin.data/other", "/admin.data-other?page=4", "/outside/_.data"]) {
      assert.equal((await open(p)).returnTo, "/admin");
    }
  } finally {
    globalThis.fetch = previous;
  }
});

for (const status of [503, 404]) {
  test("library error " + status + " retains the page shell and restores the previous search", async () => {
    const library = await import("../app/routes/all.tsx");
    const first = "/all?q=study&focus=ai-pharma&evidence=computational";
    const next = first + "&page=2";
    const router = createMemoryRouter([{
      id: "shell", Component: () => createElement("main", { id: "library-shell" }, createElement(Outlet)),
      ErrorBoundary: () => createElement("p", null, "lost shell"),
      children: [{ path: "/all", id: "library", Component: AllPage, ErrorBoundary: library.ErrorBoundary,
        loader: ({ request }) => {
          if (new URL(request.url).searchParams.has("page")) throw new Response("fixture", { status });
          return { data: pool("study") };
        } }],
    }], { initialEntries: [first] });
    try {
      await idle(router);
      await router.navigate(next + "#private");
      await idle(router);
      const html = render(router);
      assert.ok(html.includes("library-shell"));
      assert.ok(!html.includes("fixture") && !html.includes("上一次的结果"));
      assert.equal(html.includes("重新加载此页"), status === 503);
      assert.equal(html.includes("内容已不再公开"), status === 404);
      if (status === 503) assert.ok(html.includes('href="' + next.replaceAll("&", "&amp;") + '"'));
      const tags = library.meta({ error: router.state.errors?.library, loaderData: undefined } as Parameters<typeof library.meta>[0]);
      assert.match(JSON.stringify(tags), status === 503 ? /暂时无法加载/ : /页面不存在/);
      assert.match(JSON.stringify(tags), /noindex/);
      await router.navigate(-1);
      await idle(router);
      assert.equal(router.state.location.pathname + router.state.location.search, first);
      assert.ok(render(router).includes("library-page"));
    } finally { router.dispose(); }
  });
}

test("feedback background checks hide stale data without breaking locked conflict comparisons", async () => {
  const { feedbackReadPolicy } = await import("../app/routes/admin/feedback.tsx");
  assert.deepEqual(feedbackReadPolicy("invalidate"), { keepWhileChecking: false, keepOnFailure: false });
  assert.deepEqual(feedbackReadPolicy("refresh"), { keepWhileChecking: true, keepOnFailure: false });
  for (const mode of ["conflict", "retry"] as const) {
    assert.deepEqual(feedbackReadPolicy(mode), { keepWhileChecking: true, keepOnFailure: true });
  }
});

test("a late conflict or retry cannot weaken an unfinished foreground check", async () => {
  const { feedbackReadPolicy } = await import("../app/routes/admin/feedback.tsx");
  for (const mode of ["conflict", "retry", "refresh", "invalidate"] as const) {
    assert.equal(feedbackReadPolicy(mode, true).keepOnFailure, false);
  }
});

test("a late erase reply preserves a new post-erasure note and unrelated drafts", async () => {
  const { afterFeedbackErase } = await import("../app/routes/admin/feedback.tsx");
  const old = { original: "", value: "旧备注", erased: false };
  const before = new Map([[31, old], [32, old]]);
  const cleared = afterFeedbackErase(before, 31);
  assert.deepEqual([...cleared.keys()], [32]);
  assert.equal(before.size, 2);
  assert.equal(afterFeedbackErase(cleared, 31), cleared);
  const edited = new Map(cleared).set(31, { original: "", value: "新备注", erased: true });
  assert.equal(afterFeedbackErase(edited, 31), edited);
  assert.equal(edited.get(31)?.value, "新备注");
});

test("private feedback distinguishes attached, uploaded, sent, unavailable and erased images", async () => {
  const { SITE } = await import("@aihot/industry/site");
  const prefix = SITE.mcpPrefix;
  const time = "2026-12-17T10:00:00Z";
  const rows = ["local", "feishu", "feishu", "gone", "local", "feishu"].map((screenshot, i) => ({
    id: i + 31, status: "new", screenshot, content: i === 4 ? "隐藏内容" : "示例", note: null, erased: i === 4,
    created_at: time, updated_at: time, forward_error: "hidden-failure", forwarded_at: i === 2 ? time : i === 5 ? "invalid" : null,
  }));
  function Page() {
    return createElement(FeedbackAdmin, { loaderData: useLoaderData() } as Parameters<typeof FeedbackAdmin>[0]);
  }
  const router = createMemoryRouter([{ path: "/admin/feedback", Component: Page,
    loader: () => ({ rows, page: 1, counts: { new: rows.length }, bans: [] }) }], { initialEntries: ["/admin/feedback"] });
  try {
    Object.assign(SITE, { mcpPrefix: "pharma_radar" });
    await idle(router);
    const html = render(router);
    assert.ok(html.includes("新反馈仅在本站后台处理"));
    assert.ok(html.includes("/api/admin/feedback/31/screenshot"));
    assert.equal(html.split("尚未确认消息送达").length - 1, 2);
    assert.equal(html.split("截图已随反馈转到内部飞书群").length - 1, 1);
    assert.ok(html.includes("这张历史截图目前无法在后台查看"));
    assert.doesNotMatch(html, /未转发|hidden-failure|隐藏内容|35\/screenshot|未能转到飞书，已删除/);
  } finally {
    Object.assign(SITE, { mcpPrefix: prefix });
    router.dispose();
  }
});
