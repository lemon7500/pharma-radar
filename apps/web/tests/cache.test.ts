// Run after `npm run build -w @aihot/web`. Real production server/router, synthetic HTTP API only.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { writeFileSync, rmSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { CATEGORY_KEYS } from "@aihot/contracts/taxonomy";
import { releaseBoundCache } from "../app/lib/api.server.ts";

let web: ChildProcess;
let origin: string;
let logs = "";
let deadline: number;
let refreshAt: string;
let metaDelayMs = 0;
let statsUnavailable = false;
let adminFailure: "unavailable" | "malformed" | null = null;
let withdrawn = false;
let optionsAvailable = false;
const apiCookies: Array<string | undefined> = [];
const api = createServer((req, res) => {
  const url = new URL(req.url!, "http://api.local");
  apiCookies.push(req.headers.cookie);
  res.setHeader("Content-Type", "application/json");
  if (optionsAvailable && url.pathname === "/api/auth/options") {
    return res.end(JSON.stringify({ password: false, feishu: true }));
  }
  if (adminFailure && url.pathname.startsWith("/api/admin/")) {
    if (adminFailure === "malformed") return res.end("private-upstream-fixture");
    res.statusCode = 503;
    return res.end(JSON.stringify({ detail: "private-upstream-fixture" }));
  }
  if (url.pathname === "/api/site/meta") {
    const respond = () => res.end(JSON.stringify({ changelogVersion: "2026-09-28T12:00" }));
    return metaDelayMs ? setTimeout(respond, metaDelayMs) : respond();
  }
  if (url.pathname === "/api/site/timeline") {
    const filters = { channel: "all", category: url.searchParams.get("category"), tag: null, topic: null };
    res.setHeader("X-Accel-Expires", `@${deadline}`);
    res.setHeader("Cache-Control", "public, max-age=30, s-maxage=30");
    return res.end(JSON.stringify({ filters, cards: [], nextCursor: null, refreshAt, dayCounts: [], hot: null, generatedAt: "2026-09-28T00:00:00Z" }));
  }
  if (url.pathname === "/api/site/research/overview") {
    res.setHeader("X-Accel-Expires", `@${deadline}`);
    res.setHeader("Cache-Control", "public, max-age=30, s-maxage=30");
    return res.end(JSON.stringify({selected:[],latest:[],total:0,updatedAt:null,foci:[],areas:[],refreshAt}));
  }
  if (url.pathname === "/api/site/pool") return res.end(JSON.stringify({filters:{channel:"all",category:null,tag:null,q:null,tab:"time",sort:"newest",timeBasis:"publication",selectedOnly:url.searchParams.get("view") === "selected"},items:[],page:1,pageCount:1,total:0,todayCount:0,freshness:"2026-09-28T00:00:00Z",generatedAt:"2026-09-28T00:00:00Z"}));
  if (url.pathname === "/api/site/research/topics") return res.end(JSON.stringify({ topics: [] }));
  if (/^\/api\/site\/research\/topics\/(ai-pharma|tcm-natural-products)$/.test(url.pathname)) {
    const slug = url.pathname.split("/").at(-1)!;
    return res.end(JSON.stringify({
      topic: { slug, name: "Focus fixture", definition: "Fixture", total: 0, indexable: true, related: [] },
      items: [], page: Number(url.searchParams.get("page")), pageCount: 1, filteredTotal: 0, area: url.searchParams.get("area"),
    }));
  }
  if (url.pathname === "/api/site/stats") {
    if (statsUnavailable) {
      res.statusCode = 503;
      return res.end(JSON.stringify({ code: "unavailable" }));
    }
    return res.end(JSON.stringify({ sources: 5, sourceKinds: { rss: 5 }, heatOnlySources: 0,
      items: 10, selected: 3, dailies: 0, day: { collected: 0, selected: 1 }, sampleSources: [], latest: [] }));
  }
  if (url.pathname === "/api/site/hot") return res.end(JSON.stringify({ entries: [] }));
  if (url.pathname === "/api/site/echo-client") return res.end(JSON.stringify({ forwarded: req.headers["x-forwarded-for"], real: req.headers["x-real-ip"] }));
  if (["/api/site/items/long-lived", "/api/site/items/long-lived/original"].includes(url.pathname)) {
    if (withdrawn) {
      res.statusCode = 404;
      return res.end(JSON.stringify({ code: "not_found" }));
    }
    return res.end(JSON.stringify({
      id: "long-lived", title: "Publication fixture", source: { name: "Journal" },
      contentStage: "index", publishedAt: "2026-09-28T00:00:00Z", links: { original: "/source" },
    }));
  }
  if (url.pathname === "/api/site/contact") return res.end(JSON.stringify({ wechatQr: "/qr.png", feishuQr: "/qr.png" }));
  if (url.pathname === "/api/site/stories/merged") {
    res.statusCode = 308;
    return res.end(JSON.stringify({ mergedInto: "surviving-story" }));
  }
  res.statusCode = url.pathname.startsWith("/api/admin/") ? 401 : 404;
  res.end(JSON.stringify({ code: "not_found" }));
});

before(async () => {
  deadline = Math.floor(Date.now() / 1000) + 20;
  refreshAt = new Date((deadline + 5) * 1000).toISOString();
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  web = spawn(process.execPath, [fileURLToPath(new URL("../server.ts", import.meta.url))], {
    env: { ...process.env, WEB_PORT: "0", TRUST_PROXY: "false", API_BASE_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}` },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`web did not start: ${logs}`)), 15_000);
    web.on("exit", () => { clearTimeout(timeout); reject(new Error(`web exited: ${logs}`)); });
    web.stderr!.on("data", (chunk) => { logs += String(chunk); });
    web.stdout!.on("data", (chunk) => {
      logs += String(chunk);
      const match = logs.match(/"msg":"web started","port":(\d+)/);
      if (match) {
        origin = `http://127.0.0.1:${match[1]}`;
        clearTimeout(timeout);
        resolve();
      }
    });
  });
});

after(async () => {
  if (web && web.exitCode === null) {
    web.kill("SIGTERM");
    await once(web, "exit");
  }
  api.closeAllConnections();
  await new Promise<void>((resolve) => api.close(() => resolve()));
});

test("topic counts, timelines and sections recheck even empty results before a restoration", async () => {
  for (const path of ["/topics", "/topics/ai-pharma", "/topics/tcm-natural-products/page/2"]) {
    for (const suffix of ["", ".data", ".data?view=areas&area=mechanisms&_routes=root"]) {
      const res = await fetch(origin + path + suffix, { redirect: "error" });
      const body = await res.text();
      assert.equal(res.status, 200, path + suffix);
      assert.match(body, path === "/topics" ? /持续追踪研究方向|routes\/topics/ : /Focus fixture/);
      assert.equal(res.headers.get("Cache-Control"), "private, no-store", path + suffix);
      assert.equal(res.headers.get("X-Accel-Expires"), "0", path + suffix);
    }
  }
});

test("public route subsets produce the same complete navigation data; filters still differ", async () => {
  const answers = await Promise.all(["", "?_routes=root", "?_routes=routes%2Fhome", "?_routes=unknown"].map(async (query) => {
    const res = await fetch(`${origin}/_.data${query}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Cache-Control"), "private, no-store");
    assert.equal(res.headers.get("X-Accel-Expires"), "0");
    assert.doesNotMatch(res.headers.get("Cache-Control")!, /stale/);
    const body = await res.text();
    assert.ok(body.includes("root") && body.includes("routes/home"));
    return body;
  }));
  assert.ok(answers.every((body) => body === answers[0]));
  const category = CATEGORY_KEYS.at(-1)!;
  const filtered = await fetch(`${origin}/_.data?category=${category}&_routes=root`);
  const body = await filtered.text();
  assert.equal(filtered.status,202);
  assert.ok(body.includes(`/all?category=${category}`));
  assert.notEqual(body, answers[0]);
});

test("HTML and navigation share freshness; cookies do not personalize public results", async () => {
  const html = await fetch(`${origin}/`);
  assert.equal(html.status, 200);
  assert.equal(html.headers.get("Cache-Control"), "private, no-store");
  assert.equal(html.headers.get("X-Accel-Expires"), "0");
  assert.match(await html.text(), /精选/);
  const plain = await fetch(`${origin}/about.data`);
  const signedIn = await fetch(`${origin}/about.data?_routes=root`, { headers: { cookie: "admin_session=private; aihot_vid=reader" } });
  assert.match(plain.headers.get("Cache-Control")!, /^public,/);
  assert.match(plain.headers.get("X-Accel-Expires")!, /^@\d+$/);
  assert.equal(plain.headers.get("Cache-Control"), "public, max-age=300, s-maxage=300, must-revalidate");
  assert.equal(Date.parse(plain.headers.get("Date")!) / 1000 + 300, Number(plain.headers.get("X-Accel-Expires")!.slice(1)));
  assert.equal(signedIn.headers.get("Set-Cookie"), null);
  assert.equal(await signedIn.text(), await plain.text());
  assert.ok(apiCookies.every((cookie) => !cookie));
});

test("about never caches a statistics outage and resumes normal caching on recovery", async () => {
  try {
    for (const unavailable of [true, false]) {
      statsUnavailable = unavailable;
      for (const path of ["/about", "/about.data"]) {
        const res = await fetch(origin + path);
        const body = await res.text();
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("Cache-Control"), unavailable
          ? "private, no-store" : "public, max-age=300, s-maxage=300, must-revalidate");
        if (unavailable) assert.equal(res.headers.get("X-Accel-Expires"), "0");
        else assert.match(res.headers.get("X-Accel-Expires")!, /^@\d+$/);
        if (path === "/about") assert.equal(body.includes("统计数据暂时无法加载"), unavailable);
      }
    }
  } finally { statsUnavailable = false; }
});

test("missing routes cannot be hidden by a root-only request; errors and redirects stay uncached", async () => {
  for (const pathname of ["/items/missing.data?_routes=root", "/does-not-exist.data?_routes=root", "/items/missing"]) {
    const res = await fetch(origin + pathname);
    assert.equal(res.status, 404, pathname);
    assert.equal(res.headers.get("Cache-Control"), "private, no-store");
    assert.equal(res.headers.get("X-Accel-Expires"), "0");
    await res.text();
  }
  for (const [pathname, target] of [["/story/merged.data?_routes=root", "/story/surviving-story"], ["/_.data?q=search&_routes=root", "/all?q=search"]]) {
    const res = await fetch(origin + pathname);
    assert.equal(res.status, 202);
    assert.equal(res.headers.get("Cache-Control"), "private, no-store");
    assert.match(await res.text(), new RegExp(target.replace("?", "\\?")));
  }
});

test("admin data and actions never become public cache entries", async () => {
  const admin = await fetch(`${origin}/admin/sources.data?_routes=admin-layout`);
  assert.equal(admin.status, 202);
  assert.equal(admin.headers.get("Cache-Control"), "private, no-store");
  assert.equal(admin.headers.get("X-Accel-Expires"), "0");
  assert.match(await admin.text(), /admin\/login/);
  const action = await fetch(`${origin}/hot.data`, { method: "POST" });
  assert.equal(action.status, 405);
  assert.equal(action.headers.get("Cache-Control"), "private, no-store");
  assert.equal(action.headers.get("X-Accel-Expires"), "0");
  await action.text();
});

test("an elapsed release deadline cannot be extended by a fresh page/data response", async () => {
  const saved = refreshAt;
  refreshAt = new Date(Date.now() - 1000).toISOString();
  try {
    for (const pathname of ["/", "/_.data?_routes=routes%2Fhome"]) {
      const res = await fetch(origin + pathname);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("Cache-Control"), "private, no-store");
      assert.equal(res.headers.get("X-Accel-Expires"), "0");
      await res.text();
    }
  } finally {
    refreshAt = saved;
  }
  const now = Date.parse("2026-09-28T00:00:00Z");
  const upstream = new Headers({ "X-Accel-Expires": `@${now / 1000 + 7}` });
  const headers = releaseBoundCache(new Date(now + 20_000).toISOString(), 30, now + 2_000, upstream);
  assert.equal(headers["Cache-Control"], "public, max-age=0, s-maxage=5");
  assert.equal(headers["X-Accel-Expires"], upstream.get("X-Accel-Expires"));
  assert.deepEqual(releaseBoundCache(null, 30, now + 7_000, upstream), {
    "Cache-Control": "no-cache", "X-Accel-Expires": "0",
  });
  assert.equal(releaseBoundCache(new Date(now + 3_000).toISOString(), 30, now, upstream)["X-Accel-Expires"], `@${now / 1000 + 3}`);
});

test("home does not cache pending releases, including when sibling loaders delay the response", async () => {
  const savedDeadline = deadline;
  const savedRefresh = refreshAt;
  try {
    deadline = Math.floor(Date.now() / 1000) + 20;
    refreshAt = new Date((deadline + 5) * 1000).toISOString();
    for (const pathname of ["/", "/_.data?_routes=routes%2Fhome"]) {
      const res = await fetch(origin + pathname);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("Cache-Control"), "private, no-store");
      assert.equal(res.headers.get("X-Accel-Expires"), "0");
      await res.text();
    }
    // Root metadata can finish after the API deadline. Neither response may be stored.
    deadline = Math.floor(Date.now() / 1000) + 2;
    refreshAt = new Date((deadline + 5) * 1000).toISOString();
    metaDelayMs = 2300;
    await Promise.all(["/", "/_.data?_routes=routes%2Fhome"].map(async (pathname) => {
      const res = await fetch(origin + pathname);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("Cache-Control"), "private, no-store");
      assert.equal(res.headers.get("X-Accel-Expires"), "0");
      await res.text();
    }));
  } finally {
    deadline = savedDeadline;
    refreshAt = savedRefresh;
    metaDelayMs = 0;
  }
});

test("library HTML and filtered navigation data must not reuse an old publication list", async () => {
  for (const path of ["/all", "/all.data", "/all.data?focus=ai-pharma&_routes=root"]) {
    const res = await fetch(origin + path, { redirect: "error" });
    const body = await res.text();
    assert.equal(res.status, 200, path);
    assert.match(body, /资料库|routes\/all/);
    assert.equal(res.headers.get("Cache-Control"), "private, no-store", path);
    assert.equal(res.headers.get("X-Accel-Expires"), "0", path);
  }
});

test("item and original routes recheck publication state after withdrawal and restoration", async () => {
  try {
    for (const hidden of [false, true, false]) {
      withdrawn = hidden;
      for (const suffix of ["", "/original"]) {
        for (const mode of ["", ".data", ".data?_routes=root"]) {
          const path = `/items/long-lived${suffix}${mode}`;
          const res = await fetch(origin + path, { redirect: "error" });
          const body = await res.text();
          assert.equal(res.status, hidden ? 404 : 200, path);
          assert.equal(body.includes("Publication fixture"), !hidden, path);
          assert.equal(res.headers.get("Cache-Control"), "private, no-store", path);
          assert.equal(res.headers.get("X-Accel-Expires"), "0", path);
        }
      }
    }
  } finally {
    withdrawn = false;
  }
});

test("browser caching preserves noindex and private sign-in responses", async () => {
  const feedback = await fetch(origin + "/feedback");
  assert.equal(feedback.status, 200);
  assert.match(await feedback.text(), /name="robots" content="noindex/);
  assert.equal(feedback.headers.get("Cache-Control"), "public, max-age=300, s-maxage=300, must-revalidate");
  const login = await fetch(origin + "/admin/login");
  assert.equal(login.status, 200);
  assert.equal(login.headers.get("Cache-Control"), "private, no-store");
  assert.equal(login.headers.get("X-Robots-Tag"), "noindex, nofollow");
  await login.text();
});

test("a visitor cannot name its own address to the api without a trusted proxy in front", async () => {
  const res = await fetch(`${origin}/api/site/echo-client`, { headers: { "X-Forwarded-For": "6.6.6.6", "X-Real-IP": "6.6.6.6" } });
  assert.deepEqual(await res.json(), { forwarded: "127.0.0.1", real: "127.0.0.1" });
});

test("encoded traversal cannot serve a file beside the static client directory", async () => {
  const name = `client-qa-${randomUUID()}.txt`;
  const sibling = new URL(`../build/${name}`, import.meta.url);
  const marker = `private-static-test-${randomUUID()}`;
  writeFileSync(sibling, marker);
  try {
    const res = await fetch(`${origin}/%2e%2e%2f${name}`);
    assert.notEqual(res.status, 200);
    assert.ok(!(await res.text()).includes(marker));
    const assetName = readdirSync(new URL("../build/client/assets/", import.meta.url)).find(name => name.endsWith(".js"));
    assert.ok(assetName);
    const asset = await fetch(`${origin}/assets/${assetName}`);
    assert.equal(asset.status, 200);
    await asset.arrayBuffer();
  } finally {
    rmSync(sibling);
  }
});

test("browser protections cover public, sign-in, error and proxied responses", async () => {
  for (const route of ["/", "/feedback", "/admin/login", "/missing-security-page", "/api/site/echo-client"]) {
    const res = await fetch(origin + route);
    assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(res.headers.get("X-Frame-Options"), "DENY");
    assert.equal(res.headers.get("Referrer-Policy"), "strict-origin-when-cross-origin");
    assert.match(res.headers.get("Content-Security-Policy") ?? "", /frame-ancestors 'none'/);
    assert.match(res.headers.get("Permissions-Policy") ?? "", /camera=\(\)/);
    await res.text();
  }
});

test("admin outages keep both error documents and navigation data private and free of upstream detail", async () => {
  try {
    for (adminFailure of ["unavailable", "malformed"] as const) {
      for (const path of ["/admin/runs", "/admin/runs.data?_routes=routes%2Fadmin%2Fruns"]) {
        const response = await fetch(origin + path, { redirect: "error" });
        assert.equal(response.status, 503);
        assert.equal(response.headers.get("Cache-Control"), "private, no-store");
        assert.equal(response.headers.get("X-Accel-Expires"), "0");
        const body = await response.text();
        assert.doesNotMatch(body, /private-upstream-fixture/);
        if (path === "/admin/runs") {
          assert.match(body, /重新读取此页/);
          assert.match(body, /action="\/api\/auth\/logout"/);
        }
      }
    }
  } finally { adminFailure = null; }
});

test("unavailable sign-in options offer a fresh GET with the admin destination and no submitted data", async () => {
  const read = async (query: string) => {
    const res = await fetch(origin + "/admin/login?" + query, { redirect: "error" });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Cache-Control"), "private, no-store");
    return res.text();
  };
  // Retry with the same destination when the options endpoint comes back.
  const html = await read("return=%2Fadmin%2Fruns&error=wrong&extra=unrelated");
  assert.match(html, /href="\/admin\/login\?return=%2Fadmin%2Fruns"/);
  assert.match(html, /action="\/api\/auth\/password"/);
  assert.match(html, /重新检查登录方式/);
  assert.doesNotMatch(await read("error=too-many"), /重新检查登录方式/);
  for (const value of ["/administrator", "/admin/../outside", "/admin/%2e%2e/outside"]) {
    assert.match(await read("return=" + encodeURIComponent(value)), /href="\/admin\/login\?return=%2Fadmin"/);
  }
  optionsAvailable = true;
  try {
    const restored = await read("return=%2Fadmin%2Fruns");
    assert.match(restored, /href="\/api\/auth\/feishu\?return=%2Fadmin%2Fruns"/);
    assert.doesNotMatch(restored, /重新检查登录方式|type="password"/);
  } finally { optionsAvailable = false; }
});
