// Public scope and sync through the real api routes: a licence revocation or a withdrawal reaches
// every exit, reports stop quoting withdrawn items, the hot board drops a withdrawn item at once, item
// pages follow the site's rule, an early release keeps the selected ledger in order, a withdrawal
// waiting behind an unreleased item leaves new snapshots at once, and snapshots answer conditional requests.
import { MCP_TOOL_NAMES as MCP_NAMES } from "@aihot/contracts/mcp";
import { sourcePublicationTime } from "@aihot/backend/editorial/publication-time";
import { config } from "@aihot/backend/config";
import { CATEGORY_LABELS } from "@aihot/contracts/taxonomy";
import { BASIS_LABELS, DOCUMENT_TYPES, type ResearchProfile } from "@aihot/contracts/research";
import { beijingDate } from "@aihot/contracts/time";
import { ogEtag } from "../apps/api/src/og/render.ts";
import { posterEtag } from "../apps/api/src/og/poster.ts";
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { overrideFields, setVisibility } from "@aihot/backend/admin/content";
import { updateSource } from "@aihot/backend/admin/sources";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { publishArticle, republishSource } from "@aihot/backend/publication/publish";
import { loadReport, pruneReport, reportIndexRows, reportNavigation, v1Daily } from "@aihot/backend/publication/reports";
import { groupArticle } from "@aihot/backend/events/group";
import { computeHotRanking } from "@aihot/backend/events/hot";
import { latestHotRanking } from "@aihot/backend/events/hot-read";
import { effectiveWatermark } from "@aihot/backend/publication/v1";
import { buildApp } from "../apps/api/src/app.ts";

const T = tag();
const SOURCE = `test-publication-${T}`;
const BODY = `FULLTEXT-${T} `.repeat(40);
const REPORT_KEY = `2099-12-${String(10 + Math.floor(Math.random() * 19))}`;
const app = await buildApp();

before(async () => {
  // An interrupted earlier run may have left entries behind the release gate, holding the watermark.
  await sql`UPDATE selected_ledger SET visible_at = now() WHERE visible_at > now()`;
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, site_fulltext, syndicate_fulltext, next_fetch_at)
            VALUES (${SOURCE}, 'Test publication', 'rss', 'T1', 'editorial', true, true, '2100-01-01')`;
});
after(async () => {
  await sql`DELETE FROM reports WHERE kind = 'daily' AND key = ${REPORT_KEY}`;
  await app.close();
  await stopBoss();
  await closeDb();
});

let n = 0;
/** A selected article with full text and a summary. */
async function article(sourceId = SOURCE, exactTime?: Date): Promise<string> {
  n += 1;
  const { articleId } = await upsertMaterial({
    sourceId, url: `https://example.com/${T}-${n}`, title: `Test ${n}`, bodyText: BODY, bodyHtml: `<p>${BODY}</p>`, bodyStatus: "ok", via: "fetch", publishedAt: exactTime ?? new Date(),
    ...(exactTime ? { raw: { publicationTime: sourcePublicationTime(exactTime.toISOString(), exactTime) } } : {}),
  });
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, reason_zh, score, selected)
            VALUES (${articleId}, 1, 'rule', 'pass', 'ai-pharma', ${`标题${n}-${T}`}, ${`SUMMARY-${n}-${T}`}, '理由', 90, true)`;
  return articleId;
}

async function storyFor(id: string, role: "report" | "mention" = "report"): Promise<string> {
  const publicId = randomUUID();
  const [story] = await sql<{ id: number }[]>`
    INSERT INTO stories (public_id, title, first_report_at, latest_at) VALUES (${publicId}, ${`STORY-${T}`}, now(), now()) RETURNING id`;
  const [fact] = await sql<{ id: number }[]>`
    INSERT INTO facts (public_id, story_id, title) VALUES (${`fact-${publicId}`}, ${story!.id}, ${`FACT-${T}`}) RETURNING id`;
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fact!.id}, ${id}, ${role})`;
  return publicId;
}

const released = () => ({ releasedAt: new Date(Date.now() - 60_000) });
async function get(url: string, headers: Record<string, string> = {}) {
  const res = await app.inject({ method: "GET", url, headers });
  return { status: res.statusCode, body: res.body, etag: res.headers.etag as string | undefined };
}

async function callPublicationTool(name: string, args: Record<string, unknown>) {
  const response = await app.inject({
    method: "POST", url: "/api/mcp",
    headers: { host: "localhost", "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-03-26" },
    payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
  });
  assert.equal(response.statusCode, 200);
  const data = response.body.split(/\r?\n/).find(line => line.startsWith("data:"));
  const { result } = JSON.parse(data ? data.slice(5) : response.body);
  assert.ok(result && !result.isError && result.structuredContent && result.content?.[0]?.text);
  return [JSON.stringify(result.structuredContent), String(result.content[0].text)];
}

test("MCP latest and search reflect withdrawals and restorations on the next call", async () => {
  const control = await article();
  const id = await article();
  for (const item of [control, id]) await publishArticle(item, released());
  const check = async (visible: boolean) => {
    const latest = await callPublicationTool(MCP_NAMES.latest, { mode: "all", window: "7d", limit: 30 });
    const search = await callPublicationTool(MCP_NAMES.search, { q: T, window: "7d", limit: 30 });
    for (const answer of [...latest, ...search]) {
      assert.ok(answer.includes(control));
      assert.equal(answer.includes(id), visible);
    }
  };
  await check(true);
  await setVisibility(id, { visibility: "withdrawn", reason: "withdraw", version: 0 }, "test");
  await check(false);
  await setVisibility(id, { visibility: "public", reason: "restore", version: 1 }, "test");
  await check(true);
});

test("timeline and overview revalidate an event reference even when there is no hot strip", async () => {
  // The overview lists only six latest items. An unproved timestamp ties every
  // selection on that day and a random article id can push this one off-page.
  const id = await article(SOURCE, new Date());
  const key = await storyFor(id);
  await publishArticle(id, released());
  const [ranking] = await sql<{ id: number }[]>`INSERT INTO hot_rankings (computed_at,rule_version,entries,published)
    VALUES (clock_timestamp(),'no-strip-test','[]'::jsonb,true) RETURNING id`;
  try {
    for (const url of ["/api/site/timeline", "/api/site/research/overview"]) {
      const res = await app.inject({ method: "GET", url });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.hot, null, url);
      const items: { id: string; story?: { publicId: string } | null }[] = body.cards
        ? body.cards.map((card: { item: unknown }) => card.item) : body.latest;
      assert.ok(items.some(item => item.id === id && item.story?.publicId === key), url);
      assert.match(String(res.headers["cache-control"]), /no-cache/, url);
    }
  } finally {
    await sql`DELETE FROM hot_rankings WHERE id=${ranking!.id}`;
  }
});

test("site searches and item views revalidate edits, withdrawals and restorations", async () => {
  const id = await article();
  await publishArticle(id, released());
  const item = `/api/site/items/${id}`;
  const note = `/items/${id}/markdown`;
  const title = `Correction${T}`;
  const pool = `/api/site/pool?q=${encodeURIComponent(title)}`;
  const date = "2020-11-24";
  const dated = pool + `&from=${date}&to=${date}`;
  const tags = new Map<string, string>();
  for (const url of [pool, dated, item, item + "/original"]) {
    const first = await get(url);
    assert.equal(first.status, 200);
    assert.ok(first.etag);
    if (url === pool || url === dated) assert.equal(JSON.parse(first.body).total, 0);
    tags.set(url, first.etag);
    for (const method of ["GET", "HEAD"] as const) {
      for (const conditional of [false, true]) {
        const res: import("fastify").LightMyRequestResponse = await app.inject({ method, url, headers: conditional ? { "if-none-match": first.etag } : {} });
        assert.equal(res.statusCode, conditional ? 304 : 200, url);
        assert.equal(res.headers.etag, first.etag, url);
        assert.equal(res.headers["cache-control"], "public, no-cache, must-revalidate", url);
        assert.equal(res.headers["x-accel-expires"], "0", url);
        if (conditional || method === "HEAD") assert.equal(res.body, "", url);
      }
    }
  }

  async function noStore(url: string, status: number) {
    for (const method of ["GET", "HEAD"] as const) {
      const res: import("fastify").LightMyRequestResponse = await app.inject({ method, url });
      assert.equal(res.statusCode, status, url);
      assert.equal(res.headers["cache-control"], "private, no-store", url);
      assert.equal(res.headers["x-accel-expires"], "0", url);
      if (method === "HEAD") assert.equal(res.body, "");
      if (status === 200) {
        assert.match(String(res.headers["content-disposition"]), /^attachment;/);
        assert.equal(res.headers["x-robots-tag"], "noindex");
      }
    }
  }
  await noStore(note, 200);
  const researchBibliography = { publishedDate: date, journal: null, doi: null, pmid: null,
    authors: [], publicationTypes: [], isPreprint: false };
  await overrideFields(id, { fields: { title, researchBibliography }, reason: "correction", version: 0 }, "test");
  function checkResult(url: string, body: string) {
    const data = JSON.parse(body);
    const list = url === pool || url === dated;
    if (list) assert.equal(data.total, 1, url);
    const row = list ? data.items[0] : data;
    assert.equal(row.id, id, url);
    assert.equal(row.title, title, url);
    assert.equal(row.publicationTime.date, date, url);
  }
  for (const [url, tag] of tags) {
    const changed = await get(url, { "if-none-match": tag });
    assert.equal(changed.status, 200, url);
    assert.ok(changed.etag && changed.etag !== tag, url);
    checkResult(url, changed.body);
    tags.set(url, changed.etag);
  }
  assert.ok((await get(note)).body.includes(title));
  await setVisibility(id, { visibility: "withdrawn", reason: "withdraw", version: 1 }, "test");
  for (const url of [item, item + "/original", note]) {
    await noStore(url, 404);
    await noStore(url.replace(id, "bad!"), 404);
    const hidden = await get(url, { "if-none-match": tags.get(url) ?? "*" });
    assert.equal(hidden.status, 404, url);
    assert.ok(!hidden.body.includes(title));
  }
  for (const url of [pool, dated]) {
    const empty = await get(url, { "if-none-match": tags.get(url)! });
    assert.equal(empty.status, 200);
    assert.equal(JSON.parse(empty.body).total, 0);
    assert.ok(empty.etag);
    tags.set(url, empty.etag);
  }
  await setVisibility(id, { visibility: "public", reason: "restore", version: 2 }, "test");
  for (const url of [pool, dated, item, item + "/original"]) {
    const restored = await get(url, url === pool || url === dated ? { "if-none-match": tags.get(url)! } : {});
    assert.equal(restored.status, 200, url);
    checkResult(url, restored.body);
  }
  const restoredNote = await get(note);
  assert.ok(restoredNote.body.includes(title) && restoredNote.body.includes(date));
  await noStore(note, 200);
});

test("site reading sends one language while exports retain both, including after withdrawal", async () => {
  const id = await article();
  await sql`UPDATE articles SET language = 'en', body_html = '<h2>Original heading</h2><p>Original full body</p>' WHERE id = ${id}`;
  await sql`INSERT INTO translations (article_id, revision, body_html, body_text, origin) VALUES (${id}, 1, '<h2>译文标题</h2><p>中文完整正文</p>', '中文完整正文', 'source')`;
  await publishArticle(id, released());
  const normal = JSON.parse((await get(`/api/site/items/${id}`)).body);
  const original = JSON.parse((await get(`/api/site/items/${id}/original`)).body);
  assert.equal(normal.bodyLanguage, 'zh');
  assert.equal(normal.hasTranslation, true);
  assert.equal(normal.body.original, null);
  assert.ok(normal.body.zh.includes('中文完整正文'));
  assert.equal(normal.outline[0].text, '译文标题');
  assert.equal(original.bodyLanguage, 'original');
  assert.equal(original.body.zh, null);
  assert.ok(original.body.original.includes('Original full body'));
  assert.equal(original.outline[0].text, 'Original heading');
  const md = (await get(`/items/${id}/markdown`)).body;
  assert.ok(md.includes('Original full body') && md.includes('中文完整正文'));
  await setVisibility(id, { visibility: 'withdrawn', reason: 'test', version: 0 }, 'test');
  assert.equal((await get(`/api/site/items/${id}/original`)).status, 404);
});

test("revoking a source's licence takes its articles off every exit", async () => {
  const id = await article();
  await publishArticle(id, released());
  const story = await storyFor(id);
  assert.equal((await get(`/api/site/items/${id}`)).status, 200);
  assert.equal((await get(`/api/site/stories/${story}`)).status, 200);
  assert.ok((await get("/feed/full.xml")).body.includes(`FULLTEXT-${T}`), "full feed carries the body before");
  assert.ok((await get("/api/v1/items?mode=selected")).body.includes(id), "v1 lists the item before");

  const [source] = await sql<{ updated_at: Date }[]>`SELECT updated_at FROM sources WHERE id = ${SOURCE}`;
  const patch = { participation_mode: "isolated", site_fulltext: false, syndicate_fulltext: false };
  await updateSource(SOURCE, { patch, version: source!.updated_at.toISOString(), reason: "test" }, "test");
  const [queued] = await sql<{ value: { status: string } }[]>`SELECT value FROM settings WHERE key = ${`republish.source:${SOURCE}`}`;
  assert.equal(queued?.value.status, "queued", "the admin change queues a background republish");

  const result = await republishSource(SOURCE); // what the queued job runs
  assert.ok(result.reduced >= 1);
  assert.equal((await get(`/api/site/items/${id}`)).status, 404);
  assert.equal((await get(`/items/${id}/markdown`)).status, 404);
  assert.equal((await get(`/api/site/stories/${story}`)).status, 404, "the story drops an isolated source's last report");
  assert.equal((await get(`/api/v1/stories/${story}`)).status, 404);
  assert.ok(!(await get("/feed/full.xml")).body.includes(`FULLTEXT-${T}`), "full feed drops the body");
  assert.ok(!(await get("/api/v1/items?mode=selected")).body.includes(id), "v1 drops the item");

  await sql`UPDATE sources SET participation_mode = 'editorial', site_fulltext = true, syndicate_fulltext = true WHERE id = ${SOURCE}`;
});

test("maintenance drops summaries together with their citations and never alters an unrelated issue", () => {
  const drop = { itemId: "remove", title: "sensitive" }, keep = { itemId: "stay", title: "safe" };
  const summary = { title: "sensitive", lead: { title: "sensitive", leadParagraph: "sensitive" }, headline: "sensitive", overview: "sensitive" };
  const gone = new Set(["remove"]);
  for (const body of [{ sections: [{ items: [keep, drop] }] }, { flashes: [drop, keep] }, { themes: [{ storyRefs: [keep, drop] }] }]) {
    const issue = { ...summary, ...body, highlights: ["remove", "stay"], storyOrder: ["stay", "remove"] };
    const next = pruneReport(issue, gone);
    assert.doesNotMatch(JSON.stringify(next), /remove|sensitive/);
    assert.match(JSON.stringify(next), /safe/);
    assert.deepEqual(next.highlights, ["stay"]);
    assert.deepEqual(next.storyOrder, ["stay"]);
    assert.equal(pruneReport(next, gone), next);
    assert.equal(pruneReport(issue, new Set(["other"])), issue);
    assert.equal(issue.lead.title, "sensitive");
  }
});

test("source pruning honors reference positions without matching text or identifiers", () => {
  const gone = new Set(["same"]);
  const safe = { itemId: "other", title: "same", sourceId: "same", extra: ["same"] };
  const group = { label: "same", items: [safe], summary: "same" };
  const issue = { title: "same", notes: ["same"], sections: [group], generator: { model: "same" } };
  assert.equal(pruneReport(issue, gone), issue);
  const next = pruneReport({ ...issue, themes: [{ heading: "same", summary: "private", storyRefs: [safe, { itemId: "same" }] }] }, gone);
  assert.deepEqual(next.sections, [group]);
  assert.deepEqual(next.themes, [{ heading: "same", summary: null, storyRefs: [safe] }]);
  assert.deepEqual(next.notes, issue.notes);
  assert.deepEqual(next.generator, issue.generator);
  assert.equal(next.title, null);
  assert.equal(pruneReport({ ...issue, highlights: ["same"] }, gone).title, null);
  assert.equal(pruneReport({ ...issue, storyOrder: ["same"] }, gone).title, null);
});

test("maintenance clears a synthesis even when the only withdrawn citation is a legacy singleton", () => {
  const gone = new Set(["withdrawn"]);
  const drop = { itemId: "withdrawn", title: "removed title" };
  const keep = { itemId: "visible", title: "public title" };
  const synthesis = { title: "old title", headline: "old headline", lead: { leadParagraph: "old lead" }, overview: "old overview" };
  const cleared = { title: null, headline: null, lead: null, overview: null };
  const entries = (value: unknown) => Array.isArray(value) ? value : value == null ? [] : [value];
  for (const [groups, refs] of [["sections", "items"], ["themes", "storyRefs"]] as const) {
    for (const singleGroup of [true, false]) {
      for (const singleRef of [true, false]) {
        const group = { heading: "stable", summary: "old summary", [refs]: singleRef ? drop : [drop] };
        const issue = { ...synthesis, [groups]: singleGroup ? group : [group], flashes: [keep] };
        const before = structuredClone(issue);
        const next = pruneReport(issue, gone);
        const remaining = entries(next[groups]);
        assert.equal(remaining.length, 1);
        assert.deepEqual({ ...remaining[0], [refs]: entries(remaining[0][refs]) }, { heading: "stable", summary: null, [refs]: [] });
        assert.deepEqual({ ...next, [groups]: [] }, { ...cleared, [groups]: [], flashes: [keep] });
        assert.deepEqual(issue, before);
        assert.equal(pruneReport(next, gone), next);
      }
    }
  }
  const issue = { ...synthesis, sections: [{ items: [keep], summary: "safe summary" }], flashes: drop };
  const before = structuredClone(issue);
  const next = pruneReport(issue, gone);
  assert.deepEqual({ ...next, flashes: entries(next.flashes) }, { ...cleared, sections: before.sections, flashes: [] });
  assert.deepEqual(issue, before);
  assert.equal(pruneReport(next, gone), next);
});

test("maintenance prunes all mixed citation forms without reordering surviving references or editing unrelated groups", () => {
  const gone = new Set(["removed-a", "removed-b"]);
  const a = { itemId: "removed-a" }, b = { itemId: "removed-b" };
  const first = { itemId: "z", sourceId: "removed-a" }, last = { itemId: "a", title: "removed-b" };
  const issue = {
    title: "old", headline: "old", lead: { title: "old" }, overview: "old",
    sections: [
      { items: [first, a, a, last], summary: "old" },
      { items: first, summary: "untouched" },
      { items: [b, last, first], summary: "old" },
    ],
    themes: { heading: "stable", storyRefs: [last, b, first, a], summary: "old" },
    flashes: [first, b, last, a],
    highlights: ["z", "removed-a", "a"], storyOrder: ["a", "removed-b", "z"],
    notes: ["removed-a"],
  };
  const before = structuredClone(issue);
  const next = pruneReport(issue, gone);
  assert.deepEqual({ ...next, themes: Array.isArray(next.themes) ? next.themes : [next.themes] }, {
    title: null, headline: null, lead: null, overview: null,
    sections: [
      { items: [first, last], summary: null },
      before.sections[1],
      { items: [last, first], summary: null },
    ],
    themes: [{ heading: "stable", storyRefs: [last, first], summary: null }],
    flashes: [first, last], highlights: ["z", "a"], storyOrder: ["a", "z"], notes: ["removed-a"],
  });
  assert.deepEqual(issue, before);
  assert.equal(pruneReport(next, gone), next);
});

test("maintenance never coerces non-string IDs or treats ordinary text as a singleton citation", () => {
  const gone = new Set(["42", "same"]);
  const issue = {
    title: "same", lead: { title: "same" }, overview: "same", headline: "same",
    sections: { summary: "same", items: { itemId: 42, title: "same" } },
    themes: [{ storyRefs: [null, "same", { id: "same" }, { itemId: ["same"] }], summary: "same" }],
    flashes: { sourceId: "same", storyId: "same", title: "same" },
    highlights: [42, null, { itemId: "same" }], storyOrder: [false, ["same"]],
  };
  const before = structuredClone(issue);
  assert.equal(pruneReport(issue, gone), issue);
  assert.deepEqual(issue, before);
  const mixed = { ...issue, highlights: [...issue.highlights, "same"] };
  const next = pruneReport(mixed, gone);
  assert.deepEqual(next, { ...before, title: null, lead: null, overview: null, headline: null });
  assert.equal(pruneReport(next, gone), next);
});

test("deep links outside the daily index hydrate the entire default month only", () => {
  const index = ["2026-12-15", "2026-12-14", "2026-12-12", "2026-12-10", "2026-11-08"].map((key) => ({
    key, title: key === "2026-12-12" ? null : key, generatedAt: key + "T00:00:00.000Z", count: 1,
  }));
  const missing = reportNavigation("daily", index, "2024-06-20");
  assert.deepEqual(missing.map((e) => e.title), ["2026-12-15", "2026-12-14", null, "2026-12-10", undefined]);
  assert.deepEqual(reportNavigation("daily", [], "2024-06-20"), []);
  assert.equal(reportNavigation("daily", index, "2026-11-08")[4]?.title, "2026-11-08");
});

test("a withdrawn item leaves every report exit", async () => {
  const id = await article();
  await publishArticle(id, released());
  const content = {
    lead: { title: `EDITOR-${T}`, leadParagraph: `SUMMARY-REPRINT-${T}` },
    sections: [{ label: "模型", items: [{ itemId: id, title: `LEAD-${T}`, summary: `QUOTED-${T}`, sourceUrl: `https://example.com/original-${T}`, sourceName: "Test" }] }],
    flashes: [],
  };
  await sql`INSERT INTO reports (kind, key, window_start, window_end, content, generated_at, origin)
            VALUES ('daily', ${REPORT_KEY}, now() - interval '1 day', now(), ${sql.json(content as never)}, now(), 'manual')
            ON CONFLICT (kind, key) DO UPDATE SET content = EXCLUDED.content`;
  assert.ok((await get(`/api/v1/dailies/${REPORT_KEY}`)).body.includes(`QUOTED-${T}`), "the report quotes the item before");
  const checkDaily = async (visible: boolean) => {
    for (const answer of await callPublicationTool(MCP_NAMES.daily, { date: REPORT_KEY })) {
      assert.ok(answer.includes(REPORT_KEY));
      assert.equal(answer.includes("QUOTED-" + T), visible);
      assert.equal(answer.includes("SUMMARY-REPRINT-" + T), visible);
    }
  };
  await checkDaily(true);
  const og = await app.inject({ method: "GET", url: `/og/reports/daily/${REPORT_KEY}.png` });
  assert.equal(og.statusCode, 200);
  assert.equal(og.headers["cache-control"], "public, no-cache, must-revalidate");
  assert.equal(og.headers["x-accel-expires"], "0");
  const conditionalImage = (etag: string) => app.inject({
    method: "GET", url: `/og/reports/daily/${REPORT_KEY}.png`, headers: { "if-none-match": etag },
  });
  const monthIssue = async () => {
    const month = await get(`/api/site/reports/daily/months/${REPORT_KEY.slice(0, 7)}`);
    return JSON.parse(month.body).items.find((entry: { key: string }) => entry.key === REPORT_KEY);
  };
  assert.deepEqual(await monthIssue(), { key: REPORT_KEY, title: `EDITOR-${T}`, count: 1, hasPublicItems: true });
  const originalTag = String(og.headers.etag);
  assert.equal((await conditionalImage(originalTag)).statusCode, 304);
  const previous = new Map<string, string>();
  for (const url of ["/api/v1/dailies", "/feed/daily.xml"]) {
    const res = await get(url);
    assert.ok(res.etag && res.body.includes(`SUMMARY-REPRINT-${T}`), url);
    previous.set(url, res.etag);
  }

  await setVisibility(id, { visibility: "withdrawn", reason: "test", version: 0 }, "test");
  assert.deepEqual(await monthIssue(), { key: REPORT_KEY, title: null, count: 1 });
  await checkDaily(false);
  const redacted = await conditionalImage(originalTag);
  assert.equal(redacted.statusCode, 200);
  assert.notEqual(redacted.headers.etag, originalTag);
  assert.notDeepEqual(redacted.rawPayload, og.rawPayload);
  for (const url of [`/api/v1/dailies/${REPORT_KEY}`, `/api/site/reports/daily/${REPORT_KEY}`]) {
    const res = await get(url);
    assert.equal(res.status, 200, url);
    assert.ok(!res.body.includes(`EDITOR-${T}`) && !res.body.includes(`SUMMARY-REPRINT-${T}`), url);
    assert.ok(!res.body.includes(`LEAD-${T}`), url);
    assert.ok(!res.body.includes(`QUOTED-${T}`) && !res.body.includes(`original-${T}`), `${url} still quotes the withdrawn item`);
  }
  for (const [url, etag] of previous) {
    const res = await get(url, { "if-none-match": etag });
    assert.equal(res.status, 200, url);
    assert.ok(!res.body.includes(`EDITOR-${T}`) && !res.body.includes(`SUMMARY-REPRINT-${T}`), url);
    assert.ok(res.body.includes(REPORT_KEY), `${url} lists the report`);
    assert.ok(!res.body.includes(`LEAD-${T}`), `${url} headlines the withdrawn title`);
  }
  await setVisibility(id, { visibility: "public", reason: "test restore", version: 1 }, "test");
  await checkDaily(true);
  const restoredImage = await conditionalImage(String(redacted.headers.etag));
  assert.equal(restoredImage.statusCode, 200);
  assert.equal(restoredImage.headers.etag, originalTag);
  for (const url of previous.keys()) assert.ok((await get(url)).body.includes(`SUMMARY-REPRINT-${T}`), url);
});

test("a withdrawal takes down only the stories citing it, including secondary memberships", async () => {
  const id = await article();
  await publishArticle(id, released());
  const stories = [await storyFor(id), await storyFor(id, "mention")];
  const other = await article();
  await publishArticle(other, released());
  const unrelated = await storyFor(other);
  for (const story of stories) {
    assert.ok((await get(`/api/site/stories/${story}`)).body.includes(id));
    assert.ok((await get(`/api/v1/stories/${story}`)).body.includes(id));
  }

  await setVisibility(id, { visibility: "withdrawn", reason: "test", version: 0 }, "test");
  for (const story of stories) {
    assert.equal((await get(`/api/site/stories/${story}`)).status, 404);
    assert.equal((await get(`/api/v1/stories/${story}`)).status, 404);
  }
  assert.equal((await get(`/api/site/stories/${unrelated}`)).status, 200);
});

test("mixed stories keep the public report but suppress text derived from a withdrawn input", async () => {
  for (const role of ["mention", "report", "history"] as const) {
    const live = await article(), gone = await article(), key = await storyFor(live);
    const mark = "REMOVED-" + role + T;
    const [story] = await sql<{ id: number }[]>`
      UPDATE stories SET title=${mark}, summary=${mark}, latest=${mark}, digest=${mark},
        digest_updated_at=now(), version=3 WHERE public_id=${key} RETURNING id`;
    const sid = story!.id;
    await sql`UPDATE facts SET title=${mark} WHERE story_id=${sid}`;
    if (role === "history") {
      await sql`INSERT INTO story_digests(story_id,version,digest,latest,article_ids) VALUES
        (${sid},2,${mark},${mark},ARRAY[${gone},${live}]::text[]),
        (${sid},3,${mark},${mark},ARRAY[${live}]::text[])`;
    } else {
      if (role === "report") {
        await sql`INSERT INTO facts (public_id, story_id, title)
          VALUES (${"extra-" + key}, ${sid}, ${mark})`;
      }
      await sql`INSERT INTO fact_articles (fact_id, article_id, role)
        SELECT id, ${gone}, ${role} FROM facts WHERE story_id=${sid} ORDER BY id DESC LIMIT 1`;
    }
    await publishArticle(live, released());
    await publishArticle(gone, released());
    const endpoints = ["/api/site/stories/" + key, "/api/v1/stories/" + key];
    const tags = new Map<string, string>();
    const check = async (visible: boolean) => {
      for (const path of [...endpoints, "/og/stories/" + key + ".png"]) {
        const tag = tags.get(path);
        const res = await app.inject({ method: "GET", url: path, headers: tag ? { "if-none-match": tag } : {} });
        assert.equal(res.statusCode, 200);
        assert.ok(res.headers.etag);
        tags.set(path, String(res.headers.etag));
        if (!path.endsWith(".png")) {
          assert.ok(res.body.includes(live));
          assert.equal(res.body.includes(mark), visible);
        }
        if (!visible) assert.match(String(res.headers["cache-control"]), /no-cache/);
      }
      for (const answer of await callPublicationTool(MCP_NAMES.story, { public_id: key })) {
        assert.ok(answer.includes(live));
        assert.equal(answer.includes(mark), visible);
      }
    };
    await check(true);
    await setVisibility(gone, { visibility: "withdrawn", reason: "test", version: 0 }, "test");
    await check(false);
    await setVisibility(gone, { visibility: "public", reason: "test", version: 1 }, "test");
    await check(true);
  }
});

test("a revoked digest input stays masked after republication, without blocking signal-only mentions", async () => {
  const src = SOURCE + "-history";
  const signal = SOURCE + "-signal-only";
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, site_fulltext, syndicate_fulltext, next_fetch_at) VALUES
    (${src}, 'History', 'rss', 'T1', 'editorial', true, false, '2100-01-01'),
    (${signal}, 'Signal', 'rss', 'T1', 'hot_signal', false, false, '2100-01-01')`;
  const live = await article(), other = await article(src), mention = await article(signal);
  const key = await storyFor(live);
  const mark = "HISTORY-" + T;
  const [s] = await sql<{ id: number }[]>`UPDATE stories SET digest=${mark}, version=2 WHERE public_id=${key} RETURNING id`;
  await sql`INSERT INTO fact_articles(fact_id,article_id,role)
    SELECT id,${mention},'mention' FROM facts WHERE story_id=${s!.id}`;
  await sql`INSERT INTO story_digests(story_id,version,digest,latest,article_ids)
    VALUES(${s!.id},2,${mark},${mark},ARRAY[${live},${other}]::text[])`;
  for (const id of [live, other, mention]) await publishArticle(id, released());
  const check = async (visible: boolean) => {
    const res = await get("/api/site/stories/" + key);
    assert.equal(res.status, 200);
    assert.ok(res.body.includes(live));
    assert.equal(res.body.includes(mark), visible);
  };
  await check(true);
  await sql`UPDATE analyses SET title_zh='Signal update' WHERE article_id=${mention}`;
  await publishArticle(mention, released());
  await check(true);
  await sql`UPDATE sources SET participation_mode='hot_signal' WHERE id=${src}`;
  await check(false);
  await republishSource(src);
  await check(false);
  // Older imported records may have no first release or selection timestamp.
  await sql`UPDATE publications SET first_public_at=NULL, selected_ready_at=NULL WHERE article_id=${other}`;
  await check(false);
  await sql`UPDATE publications SET selected_ready_at=visible_after WHERE article_id=${other}`;
  await sql`UPDATE sources SET participation_mode='editorial' WHERE id=${src}`;
  await republishSource(src);
  await check(true);
});

test("a repeated old citation still restricts a current signal-only mention", async () => {
  const src = SOURCE + "-past-citation";
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, site_fulltext, syndicate_fulltext, next_fetch_at)
    VALUES (${src}, 'Signal', 'rss', 'T1', 'hot_signal', false, false, '2100-01-01')`;
  const live = await article(), mention = await article(src);
  const key = await storyFor(live);
  const mark = "REPEATED-" + T;
  const [s] = await sql<{ id: number }[]>`UPDATE stories SET digest=${mark}, version=9 WHERE public_id=${key} RETURNING id`;
  await sql`INSERT INTO fact_articles(fact_id,article_id,role)
    SELECT id,${mention},'mention' FROM facts WHERE story_id=${s!.id}`;
  // Keep this fixture outside the selected release gate when the source is restored.
  await sql`UPDATE analyses SET selected=false WHERE article_id=${mention}`;
  for (const id of [live, mention]) await publishArticle(id, released());
  await sql`UPDATE publications SET first_public_at=NULL, selected_ready_at=NULL WHERE article_id=${mention}`;
  const check = async (visible: boolean) => {
    const res = await get("/api/site/stories/" + key);
    assert.equal(res.status, 200);
    assert.ok(res.body.includes(live));
    assert.equal(res.body.includes(mark), visible);
  };
  await sql`INSERT INTO story_digests(story_id,version,digest,latest,article_ids)
    SELECT ${s!.id},v,${mark},${mark},ARRAY[${live}]::text[] FROM (VALUES (2), (9)) AS versions(v)`;
  await check(true);
  // Only intermediate versions cite the restricted article. Version numbers may have gaps.
  await sql`INSERT INTO story_digests(story_id,version,digest,latest,article_ids)
    VALUES (${s!.id},3,${mark},${mark},ARRAY[${live},${mention}]::text[])`;
  await check(false);
  await sql`INSERT INTO story_digests(story_id,version,digest,latest,article_ids)
    VALUES (${s!.id},7,${mark},${mark},ARRAY[${live},${mention}]::text[])`;
  await check(false);
  await sql`UPDATE sources SET participation_mode='editorial' WHERE id=${src}`;
  await republishSource(src);
  const [gate] = await sql`SELECT count(*)::int AS waiting FROM selected_ledger WHERE article_id=${mention} AND visible_at > now()`;
  assert.equal(gate!.waiting, 0);
  await check(true);
});

test("a withdrawn item leaves the hot board and the hot APIs at once, not at the next ranking", async () => {
  const [story] = await sql<{ id: number }[]>`
    INSERT INTO stories (public_id, title, first_report_at, latest_at) VALUES (${randomUUID()}, ${`HOT-${T}`}, now() - interval '2 hours', now()) RETURNING id`;
  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`fact-${T}`}, ${story!.id}, ${`HOT-${T}`}) RETURNING id`;
  for (const id of [await article(), await article()]) {
    await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fact!.id}, ${id}, 'report')`;
    await sql`INSERT INTO story_signals (story_id, article_id, participant_key, source_id, kind, observed_at)
              VALUES (${story!.id}, ${id}, ${`participant-${id}`}, ${SOURCE}, 'editorial', now() - interval '1 hour')`;
    await publishArticle(id, released());
  }
  await computeHotRanking();
  const rep = (await latestHotRanking())!.entries.find((e) => e.storyId === story!.id)?.representativeItemId;
  assert.ok(rep, "the story is on the board with a representative item");
  const exits = ["/api/v1/hot-topics", "/api/site/hot"];
  const checkHot = async (visible: boolean) => {
    for (const answer of await callPublicationTool(MCP_NAMES.hot, {})) {
      assert.equal(answer.includes(rep!), visible);
    }
  };
  await checkHot(true);
  for (const url of exits) assert.ok((await get(url)).body.includes(rep!), `${url} shows the item before`);

  await setVisibility(rep!, { visibility: "withdrawn", reason: "test", version: 0 }, "test");
  await checkHot(false);
  for (const url of exits) assert.ok(!(await get(url)).body.includes(rep!), `${url} still shows the withdrawn item`);
});

test("item pages follow the live rule: unsummarised editorial items keep one, hot_signal items have none", async () => {
  const SIGNAL = `${SOURCE}-signal`;
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, site_fulltext, syndicate_fulltext, next_fetch_at)
            VALUES (${SIGNAL}, 'Test signal', 'rss', 'T1', 'hot_signal', true, false, '2100-01-01')`;
  const material = (sourceId: string, name: string) =>
    upsertMaterial({ sourceId, url: `https://example.com/${T}-${name}`, title: `${name} ${T}`, bodyText: BODY, bodyHtml: `<p>${BODY}</p>`, bodyStatus: "ok", via: "fetch", publishedAt: new Date() });
  // An editorial item the model never summarised, and a hot_signal item carrying an imported summary.
  const { articleId: plain } = await material(SOURCE, "plain");
  await publishArticle(plain);
  const { articleId: signal } = await material(SIGNAL, "signal");
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected)
            VALUES (${signal}, 1, 'replay', 'pass', 'industry', ${`信号-${T}`}, ${`SIGNAL-SUMMARY-${T}`}, 80, false)`;
  await publishArticle(signal);

  const page = await get(`/api/site/items/${plain}`);
  assert.equal(page.status, 200, "an unsummarised editorial item keeps its page");
  const detail = JSON.parse(page.body) as { summary: string | null; indexable: boolean; markdownAvailable: boolean };
  assert.deepEqual([detail.summary, detail.indexable, detail.markdownAvailable], [null, false, true], "noindex, with its body for export");
  assert.equal((await get(`/items/${plain}/markdown`)).status, 200);
  assert.equal((await get(`/api/site/items/${signal}`)).status, 404, "hot_signal material has no page");
  assert.equal((await get(`/items/${signal}/markdown`)).status, 404);

  const publicId = randomUUID();
  const [story] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title, first_report_at, latest_at) VALUES (${publicId}, ${`事件-${T}`}, now(), now()) RETURNING id`;
  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`f-${T}`}, ${story!.id}, ${`事实-${T}`}) RETURNING id`;
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fact!.id}, ${plain}, 'report'), (${fact!.id}, ${signal}, 'report')`;
  const storyPage = await get(`/api/site/stories/${publicId}`);
  assert.equal(storyPage.status, 200, "a story whose only page is unsummarised still has a page");
  assert.ok(storyPage.body.includes(plain), "it lists the unsummarised editorial report");
  assert.ok(!storyPage.body.includes(signal) && !storyPage.body.includes(`SIGNAL-SUMMARY-${T}`), "and not the hot_signal one");
});

test("an early release keeps the selected ledger in order", async () => {
  const x = await article();
  await publishArticle(x, released());
  const y = await article();
  await publishArticle(y); // still behind the release gate
  await setVisibility(x, { visibility: "withdrawn", reason: "test", version: 0 }, "test");
  await sql`UPDATE articles SET grouped_at = now() WHERE id = ${y}`;
  await publishArticle(y); // grouped: released now

  const [entry] = await sql<{ seq: number }[]>`SELECT max(seq)::int AS seq FROM selected_ledger WHERE article_id = ${y}`;
  assert.ok((await effectiveWatermark()) >= entry!.seq, "the sync watermark covers the released item");
  const snapshot = await get("/api/v1/selected/snapshot?fields=minimal&limit=1000");
  assert.ok(snapshot.body.includes(y), "released item is in the snapshot");
  assert.ok(!snapshot.body.includes(x), "withdrawn item is not");
});

test("a withdrawal waiting behind an unreleased item leaves new snapshots at once, and changes still carry both", async () => {
  const x = await article();
  await publishArticle(x, released());
  const y = await article();
  await publishArticle(y); // behind the release gate: the watermark stays before it
  await setVisibility(x, { visibility: "withdrawn", reason: "test", version: 0 }, "test");

  for (const url of ["/api/v1/selected/snapshot?fields=minimal&limit=1000"]) {
    const body = (await get(url)).body;
    assert.ok(!body.includes(x), `${url} still lists the withdrawn item`);
    assert.ok(!body.includes(y), `${url} lists an item before its release`);
  }
  // A client that saved this snapshot's watermark receives y and x's removal once y is released.
  const snapshot = JSON.parse((await get("/api/v1/selected/snapshot?fields=minimal&limit=1000")).body) as { cursor: string };
  await sql`UPDATE articles SET grouped_at = now() WHERE id = ${y}`;
  await publishArticle(y);
  const changes = JSON.parse((await get(`/api/v1/selected/changes?cursor=${encodeURIComponent(snapshot.cursor)}&limit=100`)).body) as {
    changes: Array<{ op: string; id?: string; item?: { id: string } }>;
  };
  const ours = changes.changes.map((c) => `${c.op}:${c.id ?? c.item?.id}`).filter((c) => c.endsWith(x) || c.endsWith(y));
  assert.deepEqual(ours, [`upsert:${y}`, `remove:${x}`]);
});

test("snapshots answer 304 to their own ETag", async () => {
  for (const url of ["/api/v1/selected/snapshot?fields=minimal&limit=1000"]) {
    const first = await get(url);
    assert.ok(first.etag, `${url} has an ETag`);
    assert.equal((await get(url, { "if-none-match": first.etag! })).status, 304, url);
  }
});

test("v1 story retains website content and fallback ordering without the website-only heat reads", async () => {
  const first = await article();
  const second = await article();
  await publishArticle(first, released());
  await publishArticle(second, released());
  const publicId = await storyFor(first);
  const [story] = await sql<{ id: number }[]>`SELECT id FROM stories WHERE public_id = ${publicId}`;
  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title)
    VALUES (${`v1-development-${T}`}, ${story!.id}, 'Latest development fallback') RETURNING id`;
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fact!.id}, ${second}, 'report')`;
  await sql`UPDATE publications SET published_at = now() - interval '1 hour' WHERE article_id = ${first}`;
  await sql`UPDATE stories SET first_report_at = NULL, latest_at = NULL WHERE id = ${story!.id}`;
  const site = JSON.parse((await get(`/api/site/stories/${publicId}`)).body);
  const v1 = JSON.parse((await get(`/api/v1/stories/${publicId}`)).body).story;
  assert.deepEqual({ publicId: v1.publicId, title: v1.title, sourceCount: v1.sourceCount, reportCount: v1.reportCount,
    firstReportAt: v1.firstReportAt, latestAt: v1.latestAt, digest: v1.digest, digestUpdatedAt: v1.digestUpdatedAt },
  { publicId: site.publicId, title: site.title, sourceCount: site.sourceCount, reportCount: site.reportCount,
    firstReportAt: site.firstReportAt, latestAt: site.latestAt, digest: site.digest, digestUpdatedAt: site.digestUpdatedAt });
  assert.equal(v1.latest, 'Latest development fallback');
  assert.deepEqual(v1.reports, site.timeline.slice(0, 50).map((r: any) => ({ id: r.id, title: r.title, summary: r.summary,
    source: { name: r.source.name, firstParty: r.source.firstParty }, publishedAt: r.publishedAt,
    publicationTime: r.publicationTime,
    links: { aihot: `${config.siteUrl}/items/${r.id}`, original: r.originalUrl } })));
  await sql`UPDATE publications SET visible_after = now() + interval '1 day' WHERE article_id = ${second}`;
  const gated = JSON.parse((await get(`/api/v1/stories/${publicId}`)).body).story;
  assert.deepEqual(gated.reports.map((r: any) => r.id), [first]);
  assert.equal(gated.latest, `FACT-${T}`);
});


test("unchanged republishing preserves freshness, while URL-only changes still reach the projection and ledger", async () => {
  const id = await article();
  await publishArticle(id, released());
  const state = async () => (await sql`SELECT xmin::text AS row_version, updated_at, revision, url FROM publications WHERE article_id = ${id}`)[0]!;
  const before = await state();
  const [ledger] = await sql`SELECT max(seq) AS seq FROM selected_ledger WHERE article_id = ${id}`;
  const unchanged = await publishArticle(id);
  assert.equal(unchanged!.changed, false);
  assert.equal(unchanged!.ledger, null);
  assert.deepEqual({ ...await state() }, { ...before }, "no new tuple or freshness timestamp for identical content");
  assert.equal((await sql`SELECT max(seq) AS seq FROM selected_ledger WHERE article_id = ${id}`)[0]!.seq, ledger!.seq);

  const url = `https://example.com/${T}-corrected`;
  await sql`UPDATE articles SET url = ${url} WHERE id = ${id}`;
  const result = await publishArticle(id);
  assert.equal(result!.changed, false, "URL is deliberately outside the presentation fingerprint");
  assert.equal(result!.ledger, "upsert", "the public URL change is still recorded for sync clients");
  const changed = await state();
  assert.equal(changed.url, url);
  assert.notEqual(changed.row_version, before.row_version);
  assert.ok(changed.updated_at >= before.updated_at);
  assert.equal(changed.revision, before.revision);
});

test("share images keep detail metadata and access rules while conditional reads avoid body hydration", async () => {
  const id = await article();
  await publishArticle(id, released());
  const d = JSON.parse((await get(`/api/site/items/${id}`)).body);
  const r = d.research as ResearchProfile | null;
  const kicker = r ? DOCUMENT_TYPES.find(v => v.key === r.documentType)?.label || "研究资料" : d.category ? CATEGORY_LABELS[d.category as keyof typeof CATEGORY_LABELS] : "AI 动态";
  const summary = r && r.status !== "ready" ? `${BASIS_LABELS[r.basis]}，研究方法、结果与证据阶段待确认。` : d.summary;
  const source = d.source.name.replace(/（[^）]*）\s*$/, "");
  const date = beijingDate(d.timelineAt);
  const card = { kicker, title: d.title, subtitle: summary, meta: `${source} · ${date}`,
    badge: null };
  const poster = { url: `${config.siteUrl}/items/${id}`, kicker, title: d.title, summary, source, date, score: null };
  const paths = [[`/og/items/${id}.png`, `"og-${ogEtag(card)}"`], [`/og/posters/${id}.png`, `"poster-${posterEtag(poster)}"`]];
  const queries: string[] = [];
  const previous = sql.options.debug;
  sql.options.debug = (_connection, query) => { queries.push(query); };
  try {
    for (const [path, etag] of paths) {
      const response = await get(path!, { "if-none-match": etag! });
      assert.equal(response.status, 304);
      assert.equal(response.etag, etag);
    }
    assert.equal(queries.filter(q => /AS fingerprint FROM sources/.test(q)).length, 2, "one current permission check per conditional image request");
    assert.equal(queries.length, 4, "two metadata reads and two lightweight permission checks");
    assert.ok(queries.every((q) => !/body_html|body_text|translations|fact_articles/.test(q)), "cards only load their public metadata");
  } finally { sql.options.debug = previous; }
  await sql`UPDATE publications SET visibility = 'summary-only' WHERE article_id = ${id}`;
  const limited = JSON.parse((await get(`/api/site/items/${id}`)).body);
  assert.equal(limited.readingMode, "summary-only");
  assert.equal(limited.research, null);
  assert.equal(limited.summary, d.summary);
  assert.equal(limited.category, d.category);
  const fallback = limited.category ? CATEGORY_LABELS[limited.category as keyof typeof CATEGORY_LABELS] : "AI 动态";
  const limitedEtags = [
    `"og-${ogEtag({ ...card, kicker: fallback, subtitle: limited.summary })}"`,
    `"poster-${posterEtag({ ...poster, kicker: fallback, summary: limited.summary })}"`,
  ];
  assert.ok(paths.some(([, etag], i) => etag !== limitedEtags[i]), "the fixture exercises a changed share representation");
  for (const [i, [path, old]] of paths.entries()) {
    const expected = limitedEtags[i]!;
    const prior = await get(path!, { "if-none-match": old! });
    assert.equal(prior.status, old === expected ? 304 : 200);
    assert.equal(prior.etag, expected);
    const current = await get(path!, { "if-none-match": expected });
    assert.equal(current.status, 304);
    assert.equal(current.etag, expected);
  }
  const allEtags = [...paths, ...paths.map(([path], i) => [path, limitedEtags[i]])];
  try {
    await changeSourcePermission({ participation_mode: "isolated" });
    for (const [path, etag] of allEtags) assert.equal((await get(path!, { "if-none-match": etag! })).status, 404, "cached share images cannot bypass current source isolation");
  } finally { await changeSourcePermission({ participation_mode: "editorial" }); }
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${id}`;
  for (const [path, etag] of allEtags) assert.equal((await get(path!, { "if-none-match": etag! })).status, 404, "cached ETags never bypass current visibility");
});

test("minimal sync projection preserves snapshot fields, pagination bindings and ordered changes", async () => {
  const id = await article();
  await publishArticle(id, released());
  await publishArticle(await article(), released());
  const full = JSON.parse((await get('/api/v1/selected/snapshot?fields=default&limit=1000')).body);
  const minimal = JSON.parse((await get('/api/v1/selected/snapshot?fields=minimal&limit=1000')).body);
  const project = (i: any) => ({ id: i.id, title: i.title, source: i.source, publishedAt: i.publishedAt,
    ...(i.publicationTime ? { publicationTime: i.publicationTime } : {}),
    discoveredAt: i.discoveredAt, category: i.category, score: i.score, selected: i.selected, links: { aihot: i.links.aihot } });
  assert.deepEqual(minimal.items, full.items.map(project));
  assert.ok(minimal.items.some((i: any) => i.id === id));
  for (const fields of ['default', 'minimal']) {
    const first = JSON.parse((await get(`/api/v1/selected/snapshot?limit=1${fields === 'minimal' ? '&fields=minimal' : ''}`)).body);
    assert.ok(first.nextPage);
    const response = await get(`/api/v1/selected/snapshot?limit=1000&page=${encodeURIComponent(first.nextPage)}`);
    assert.equal(response.status, 200, 'continuations inherit the projection from the page token');
    const next = JSON.parse(response.body);
    assert.equal(next.fields, fields);
    assert.equal(next.cursor, first.cursor);
    assert.equal(next.asOf, first.asOf);
    assert.equal(next.hasMore, false);
    assert.deepEqual([...first.items, ...next.items], fields === 'minimal' ? minimal.items : full.items);
  }
  const firstPage = JSON.parse((await get('/api/v1/selected/snapshot?fields=minimal&limit=1')).body);
  assert.ok(firstPage.nextPage);
  assert.equal((await get(`/api/v1/selected/snapshot?fields=default&page=${encodeURIComponent(firstPage.nextPage)}`)).status, 400, 'page tokens stay bound to the requested projection');
  await sql`UPDATE analyses SET title_zh = 'Updated sync title', summary_zh = ${'large summary '.repeat(200)} WHERE article_id = ${id}`;
  await publishArticle(id, released());
  const getChanges = async (cursor: string) => {
    const response = await get(`/api/v1/selected/changes?cursor=${encodeURIComponent(cursor)}&limit=100`);
    assert.equal(response.status, 200, response.body);
    return JSON.parse(response.body);
  };
  const fullChanges = await getChanges(full.cursor);
  const minimalChanges = await getChanges(minimal.cursor);
  assert.deepEqual(minimalChanges.changes, fullChanges.changes.map((c: any) => c.op === 'upsert' ? { ...c, item: project(c.item) } : c));
  assert.equal(minimalChanges.changes.find((c: any) => c.item?.id === id)?.item.title, 'Updated sync title');
  await setVisibility(id, { visibility: 'withdrawn', reason: 'sync test', version: 0 }, 'test');
  const removed = await getChanges(minimalChanges.cursor);
  assert.ok(removed.changes.some((c: any) => c.op === 'remove' && c.id === id));
});

async function changeSourcePermission(patch: Record<string, unknown>) {
  const [source] = await sql<{ updated_at: Date }[]>`SELECT updated_at FROM sources WHERE id = ${SOURCE}`;
  await updateSource(SOURCE, { patch, version: source!.updated_at.toISOString(), reason: "permission boundary fixture" }, "test");
}

test("withdrawing full-text permission takes effect in detail, Markdown, RSS and body search before republishing", async () => {
  const id = await article();
  await publishArticle(id, released());
  const term = `FULLTEXT-${T}`;
  assert.ok((await get(`/api/site/items/${id}`)).body.includes(term));
  assert.ok((await get(`/items/${id}/markdown`)).body.includes(term));
  assert.ok((await get("/feed/full.xml")).body.includes(term));
  assert.ok((await get(`/api/v1/items?mode=all&q=${term}`)).body.includes(id));
  assert.ok((await get(`/api/site/pool?tab=relevance&q=${term}`)).body.includes(id));
  try {
    await changeSourcePermission({ site_fulltext: false });
    const [projection] = await sql<{ body_mode: string; syndicate: boolean }[]>`SELECT body_mode, syndicate FROM publications WHERE article_id = ${id}`;
    assert.equal(projection!.body_mode, "full", "the worker has not re-derived this projection");
    const detail = await get(`/api/site/items/${id}`);
    assert.equal(detail.status, 200);
    assert.equal(JSON.parse(detail.body).body, null);
    assert.ok(detail.body.includes(`SUMMARY-${n}-${T}`), "licensed summaries remain readable");
    assert.ok(!(await get(`/items/${id}/markdown`)).body.includes(term));
    assert.ok(!(await get("/feed/full.xml")).body.includes(term));
    assert.ok(!(await get(`/api/v1/items?mode=all&q=${term}`)).body.includes(id), "a stale body index cannot reveal matching text");
    assert.ok(!(await get(`/api/site/pool?tab=relevance&q=${term}`)).body.includes(id));
    assert.ok(!(await get(`/api/site/pool?tab=relevance&q=${term}%20FULLTEXT`)).body.includes(id), "the unsplit relevance path also enforces permission");
  } finally {
    await sql`UPDATE sources SET site_fulltext = true WHERE id = ${SOURCE}`;
  }
  assert.ok((await get(`/api/site/items/${id}`)).body.includes(term), "restoring current permission permits the still-valid projection");
});

test("withdrawing RSS redistribution keeps licensed website full text while full RSS immediately falls back to a summary", async () => {
  const id = await article();
  await publishArticle(id, released());
  const term = `FULLTEXT-${T}`;
  try {
    await changeSourcePermission({ syndicate_fulltext: false });
    assert.ok((await get(`/api/site/items/${id}`)).body.includes(term));
    assert.ok((await get(`/items/${id}/markdown`)).body.includes(term));
    const feed = (await get("/feed/full.xml")).body;
    assert.ok(feed.includes(id) && !feed.includes(term));
  } finally {
    await sql`UPDATE sources SET syndicate_fulltext = true WHERE id = ${SOURCE}`;
  }
  assert.ok((await get("/feed/full.xml")).body.includes(term));
});

test("isolating a source hides stale projected items and old sync upserts before the queued republish without suppressing an independent source", async () => {
  const controlSource = `${SOURCE}-permission-control`;
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, site_fulltext, syndicate_fulltext, next_fetch_at)
    VALUES (${controlSource}, 'Permission control', 'rss', 'T1', 'editorial', true, true, '2100-01-01')`;
  const cursor = JSON.parse((await get("/api/v1/selected/snapshot?limit=1000")).body).cursor;
  const id = await article(), control = await article(controlSource);
  await publishArticle(id, released());
  await publishArticle(control, released());
  const story = await storyFor(id);
  const reportKey = "2099-12-30";
  await sql`INSERT INTO reports (kind,key,window_start,window_end,content,generated_at,origin)
    VALUES ('daily',${reportKey},now()-interval '1 day',now(),${sql.json({ sections: [{ label: 'Fixture', items: [
      { itemId: id, title: 'Restricted fixture', summary: 'RESTRICTED-CITATION', sourceUrl: 'https://example.com/restricted', sourceName: 'Test' },
      { itemId: control, title: 'Control fixture', summary: 'CONTROL-CITATION', sourceUrl: 'https://example.com/control', sourceName: 'Control' },
    ] }], flashes: [] } as never)},now(),'manual')
    ON CONFLICT (kind,key) DO UPDATE SET content=EXCLUDED.content`;
  assert.ok((await get("/api/v1/items?mode=selected")).body.includes(id));
  try {
    await changeSourcePermission({ participation_mode: "isolated" });
    const [projection] = await sql<{ visibility: string; selected: boolean }[]>`SELECT visibility,selected FROM publications WHERE article_id=${id}`;
    assert.deepEqual({ ...projection! }, { visibility: "public", selected: true }, "the original public projection is intentionally still stale");
    for (const url of ["/api/v1/items?mode=selected", "/api/v1/items?mode=all", "/api/v1/selected/snapshot?fields=default&limit=1000", "/api/v1/selected/snapshot?fields=minimal&limit=1000", "/feed.xml", "/feed/full.xml", "/feed/all.xml", "/api/site/pool"]) {
      const response = await get(url);
      assert.equal(response.status, 200, response.body);
      assert.ok(!response.body.includes(id), `${url} still sends the isolated item`);
      assert.ok(response.body.includes(control), `${url} unexpectedly suppresses the independent source`);
    }
    for (const url of [`/api/site/items/${id}`, `/api/site/items/${id}/original`, `/items/${id}/markdown`, `/api/site/stories/${story}`, `/api/v1/stories/${story}`]) {
      assert.equal((await get(url)).status, 404, url);
    }
    const changed = await get(`/api/v1/selected/changes?limit=100&cursor=${encodeURIComponent(cursor)}`);
    assert.equal(changed.status, 409);
    assert.equal(JSON.parse(changed.body).code, "snapshot_required");
    for (const url of [`/api/site/reports/daily/${reportKey}`, `/api/v1/dailies/${reportKey}`]) {
      const response = await get(url);
      assert.ok(!response.body.includes("RESTRICTED-CITATION") && response.body.includes("CONTROL-CITATION"), url);
    }
  } finally {
    await changeSourcePermission({ participation_mode: "editorial" });
    await sql`DELETE FROM reports WHERE kind = 'daily' AND key = ${reportKey}`;
  }
  assert.ok((await get("/api/v1/items?mode=selected")).body.includes(id), "restoring the source permits the unchanged public projection");
  assert.equal((await get(`/api/site/items/${id}`)).status, 200);
});

test("temporary isolation and restoration before republishing invalidates both epochs without inventing ledger operations", async () => {
  const prior = JSON.parse((await get("/api/v1/selected/snapshot?limit=1000")).body);
  const id = await article();
  await publishArticle(id, released());
  const first = JSON.parse((await get("/api/v1/selected/snapshot?limit=1")).body);
  assert.ok(first.nextPage, "fixture has enough selected rows to test continuation invalidation");
  const [before] = await sql<{ seq: number; in_set: boolean; payload_hash: string }[]>`
    SELECT st.in_set, st.payload_hash, (SELECT coalesce(max(seq),0)::int FROM selected_ledger WHERE article_id=${id}) AS seq
    FROM selected_state st WHERE st.article_id=${id}`;
  let isolatedCursor: string;
  try {
    await changeSourcePermission({ participation_mode: "isolated" });
    assert.equal((await get(`/api/v1/selected/changes?cursor=${encodeURIComponent(prior.cursor)}`)).status, 409);
    assert.equal((await get(`/api/v1/selected/changes?cursor=${encodeURIComponent(first.cursor)}`)).status, 409, "even a watermark past the old upsert must reset");
    assert.equal((await get(`/api/v1/selected/snapshot?page=${encodeURIComponent(first.nextPage)}`)).status, 400);
    const isolated = await get("/api/v1/selected/snapshot?limit=1000");
    assert.ok(!isolated.body.includes(id));
    isolatedCursor = JSON.parse(isolated.body).cursor;
  } finally {
    await changeSourcePermission({ participation_mode: "editorial" });
  }
  assert.equal((await get(`/api/v1/selected/changes?cursor=${encodeURIComponent(isolatedCursor!)}`)).status, 409, "the temporary empty snapshot cannot silently miss the restored item");
  await republishSource(SOURCE);
  const [after] = await sql<{ seq: number; in_set: boolean; payload_hash: string }[]>`
    SELECT st.in_set, st.payload_hash, (SELECT coalesce(max(seq),0)::int FROM selected_ledger WHERE article_id=${id}) AS seq
    FROM selected_state st WHERE st.article_id=${id}`;
  assert.deepEqual({ ...after! }, { ...before! }, "restoration with an unchanged selected payload does not emit a compensating upsert");
  const restored = await get("/api/v1/selected/snapshot?limit=1000");
  assert.ok(restored.body.includes(id));
  const changes = await get(`/api/v1/selected/changes?cursor=${encodeURIComponent(JSON.parse(restored.body).cursor)}`);
  assert.equal(changes.status, 200);
});

test("current full-text permission also gates X text, translations and quoted posts on old website and Markdown exits", async () => {
  const id = await article();
  try {
    const text = `X-FULL-${T}`, quote = `X-QUOTE-${T}`, translated = `X-TRANSLATED-${T}`;
    await sql`UPDATE articles SET x_post=${sql.json({ tweetId: '123456789', authorName: 'Fixture', handle: 'fixture', text,
      quoted: { authorName: 'Quoted', handle: 'quoted', text: quote, url: 'https://x.com/quoted/status/123456788' } })} WHERE id=${id}`;
    await sql`INSERT INTO translations (article_id,revision,body_html,body_text,origin) VALUES (${id},1,${'<p>'+translated+'</p>'},${translated},'source')`;
    await publishArticle(id, released());
    assert.ok((await get(`/api/site/items/${id}/original`)).body.includes(text));
    assert.ok((await get(`/items/${id}/markdown`)).body.includes(quote));
    try {
      await changeSourcePermission({ site_fulltext: false });
      const response = await get(`/api/site/items/${id}`);
      assert.equal(response.status, 200);
      assert.equal(JSON.parse(response.body).body, null);
      assert.equal(JSON.parse(response.body).x, null);
      for (const url of [`/api/site/items/${id}/original`, `/items/${id}/markdown`, "/api/site/pool"]) {
        const body = (await get(url)).body;
        assert.ok(!body.includes(text) && !body.includes(quote) && !body.includes(translated), url);
      }
    } finally { await changeSourcePermission({ site_fulltext: true }); }
    assert.ok((await get(`/items/${id}/markdown`)).body.includes(text));
  } finally {
    // The shared test database is also scanned by translateQuotes(). Do not leave this
    // selected X quote as unrelated work for the later shutdown/receipt test.
    await sql`UPDATE articles SET x_post=NULL WHERE id=${id}`;
    await setVisibility(id, { visibility:"withdrawn",reason:"X permission fixture cleanup",version:0 }, "test");
  }
  const quoteCandidates = await sql`
    SELECT p.article_id FROM publications p JOIN articles a ON a.id=p.article_id
    WHERE p.article_id=${id} AND p.channel='x' AND p.selected AND p.visibility='public' AND p.body_mode='full'
      AND p.discovered_at > now()-interval '3 days'
      AND substring(a.x_post->'quoted'->>'url' from '/status/([0-9]+)') IS NOT NULL
      AND coalesce(a.x_post->'quoted'->>'text','') <> ''`;
  assert.equal(quoteCandidates.length,0,"the cleaned permission fixture cannot enter later quote-translation scans");
});

test("warmed public caches and conditional requests observe source permission changes across processes before republishing", async () => {
  const controlSource = `${SOURCE}-cache-control`;
  await sql`INSERT INTO sources (id,name,kind,tier,participation_mode,site_fulltext,syndicate_fulltext,next_fetch_at)
    VALUES (${controlSource},'Cache control','rss','T1','editorial',true,true,'2100-01-01')`;
  const id = await article(), control = await article(controlSource);
  const stories = [await storyFor(id), await storyFor(control)];
  await sql`UPDATE articles SET media=${sql.json([{ kind:'image',url:'https://example.com/permission-cover.png',width:800,height:600 }])} WHERE id IN (${id},${control})`;
  await publishArticle(id, released()); await publishArticle(control, released());
  const storyRows = await sql<{ id: number; public_id: string }[]>`SELECT id,public_id::text FROM stories WHERE public_id=ANY(${stories}::uuid[])`;
  const reportKey = '2099-12-29', topic = `cache-permission-${T}`, topicTag = `permission:${T}`;
  await sql`UPDATE publications SET tags=ARRAY[${topicTag}] WHERE article_id IN (${id},${control})`;
  await sql`INSERT INTO topics (slug,name,grp,tags,definition,related,position) VALUES (${topic},'Permission cache','field',ARRAY[${topicTag}],'Fixture','{}',999)`;
  await sql`INSERT INTO reports (kind,key,window_start,window_end,content,generated_at,origin)
    VALUES ('daily',${reportKey},now()-interval '1 day',now(),${sql.json({ lead: { title:'CACHE-RESTRICTED-HEADLINE', leadParagraph:'REPRINT-OF-RESTRICTED-SUMMARY' }, sections:[{label:'Fixture',items:[
      { itemId:id,title:'CACHE-RESTRICTED-HEADLINE',summary:'CACHE-RESTRICTED-SUMMARY',sourceUrl:'https://example.com/restricted',sourceName:'Test' },
      { itemId:control,title:'CACHE-CONTROL-HEADLINE',summary:'CACHE-CONTROL-SUMMARY',sourceUrl:'https://example.com/control',sourceName:'Control' },
    ]}],flashes:[] } as never)},now(),'manual')`;
  const entries = [id,control].map((item,i) => {
    const story = storyRows.find(row=>row.public_id===stories[i])!;
    return { rank:i+1,storyId:Number(story.id),storyPublicId:story.public_id,title:`CACHE-HOT-${i}-${T}`,heat:10,
      trend:'flat',trendPct:0,badges:[],participantCount:1,sourceCount:1,signalCount:0,reportCount:1,
      sourceNames:[i?'Cache control':'Test publication'],latestAt:new Date().toISOString(),firstReportAt:new Date().toISOString(),
      representativeItemId:item,representativeUrl:'https://example.com/fixture',representativeSource:i?'Cache control':'Test publication',
      participants:[{name:i?'Cache control':'Test publication',kind:'editorial',tier:'T1'}] };
  });
  const [ranking] = await sql<{ id:number }[]>`INSERT INTO hot_rankings (computed_at,rule_version,entries,published)
    VALUES (now(),'permission-cache-fixture',${sql.json(entries)},true) RETURNING id`;
  try {
    const warmedHot = await get('/api/site/hot');
    assert.ok(JSON.parse(warmedHot.body).entries.find((e:any)=>e.representative?.id===id)?.cover);
    assert.ok((await get('/api/v1/hot-topics')).body.includes(id));
    const warmedTopics = await get('/api/site/topics');
    assert.equal(JSON.parse(warmedTopics.body).topics.find((t:any)=>t.slug===topic).total,2);
    const warmedReports = await get('/api/v1/dailies');
    assert.ok(warmedReports.body.includes('CACHE-RESTRICTED-HEADLINE'));
    const warmedStats = await get('/api/site/stats'); assert.ok(warmedStats.body.includes(id));
    const callMcp = async () => {
      const response = await app.inject({ method:'POST',url:'/api/mcp',headers:{host:'localhost','content-type':'application/json',accept:'application/json, text/event-stream','mcp-protocol-version':'2025-03-26'},
        payload:{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:MCP_NAMES.latest,arguments:{mode:'selected',window:'24h',limit:30}}} });
      assert.equal(response.statusCode,200,response.body); return response.body;
    };
    assert.ok((await callMcp()).includes(id));
    const warmedSitemap = await get('/sitemap.xml'); assert.ok(warmedSitemap.body.includes(id));
    // Simulate a second process: no in-process updateSource callback, only persisted permission changes.
    await sql`UPDATE sources SET site_fulltext=false,updated_at=clock_timestamp() WHERE id=${SOURCE}`;
    const withoutPicture = JSON.parse((await get('/api/site/hot', {'if-none-match':warmedHot.etag!})).body);
    assert.equal(withoutPicture.entries.find((e:any)=>e.representative?.id===id)?.cover,null);
    assert.ok(withoutPicture.entries.find((e:any)=>e.representative?.id===control)?.cover);
    await changeSourcePermission({ site_fulltext:true });
    const restoredPicture = JSON.parse((await get('/api/site/hot')).body);
    assert.ok(restoredPicture.entries.find((e:any)=>e.representative?.id===id)?.cover);
    await changeSourcePermission({ participation_mode:'isolated' });
    for (const url of ['/api/site/hot','/api/v1/hot-topics']) {
      const response = await get(url); assert.ok(!response.body.includes(id) && response.body.includes(control),url);
    }
    const topics = await get('/api/site/topics', {'if-none-match':warmedTopics.etag!});
    assert.equal(topics.status,200); assert.equal(JSON.parse(topics.body).topics.find((t:any)=>t.slug===topic).total,1);
    const reports = await get('/api/v1/dailies', {'if-none-match':warmedReports.etag!});
    assert.ok(!reports.body.includes('REPRINT-OF-RESTRICTED-SUMMARY'));
    assert.equal(reports.status,200); assert.ok(!reports.body.includes('CACHE-RESTRICTED-HEADLINE') && reports.body.includes('CACHE-CONTROL-HEADLINE'));
    const stats = await get('/api/site/stats', {'if-none-match':warmedStats.etag!});
    assert.equal(stats.status,200); assert.ok(!stats.body.includes(id) && stats.body.includes(control));
    const mcp = await callMcp(); assert.ok(!mcp.includes(id) && mcp.includes(control),"a warmed MCP answer cannot outlive source isolation");
    const sitemap = await get('/sitemap.xml', {'if-none-match':warmedSitemap.etag!});
    assert.equal(sitemap.status,200); assert.ok(!sitemap.body.includes(id) && sitemap.body.includes(control));
    const [sameRanking] = await sql<{ id:number }[]>`SELECT id FROM hot_rankings WHERE published ORDER BY computed_at DESC LIMIT 1`;
    assert.equal(sameRanking!.id,ranking!.id,"all read boundaries changed without a new ranking or republish");
  } finally {
    await changeSourcePermission({ participation_mode:'editorial',site_fulltext:true });
    await sql`DELETE FROM hot_rankings WHERE id=${ranking!.id}`;
    await sql`DELETE FROM reports WHERE kind='daily' AND key=${reportKey}`;
    await sql`DELETE FROM topics WHERE slug=${topic}`;
  }
});

test("compact report index counts section entries and never uses a flash or restricted lead as a fallback", async () => {
  const open = await article(), gone = await article();
  await publishArticle(open, released());
  await publishArticle(gone, released());
  await setVisibility(gone, { visibility: "withdrawn", reason: "test", version: 0 }, "test");
  const intro = { title: "Old synthesis", leadParagraph: "Old paragraph" };
  const hidden = { itemId: gone, title: "Withdrawn" };
  const first = { itemId: open, title: "First available", summary: "No excerpt in index" };
  const old = { itemId: "outside-import", title: "Earlier edition" };
  const fixtures = [
    ["daily", "2097-11-08", { lead: intro, sections: [{ items: [hidden] }, { items: [first, old, first] }] }, 4, "First available", true],
    ["daily", "2097-11-07", { lead: intro, sections: [{ items: [old, first] }], flashes: [hidden] }, 2, "Earlier edition", true],
    ["daily", "2097-11-06", { sections: [{ items: [hidden] }], flashes: [first] }, 1, null, true],
    ["daily", "2097-11-05", { lead: intro, flashes: [hidden] }, 0, null, false],
    ["daily", "2097-11-04", { sections: [{ items: [{ title: "No id" }, hidden] }] }, 2, "No id", false],
    ["daily", "2097-11-03", { sections: [{ items: [{ itemId: open }, first] }] }, 2, null, true],
    ["daily", "2097-11-02", { lead: { title: "New synthesis", leadParagraph: "New paragraph" }, sections: [{ items: [first] }] }, 1, "New synthesis", true],
    ["weekly", "2097-W45", { headline: "Old synthesis", themes: [{ storyRefs: [hidden, first] }] }, 2, "First available", true],
    ["monthly", "2097-11", { title: "Fixture 月报 · 2097-11", themes: [{ storyRefs: [old] }] }, 1, "Earlier edition", false],
    ["monthly", "2097-10", { headline: "New headline", themes: [{ storyRefs: [first] }] }, 1, "New headline", true],
  ] as const;
  const inserted: [string, string][] = [];
  const generated = new Map<string, string>();
  try {
    // Insert in the opposite order so the index must explicitly sort by issue key.
    for (const [i, [kind, key, content]] of [...fixtures].reverse().entries()) {
      const stamp = new Date(Date.UTC(2026, 0, 1, 0, i, 3, 456));
      await sql`INSERT INTO reports(kind,key,window_start,window_end,content,generated_at,origin)
        VALUES (${kind},${key},now()-interval '1 day',now(),${sql.json(content as never)},${stamp},'manual')`;
      inserted.push([kind, key]);
      generated.set(key, stamp.toISOString());
    }
    for (const kind of ["daily", "weekly", "monthly"] as const) {
      const rows = await reportIndexRows(kind, 400);
      const expected = fixtures.filter(([type]) => type === kind)
        .map(([, key, , count, title, hasPublicItems]) => ({
          key, generatedAt: generated.get(key), count, title, hasPublicItems,
          leadParagraph: key === "2097-11-02" ? "New paragraph" : null,
        }));
      assert.deepEqual(rows.filter(row => generated.has(row.key)), expected, kind);
    }
    assert.deepEqual(await reportIndexRows("daily", 0), []);
  } finally {
    for (const [kind, key] of inserted) await sql`DELETE FROM reports WHERE kind=${kind} AND key=${key}`;
  }
});

test("brief navigation distinguishes live citations from headings, old references and withdrawn items", async () => {
  const open = await article(), gone = await article();
  await publishArticle(open, released());
  await publishArticle(gone, released());
  await setVisibility(gone, { visibility: "withdrawn", reason: "test", version: 0 }, "test");
  const ref = (itemId: string) => ({ itemId, title: "Fixture", summary: "Body", sourceUrl: "https://example.com/ref" });
  const fixtures = [
    ["daily", "2098-11-17", { lead: { title: "Intro" }, sections: [{ items: [ref(gone)] }] }, false],
    ["daily", "2098-11-16", { sections: [{ items: [ref(gone), ref(open)] }] }, true],
    ["daily", "2098-11-15", { flashes: [ref(open)] }, true],
    ["daily", "2098-11-14", { sections: [{ items: [ref("not-in-this-edition")] }] }, false],
    ["weekly", "2098-W46", { themes: [{ storyRefs: [ref(open)] }] }, true],
    ["monthly", "2098-11", { themes: [{ storyRefs: [ref(gone)] }] }, false],
    ["monthly", "2098-10", { overview: "Intro" }, false],
  ] as const;
  const inserted: [string, string][] = [];
  try {
    for (const [kind, key, content] of fixtures) {
      await sql`INSERT INTO reports(kind,key,window_start,window_end,content,generated_at,origin)
        VALUES (${kind},${key},now()-interval '1 day',now(),${sql.json(content as never)},now(),'manual')`;
      inserted.push([kind, key]);
    }
    for (const mode of ["isolated", "editorial"] as const) {
      await changeSourcePermission({ participation_mode: mode });
      for (const [kind, key, , expected] of fixtures) {
        const nav = await get(`/api/site/reports/${kind}/navigation/${key}`);
        assert.equal(nav.status, 200);
        const entry = JSON.parse(nav.body).items.find((row: { key: string }) => row.key === key);
        assert.equal(!!entry.hasPublicItems, expected && mode === "editorial", key);
        assert.ok(!nav.body.includes(open) && !nav.body.includes(gone));
      }
    }
    const month = JSON.parse((await get("/api/site/reports/daily/months/2098-11")).body).items;
    const row = (key: string) => month.find((entry: { key: string }) => entry.key === key);
    assert.equal(row("2098-11-16").count, 2);
    assert.equal(row("2098-11-16").hasPublicItems, true);
    assert.equal(row("2098-11-15").count, 0);
    assert.equal(row("2098-11-15").hasPublicItems, true);
    assert.equal(row("2098-11-17").hasPublicItems, undefined);
    const latest = JSON.parse((await get("/api/site/reports/daily/latest-page")).body);
    assert.equal(latest.index.find((e: { key: string }) => e.key === "2098-11-16").hasPublicItems, true);
    const items = JSON.parse((await get("/api/site/reports/daily")).body).items;
    assert.equal(items.find((e: { key: string }) => e.key === "2098-11-17").count, 1);
    assert.equal(items.find((e: { key: string }) => e.key === "2098-11-15").count, 0);
  } finally {
    await changeSourcePermission({ participation_mode: "editorial" });
    for (const [kind, key] of inserted) await sql`DELETE FROM reports WHERE kind=${kind} AND key=${key}`;
  }
});

test("report responses require revalidation on GET, HEAD and conditional reuse", async () => {
  const key = "2097-10-05";
  const content = { sections: [], flashes: [], lead: { title: "Test report" } };
  await sql`INSERT INTO reports(kind,key,window_start,window_end,content,generated_at,origin)
    VALUES ('daily',${key},now()-interval '1 day',now(),${sql.json(content as never)},now(),'manual')`;
  try {
    const reportPaths = [
      "/api/v1/dailies", "/api/v1/dailies/latest", `/api/v1/dailies/${key}`, "/feed/daily.xml",
      "/api/site/reports/daily", "/api/site/reports/daily/latest-page", `/api/site/reports/daily/${key}`,
      `/api/site/reports/daily/navigation/${key}`, `/api/site/reports/daily/months/${key.slice(0, 7)}`,
    ];
    for (const url of reportPaths) {
      const tag = (await get(url)).etag;
      assert.ok(tag, url);
      for (const method of ["GET", "HEAD"] as const) {
        for (const conditional of [false, true]) {
          const res: import("fastify").LightMyRequestResponse = await app.inject({ method, url, headers: conditional ? { "if-none-match": tag } : {} });
          assert.equal(res.statusCode, conditional ? 304 : 200, url);
          assert.equal(res.headers.etag, tag, url);
          assert.equal(res.headers["cache-control"], "public, no-cache, must-revalidate", url);
          assert.equal(res.headers["x-accel-expires"], "0", url);
          if (conditional || method === "HEAD") assert.equal(res.body, "", url);
        }
      }
    }
    for (const url of ["/feed.xml", "/feed/all.xml", "/api/v1/items"]) {
      const res = await app.inject({ method: "GET", url });
      assert.match(String(res.headers["cache-control"]), /max-age=[1-9]/, url);
      assert.equal(res.headers["x-accel-expires"], undefined, url);
    }
    const og = await app.inject({ method: "GET", url: `/og/reports/daily/${key}.png` });
    assert.equal(og.statusCode, 200);
    assert.equal(og.headers["cache-control"], "public, no-cache, must-revalidate");
    assert.equal(og.headers["x-accel-expires"], "0");
    const conditionalImage = (etag: string) => app.inject({
      method: "GET", url: `/og/reports/daily/${key}.png`, headers: { "if-none-match": etag },
    });
    assert.equal((await conditionalImage(String(og.headers.etag))).statusCode, 304);
  } finally {
    await sql`DELETE FROM reports WHERE kind='daily' AND key=${key}`;
  }
});

test("summary restrictions include legacy groups, highlights and reading-order metadata", async () => {
  const open = await article(), gone = await article();
  await publishArticle(open, released());
  await publishArticle(gone, released());
  await setVisibility(gone, { visibility: "withdrawn", reason: "test", version: 0 }, "test");
  const item = { itemId: open, title: "Remaining entry" };
  const lead = { title: "Prior synthesis", leadParagraph: "Prior summary" };
  const issues = [
    // Legacy issues can combine both shapes. The other format's references
    // can invalidate the synthesis, but do not count as visible items.
    ["daily", "2097-09-18", { sections: { items: item }, themes: { storyRefs: { itemId: gone } }, lead }, true, true],
    ["weekly", "2097-W36", { themes: { storyRefs: item }, sections: { items: { itemId: gone } }, headline: lead.title, overview: lead.leadParagraph }, true, true],
    ["daily", "2097-09-19", { flashes: { itemId: gone }, lead }, true, false],
    ["daily", "2097-09-21", { sections: [{ items: [item] }], themes: [{ storyRefs: [{ itemId: gone }] }], lead }, true, true],
    ["weekly", "2097-W37", { themes: [{ storyRefs: [item] }], sections: [{ items: [{ itemId: gone }] }], headline: lead.title, overview: lead.leadParagraph }, true, true],
    ["monthly", "2097-08", { sections: [{ items: [{ itemId: gone }, item] }], headline: lead.title, overview: lead.leadParagraph }, true, false],
    ["daily", "2097-09-22", { themes: [{ storyRefs: [item] }], lead }, false, false],
    ["daily", "2097-09-24", { sections: [{ items: [item] }], highlights: [gone], lead }, true, true],
    ["weekly", "2097-W39", { themes: [{ storyRefs: [item] }], storyOrder: [gone, open], headline: lead.title, overview: lead.leadParagraph }, true, true],
    ["monthly", "2097-09", { storyOrder: [gone, open], headline: lead.title, overview: lead.leadParagraph }, true, false],
    ["daily", "2097-09-25", { highlights: [open, "legacy-import"], lead }, false, false],
    ["weekly", "2097-W38", { themes: [{ storyRefs: [item] }], storyOrder: [open], headline: lead.title, overview: lead.leadParagraph }, false, true],
    ["daily", "2097-09-26", { sections: [{ items: [item] }], highlights: [open], note: gone, lead }, false, true],
  ] as const;
  const inserted: [string, string][] = [];
  try {
    const checks: boolean[] = [];
    for (const [kind, key, content, restricted, hasItems] of issues) {
      await sql`INSERT INTO reports(kind,key,window_start,window_end,content,generated_at,origin)
        VALUES (${kind},${key},now()-interval '1 day',now(),${sql.json(content as never)},now(),'manual')`;
      inserted.push([kind, key]);
      const row = (await reportIndexRows(kind, 400)).find(entry => entry.key === key);
      assert.ok(row);
      assert.equal(row.count, hasItems ? 1 : 0);
      assert.equal(row.hasPublicItems, hasItems);
      checks.push(row.title === (restricted ? (hasItems ? item.title : null) : lead.title));
      checks.push(row.leadParagraph === (kind === "daily" && !restricted ? lead.leadParagraph : null));
      const detail = await loadReport(kind, key);
      assert.ok(detail);
      checks.push(restricted ? detail.lead === null && detail.overview === null : detail.lead?.title === lead.title);
      if (kind === "daily") {
        const v1 = await v1Daily(key);
        assert.ok(v1);
        checks.push(restricted ? v1.report.lead === null : v1.report.lead?.title === lead.title);
      }
    }
    assert.deepEqual(checks, checks.map(() => true));
  } finally {
    for (const [kind, key] of inserted) await sql`DELETE FROM reports WHERE kind=${kind} AND key=${key}`;
  }
});

test("report lists recheck citations and edits before honoring stale validators", async () => {
  const id = await article();
  await sql`UPDATE analyses SET selected = false WHERE article_id = ${id}`;
  await publishArticle(id, released());
  const key = "2099-12-30";
  const issue = (marker: string) => ({
    sections: [{ items: [{ itemId: id, title: "Citation" }] }],
    lead: { title: marker, leadParagraph: marker },
  });
  await sql`INSERT INTO reports(kind,key,window_start,window_end,content,generated_at,origin)
    VALUES ('daily',${key},now()-interval '1 day',now(),${sql.json(issue("FirstSynthesis"))},now(),'manual')`;
  try {
    const urls = [
      "/api/v1/dailies", "/api/site/reports/daily", "/feed/daily.xml",
      `/api/site/reports/daily/navigation/${key}`, "/api/site/reports/daily/months/2099-12",
    ];
    const previous = new Map<string, string>();
    async function verify(expected: "FirstSynthesis" | "EditedSynthesis" | null) {
      for (const url of urls) {
        const tag = previous.get(url);
        const res = await get(url, tag ? { "if-none-match": tag } : {});
        assert.equal(res.status, 200, url);
        assert.ok(res.etag, url);
        assert.notEqual(res.etag, tag, url);
        previous.set(url, res.etag);
        if (expected) assert.ok(res.body.includes(expected), url);
        if (expected !== "FirstSynthesis") assert.doesNotMatch(res.body, /FirstSynthesis/, url);
      }
    }
    await verify("FirstSynthesis");
    // Simulate a separate worker updating eligibility without a local cache reset.
    await sql`UPDATE publications SET eligible = false WHERE article_id = ${id}`;
    await verify(null);
    await sql`UPDATE publications SET eligible = true WHERE article_id = ${id}`;
    await verify("FirstSynthesis");
    await sql`UPDATE reports SET content = ${sql.json(issue("EditedSynthesis"))} WHERE kind='daily' AND key=${key}`;
    await verify("EditedSynthesis");
  } finally {
    await sql`DELETE FROM reports WHERE kind='daily' AND key=${key}`;
  }
});

test("pruning: drop stale counts for the affected group only", () => {
  const gone = new Set(["withdrawn"]);
  const metrics = { totalEvents: 2, sourcesCount: 2, modelsReleased: 1, firstPartyEvents: 1, totalStories: 3, selectedCount: 8, reportsCovered: 4 };
  const refs = [{ itemId: "keep" }, { itemId: "withdrawn" }];
  const daily = pruneReport({ metrics, sections: { items: refs } }, gone);
  assert.deepEqual(daily.metrics, { totalEvents: 1, totalStories: 3, selectedCount: 8, reportsCovered: 4 });
  const period = pruneReport({ metrics, themes: [{ storyRefs: refs[1] }, { storyRefs: refs }] }, gone);
  assert.deepEqual(period.metrics, { totalEvents: 2, sourcesCount: 2, modelsReleased: 1, firstPartyEvents: 1, totalStories: 1, reportsCovered: 4 });
  assert.equal(pruneReport({ metrics, flashes: refs }, gone).metrics, metrics);
  assert.equal(metrics.totalEvents, 2);
});


test("daily: unique stories after pruning, section slots in the legacy index", async () => {
  const key = "2097-06-15";
  const kept = { itemId: "duplicate-legacy", title: "Unchanged" };
  const content = pruneReport({ sections: [{ items: [kept, kept, { itemId: "gone" }] }], metrics: { totalEvents: 3 } }, new Set(["gone"]));
  assert.equal(content.metrics.totalEvents, 1);
  try {
    await sql`INSERT INTO reports(kind,key,window_start,window_end,content,generated_at,origin)
      VALUES ('daily',${key},now()-interval '1 day',now(),${sql.json(content as never)},now(),'manual')`;
    assert.equal((await loadReport("daily", key))?.stories.length, 1);
    assert.equal((await reportIndexRows("daily", 400)).find(row => row.key === key)?.count, 2);
  } finally {
    await sql`DELETE FROM reports WHERE kind = 'daily' AND key = ${key}`;
  }
});

test("daily: do not revive superseded generated citations or a stale synthesis on restoration", async () => {
  const key = "2097-06-16";
  const id = await article();
  await publishArticle(id, released());
  const [original] = await sql<{ title: string; summary: string; url: string }[]>`SELECT title, summary, url FROM publications WHERE article_id = ${id}`;
  const content = { lead: { title: "Generated headline", leadParagraph: "Stale lead" },
    sections: [{ label: "Test", items: [{ itemId: id, title: original!.title, summary: original!.summary, sourceUrl: original!.url }] }] };
  const index = async () => (await reportIndexRows("daily", 400)).find(row => row.key === key)!;
  try {
    await sql`INSERT INTO reports(kind,key,window_start,window_end,content,generated_at,origin)
      VALUES ('daily',${key},now()-interval '1 day',now(),${sql.json(content as never)},now(),'model')`;
    assert.equal((await index()).title, content.lead.title);
    assert.equal((await loadReport("daily", key))?.stories[0]?.available, true);
    await setVisibility(id, { visibility: "withdrawn", reason: "test", version: 0 }, "test");
    await setVisibility(id, { visibility: "public", reason: "unchanged", version: 1 }, "test");
    assert.equal((await index()).title, content.lead.title);
    await setVisibility(id, { visibility: "withdrawn", reason: "test", version: 2 }, "test");
    await sql`UPDATE analyses SET summary_zh = 'Corrected evidence' WHERE article_id = ${id}`;
    await setVisibility(id, { visibility: "public", reason: "corrected", version: 3 }, "test");
    const detail = await loadReport("daily", key);
    assert.equal(detail?.stories[0]?.available, false);
    assert.equal(detail?.lead, null);
    assert.equal((await index()).title, null);
    assert.equal((await index()).hasPublicItems, false);
    const v1 = await v1Daily(key);
    assert.equal(v1?.report.lead, null);
    assert.equal(v1?.report.sections[0]?.items.length, 0);
    assert.ok(!JSON.stringify([detail, v1]).includes(original!.summary));
    assert.ok((await get("/api/site/items/" + id)).body.includes("Corrected evidence"));
  } finally {
    await sql`DELETE FROM reports WHERE kind = 'daily' AND key = ${key}`;
  }
});

for (const variant of ["mixed", "same", "link"] as const) test("model index: stale " + variant + " reference restricts the same items as the issue", async () => {
  const key = "2097-06-17";
  const id = await article();
  await publishArticle(id, released());
  const [p] = await sql<{ title: string; url: string }[]>`SELECT title, url FROM publications WHERE article_id = ${id}`;
  const good = { itemId: id, title: p!.title };
  const stale = { itemId: id, title: "Superseded" };
  const items = variant === "link" ? [{ ...good, links: { original: p!.url + "/old" } }] :
    variant === "same" ? [good, stale] : [good];
  const content = { lead: { title: "Old synthesis", leadParagraph: "Do not display" }, sections: { items },
    ...(variant === "mixed" ? { themes: { storyRefs: stale } } : {}) };
  try {
    await sql`INSERT INTO reports(kind,key,window_start,window_end,content,generated_at,origin)
      VALUES ('daily',${key},now()-interval '1 day',now(),${sql.json(content as never)},now(),'model')`;
    const row = (await reportIndexRows("daily", 400)).find(row => row.key === key)!;
    assert.equal(row.title, null);
    assert.equal(row.hasPublicItems, false);
    assert.equal((await loadReport("daily", key))?.stories[0]?.available, false);
    assert.equal((await v1Daily(key))?.report.sections[0]?.items.length, 0);
  } finally {
    await sql`DELETE FROM reports WHERE kind = 'daily' AND key = ${key}`;
  }
});

test("sync: old cursors cannot replay a withdrawn revision, including after restoration", async () => {
  const id = await article();
  const snap = async (fields: string) => JSON.parse((await get("/api/v1/selected/snapshot?limit=1000&fields=" + fields)).body);
  const before = [await snap("minimal"), await snap("default")];
  await publishArticle(id, released());
  const after = await snap("default");
  const paths = before.flatMap(s => [1, 50].map(limit => "/api/v1/selected/changes?limit=" + limit + "&cursor=" + encodeURIComponent(s.cursor)));
  const tags = await Promise.all(paths.map(async path => {
    const page = await get(path);
    assert.equal(page.status, 200);
    assert.equal(JSON.parse(page.body).changes[0].item.id, id);
    assert.ok(page.etag);
    return page.etag;
  }));
  const assertReset = async () => {
    for (const [i, url] of paths.entries()) for (const method of ["GET", "HEAD"] as const) {
      const response = await app.inject({ method, url, headers: { "if-none-match": tags[i]! } });
      assert.equal(response.statusCode, 409);
      assert.match(String(response.headers["cache-control"]), /no-store/);
      if (method === "GET") assert.equal(response.json().code, "snapshot_required");
      assert.equal(response.body.includes(id), false);
    }
  };
  await setVisibility(id, { visibility: "withdrawn", reason: "sync withdrawal", version: 0 }, "test");
  const removed = await get("/api/v1/selected/changes?limit=1&cursor=" + encodeURIComponent(after.cursor));
  assert.equal(removed.status, 200);
  assert.equal(JSON.parse(removed.body).changes[0].op, "remove");
  await assertReset();
  await sql`UPDATE analyses SET title_zh = 'Revised on restoration' WHERE article_id = ${id}`;
  await setVisibility(id, { visibility: "public", reason: "restore corrected version", version: 1 }, "test");
  await assertReset();
  const current = await get("/api/v1/selected/changes?cursor=" + encodeURIComponent(JSON.parse(removed.body).cursor));
  assert.equal(current.status, 200);
  assert.equal(JSON.parse(current.body).changes[0].item.title, "Revised on restoration");
});

test("sync: snapshot continuations skip removed history after re-entry", async () => {
  const ids = [await article(), await article()].sort();
  for (const id of ids) await publishArticle(id, released());
  const id = ids[1]!;
  const first = JSON.parse((await get("/api/v1/selected/snapshot?fields=minimal&limit=1")).body);
  const url = "/api/v1/selected/snapshot?limit=1000&page=" + encodeURIComponent(first.nextPage);
  const old = await get(url);
  assert.ok(JSON.parse(old.body).items.some((item: any) => item.id === id));
  await setVisibility(id, { visibility: "withdrawn", reason: "withdraw", version: 0 }, "test");
  await sql`UPDATE analyses SET title_zh = 'Restored snapshot title' WHERE article_id = ${id}`;
  await setVisibility(id, { visibility: "public", reason: "restore", version: 1 }, "test");
  const resumed = await get(url, { "if-none-match": old.etag! });
  assert.equal(resumed.status, 200);
  assert.ok(!JSON.parse(resumed.body).items.some((item: any) => item.id === id));
  const current = JSON.parse((await get("/api/v1/selected/snapshot?limit=1000")).body);
  assert.equal(current.items.find((item: any) => item.id === id)?.title, "Restored snapshot title");
});

test("sync: conditional requests always revalidate membership", async () => {
  const snapshot = "/api/v1/selected/snapshot?fields=minimal&limit=1000";
  const { cursor } = JSON.parse((await get(snapshot)).body);
  await publishArticle(await article(), released());
  for (const url of [snapshot, "/api/v1/selected/changes?cursor=" + encodeURIComponent(cursor)]) {
    const first = await app.inject({ method: "GET", url });
    const same = await app.inject({ method: "HEAD", url, headers: { "if-none-match": String(first.headers.etag) } });
    assert.equal(first.statusCode, 200);
    assert.equal(same.statusCode, 304);
    for (const res of [first, same]) {
      assert.equal(res.headers["cache-control"], "public, no-cache, must-revalidate");
      assert.equal(res.headers["x-accel-expires"], "0");
    }
  }
});


test("sync: re-entry behind a gate never reinstates old text", async () => {
  const snapshot = async () => JSON.parse((await get("/api/v1/selected/snapshot?limit=1000")).body);
  const changes = (c: string, limit = 100) => get("/api/v1/selected/changes?cursor=" + encodeURIComponent(c) + "&limit=" + limit);
  const before = await snapshot();
  const safe = await article(), id = await article(), gate = await article();
  await publishArticle(safe, released());
  await publishArticle(id, released());
  await publishArticle(gate);
  try {
    await setVisibility(id, { visibility: "withdrawn", reason: "withdraw", version: 0 }, "test");
    await sql`UPDATE analyses SET title_zh = 'Current only' WHERE article_id = ${id}`;
    await setVisibility(id, { visibility: "public", reason: "restore", version: 1 }, "test");
    const first = await changes(before.cursor, 1);
    assert.equal(first.status, 200);
    const page = JSON.parse(first.body);
    assert.equal(page.changes[0].item.id, safe);
    assert.equal(page.hasMore, true);
    assert.equal((await changes(page.cursor)).status, 409);
    const reset = await snapshot();
    assert.ok(!reset.items.some((i: any) => i.id === id || i.id === gate));
    await sql`UPDATE articles SET grouped_at = now() - interval '1 second' WHERE id = ${gate}`;
    await publishArticle(gate);
    const resumed = await changes(reset.cursor);
    assert.equal(resumed.status, 200);
    const next = JSON.parse(resumed.body);
    assert.equal(next.hasMore, false);
    assert.deepEqual(next.changes.map((row: any) => [row.op, row.id ?? row.item.id]),
      [["upsert", gate], ["remove", id], ["upsert", id]]);
    assert.equal(next.changes[2].item.title, "Current only");
  } finally {
    await sql`UPDATE selected_ledger SET visible_at = now() WHERE article_id = ${gate} AND visible_at > now()`;
  }
});

test("a corrected and re-opened citation does not restore an obsolete digest", async () => {
  const live = await article(), changed = await article(), key = await storyFor(live);
  const mark = "Old citation " + T;
  await sql`UPDATE analyses SET title_zh=${mark} WHERE article_id=${changed}`;
  await publishArticle(live, released());
  await publishArticle(changed, released());
  const [story] = await sql<{ id: number }[]>`UPDATE stories SET title=${mark},summary=${mark},digest=${mark},
    latest=${mark},digest_updated_at=now(),version=3 WHERE public_id=${key} RETURNING id`;
  await sql`INSERT INTO story_digests(story_id,version,digest,latest,article_ids) VALUES
    (${story!.id},2,${mark},${mark},ARRAY[${live},${changed}]::text[]),
    (${story!.id},3,${mark},${mark},ARRAY[${live}]::text[])`;
  const check = async (expected: boolean) => {
    const seen = [];
    for (const path of ["/api/site/stories/", "/api/v1/stories/"]) {
      const r = await get(path + key);
      assert.equal(r.status, 200);
      assert.ok(r.body.includes(live));
      seen.push(r.body.includes(mark));
    }
    for (const answer of await callPublicationTool(MCP_NAMES.story, { public_id: key })) seen.push(answer.includes(mark));
    assert.deepEqual(seen, seen.map(() => expected));
  };
  await check(true);
  await setVisibility(changed, { visibility: "withdrawn", reason: "test", version: 0 }, "test");
  await check(false);
  await sql`UPDATE analyses SET title_zh='Corrected study' WHERE article_id=${changed}`;
  await setVisibility(changed, { visibility: "public", reason: "test", version: 1 }, "test");
  const [paper] = await sql`SELECT title FROM publications WHERE article_id=${changed}`;
  assert.equal(paper!.title, "Corrected study");
  await check(false);
});

test("a change follows a moved fact and its original story, without tainting a new story", async () => {
  const changed = await article(), first = await storyFor(changed), left = await article(), other = await article();
  const second = await storyFor(other);
  await publishArticle(changed, released());
  await publishArticle(other, released());
  const [fact] = await sql`SELECT fact_id FROM fact_articles WHERE article_id=${changed}`;
  const [origin] = await sql`SELECT id FROM stories WHERE public_id=${first}`;
  const [destination] = await sql`SELECT id FROM stories WHERE public_id=${second}`;
  const old = "Old text " + T;
  await sql`UPDATE stories SET digest=${old} WHERE id IN (${origin!.id},${destination!.id})`;
  const read = (key: string) => get("/api/site/stories/" + key);
  assert.ok((await read(first)).body.includes(old));
  await sql`UPDATE analyses SET summary_zh='Corrected account' WHERE article_id=${changed}`;
  await publishArticle(changed, released());
  assert.ok(!(await read(first)).body.includes(old));
  assert.ok((await read(second)).body.includes(old));
  await sql`UPDATE facts SET story_id=${destination!.id} WHERE id=${fact!.fact_id}`;
  await sql`INSERT INTO facts(public_id,story_id,title) VALUES (${randomUUID()},${origin!.id},'New fact')`;
  await sql`INSERT INTO fact_articles(fact_id,article_id,role)
    SELECT id,${left},'report' FROM facts WHERE story_id=${origin!.id}`;
  await publishArticle(left, released());
  for (const key of [first, second]) {
    const r = await read(key);
    assert.equal(r.status, 200);
    assert.ok(!r.body.includes(old));
  }
  const clean = await storyFor(await article());
  const [fresh] = await sql`UPDATE stories SET digest='New version' WHERE public_id=${clean} RETURNING id`;
  await sql`INSERT INTO story_digests(story_id,version,digest,article_ids)
    VALUES (${fresh!.id},2,'New version',ARRAY[${changed}]::text[])`;
  const [member] = await sql`SELECT fa.article_id FROM fact_articles fa JOIN facts f ON f.id=fa.fact_id WHERE f.story_id=${fresh!.id}`;
  await publishArticle(member!.article_id, released());
  assert.ok((await read(clean)).body.includes("New version"));
});

test("a corrected heading wins over a stale model frame during grouping", async () => {
  const changed = await article();
  await sql`UPDATE analyses SET title_zh='冷杉果穗针叶', summary_zh='雨林海拔垂直分布', output='{"fact":{"title":"Old heading"}}' WHERE article_id=${changed}`;
  await publishArticle(changed, released());
  const title = "Updated heading " + T;
  await overrideFields(changed, { fields: { title }, reason: "correction", version: 0 }, "test");
  const result = await groupArticle(changed);
  assert.equal(result.verdict, "new-story");
  const [row] = await sql`SELECT f.title, s.title AS story FROM facts f JOIN stories s ON s.id=f.story_id WHERE f.id=${result.factId!}`;
  assert.equal(row!.title, title);
  assert.equal(row!.story, title);
});

test("first analysis after intake preserves the original fact and its date", async () => {
  const { articleId: id } = await upsertMaterial({
    sourceId: SOURCE, url: "https://example.com/frame-" + T, title: "珊瑚繁殖", bodyText: BODY,
    bodyStatus: "ok", via: "fetch", publishedAt: new Date(),
  });
  await publishArticle(id, released());
  const fact = { title: "潮汐漂移", subject: "海岛", action: "扩张", object: "鱼群", occurredAt: "2026-01-20" };
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected, output)
    VALUES (${id},1,'rule','pass','ai-pharma','洋流周期性','群落生态多样性',75,false,${sql.json({ fact })})`;
  await publishArticle(id, released());
  const result = await groupArticle(id);
  assert.equal(result.verdict, "new-story");
  const [row] = await sql`SELECT title,subject,action,object,occurred_at FROM facts WHERE id=${result.factId!}`;
  assert.ok(row!.occurred_at);
  assert.deepEqual([row!.title,row!.subject,row!.action,row!.object], [fact.title,fact.subject,fact.action,fact.object]);
});
