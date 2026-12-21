import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { config as runtime } from "@aihot/backend/config";
import { guardedFetch } from "@aihot/backend/lib/http-fetch";
import { closeDb, sql } from "@aihot/backend/db";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { collectSource } from "@aihot/backend/sources/collect";
import { fetchEuropePmc } from "@aihot/backend/sources/europe-pmc";
import { fetchJsonData } from "@aihot/backend/sources/json-list";
import { FetchError, type SourceRow } from "@aihot/backend/sources/types";
import { publishArticle } from "@aihot/backend/publication/publish";
import { loadItemDetail, exportMarkdown } from "@aihot/backend/publication/detail";
import { loadPool } from "@aihot/backend/publication/pool";
import { overrideFields, setVisibility } from "@aihot/backend/admin/content";

after(async () => { await stopBoss(); await closeDb(); });

const original = "2025-01-21", corrected = "2025-01-05";
const config = {
  url: "https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=drug%20AND%20FIRST_PDATE:[NOW-7DAYS%20TO%20NOW]",
  itemsPath: "resultList.result", titlePaths: ["title"], urlTemplate: "https://europepmc.org/article/{source}/{id}",
  summaryPaths: ["abstractText"], summaryIsBody: true, publishedAtPath: "firstPublicationDate",
};
async function source() {
  const sid = "pmc-" + tag();
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,config,cursor)
    VALUES (${sid},${sid},'json_list','T1_5','editorial',${sql.json(config)},'{"initializedAt":"2025-01-01"}')`;
  return sid;
}

const read = (sid: string, paper: Record<string, unknown>) => collectSource(sid, {
  europePmcRead: async () => ({ hitCount: 1, resultList: { result: [paper] } }),
});

async function fixture() {
  const sid = await source();
  const paper = {
    id: String(10000000000 + Math.floor(Math.random() * 90000000000)), source: "MED", doi: "10.1234/" + tag(),
    title: "Drug discovery for natural products " + sid,
    firstPublicationDate: original, journalInfo: { journal: { title: "Fixture Journal" } },
    authorList: { author: [{ fullName: "Example Author" }] }, pubTypeList: { pubType: ["Journal Article"] },
    abstractText: "We examined drug discovery methods for natural products using a computational model. The study compares two benchmark methods for ranking compounds.",
  };
  assert.equal((await read(sid, paper)).created, 1);
  const id = (await sql`SELECT id FROM articles WHERE source_id=${sid}`)[0]!.id as string;
  await sql`INSERT INTO analyses(article_id,input_revision,origin,relevance,title_zh,summary_zh,score,selected,category)
    VALUES (${id},1,'rule','pass',${sid},'研究摘要',70,false,'paper')`;
  await sql`UPDATE articles SET processing_state='analyzed',research_enriched_at=now() WHERE id=${id}`;
  await publishArticle(id);
  return { sid, id, paper, update: { ...paper, firstPublicationDate: corrected } };
}

async function snapshot(id: string) {
  const [row] = await sql`SELECT a.bibliography, a.research_enriched_at, p.research->'bibliography' AS shown,
    a.published_at, a.revision, a.processing_state, a.processing_queued_at, p.first_public_at, p.revision AS projection,
    p.analysis_id, p.eligible, p.visibility, (SELECT count(*) FROM pgboss.job WHERE data->>'articleId'=a.id) AS jobs,
    (SELECT count(*) FROM receipts) AS receipts FROM articles a JOIN publications p ON p.article_id=a.id WHERE a.id=${id}`;
  return row!;
}

test("a corrected first publication date reaches every reader surface without a new analysis or notification", async () => {
  const { sid, id, update } = await fixture();
  const before = await snapshot(id);
  assert.equal(before.shown.publishedDate, original);
  assert.ok(before.first_public_at);
  const result = await read(sid, update);
  assert.deepEqual([result.status, result.created, result.revised], ["ok", 0, 0]);
  const current = await snapshot(id);
  assert.equal(current.bibliography.publishedDate, corrected);
  assert.equal(current.shown.publishedDate, corrected);
  for (const key of ["revision", "published_at", "first_public_at", "processing_state", "processing_queued_at", "analysis_id", "eligible", "visibility", "jobs", "receipts"]) {
    assert.deepEqual(current[key], before[key], key);
  }
  const detail = await loadItemDetail(id);
  assert.equal(detail.kind, "found");
  if (detail.kind === "found") assert.equal(detail.detail.research?.bibliography.publishedDate, corrected);
  assert.ok((await exportMarkdown(id))?.body.includes("发表日期：" + corrected));
  const query = { channel: "all" as const, category: null, tag: null, q: sid, timeBasis: "publication" as const };
  const pool = await loadPool({ ...query, from: corrected, to: corrected });
  assert.deepEqual(pool.items.map(i => [i.id, i.publicationTime?.date]), [[id, corrected]]);
  assert.equal((await loadPool({ ...query, from: original, to: original })).total, 0);
  assert.equal((await read(sid, update)).status, "ok");
  assert.deepEqual(await snapshot(id), current);
});

// A saved three-page window plus the first item of the next scan. Only the
// complete newest page can be displaced before the fixed cursor is replayed.
async function pendingWindow() {
  const { sid, id, paper, update } = await fixture();
  const make = () => ({ ...paper, id: String(10000000000 + Math.floor(Math.random() * 90000000000)), doi: "10.1234/" + tag() });
  const lead = make(), tail = make();
  await sql`UPDATE sources SET interval_minutes=180 WHERE id=${sid}`;
  const seed = await collectSource(sid, { europePmcRead: pages(paper, paper, paper, tail) });
  assert.equal(seed.status, "ok");
  const [prev] = await sql`SELECT cursor, last_ok_at FROM sources WHERE id=${sid}`;
  assert.equal(prev!.cursor.europePmc.windows[0].cursor, "p3");
  return { sid, id, update, lead, tail, prev: prev! };
}
const listingPage = (result: Record<string, unknown>[]) => ({ hitCount: result.length, resultList: { result } });
const timedOut = () => new DOMException("do-not-record-test-value", "TimeoutError");


// The saved search was unfinished yesterday. Today's independent paper
// can disappear from the newest page while the old search is unavailable.
async function olderScan(t: import("node:test").TestContext) {
  const { sid, id, lead, tail, prev } = await pendingWindow();
  // The suites share a database. Do not crowd later admin checks out of the first page.
  t.after(async () => { await sql`UPDATE sources SET enabled=false WHERE id=${sid}`; });
  const cursor = structuredClone(prev.cursor);
  const window = cursor.europePmc.windows[0];
  const today = new Date().toISOString().slice(0, 10);
  const prior = new Date(Date.parse(today) - 86_400_000).toISOString().slice(0, 10);
  window.query = window.query.replace(window.to, prior);
  window.to = cursor.europePmc.queuedThrough = prior;
  await sql`UPDATE sources SET cursor=${sql.json(cursor)} WHERE id=${sid}`;
  const entry = { ...lead, firstPublicationDate: today, electronicPublicationDate: today };
  return { sid, id, entry, tail, prev, cursor, prior, today };
}

for (const omitted of [true, false]) {
  test(`empty saved continuation with ${omitted ? "absent" : "null"} token keeps only a later publication once`, async t => {
    const { sid, id, entry, tail, prev, cursor, prior } = await olderScan(t);
    const before = await snapshot(id);
    const priorPaper = { ...tail, firstPublicationDate: prior, electronicPublicationDate: prior };
    for (const added of [1, 0]) {
      const tokens: string[] = [];
      const result = await collectSource(sid, { europePmcRead: async url => {
        tokens.push(new URL(url).searchParams.get("cursorMark")!);
        if (tokens.length === 1) return listingPage([entry, priorPaper]);
        return { ...listingPage([]), hitCount: 4, ...(omitted ? {} : { nextCursorMark: null }) };
      } });
      assert.deepEqual(tokens, ["*", "p3"]);
      assert.deepEqual([result.status, result.created, result.revised], ["failed", added, 0]);
      assert.equal(result.error, "Europe PMC · 第 2 次请求（固定窗口）· 未读完却返回空页");
      const [s] = await sql`SELECT cursor, last_ok_at, fail_count, health, last_error,
        next_fetch_at - last_fetch_at = interval '360 minutes' AS waiting FROM sources WHERE id=${sid}`;
      assert.deepEqual([s!.cursor, s!.last_ok_at, s!.fail_count, s!.health, s!.last_error, s!.waiting],
        [cursor, prev.last_ok_at, 2 - added, "degraded", result.error, true]);
      const [f] = await sql`SELECT status, new_count, detail, error FROM fetch_runs WHERE source_id=${sid} ORDER BY id DESC LIMIT 1`;
      assert.deepEqual([f!.status, f!.new_count, f!.detail, f!.error], ["failed", added, { partialLatest: true }, result.error]);
      assert.deepEqual(await snapshot(id), before);
    }
    const rows = await sql`SELECT id FROM articles WHERE source_id=${sid} AND bibliography->>'doi'=${entry.doi}`;
    assert.equal(rows.length, 1);
    const kept = rows[0]!.id;
    assert.equal(Number((await snapshot(kept)).jobs), 1);
    const tokens: string[] = [];
    const replay = await collectSource(sid, { europePmcRead: async url => {
      tokens.push(new URL(url).searchParams.get("cursorMark")!);
      return listingPage(tokens.length === 2 ? [priorPaper] : []);
    } });
    assert.deepEqual(tokens, ["*", "p3", "*"]);
    assert.deepEqual([replay.status, replay.created, replay.revised], ["ok", 1, 0]);
    const [s] = await sql`SELECT cursor, fail_count, health, last_error FROM sources WHERE id=${sid}`;
    assert.deepEqual([s!.cursor.europePmc.windows, s!.fail_count, s!.health, s!.last_error], [[], 0, "ok", null]);
    assert.equal((await read(sid, entry)).created, 0);
    assert.equal(Number((await snapshot(kept)).jobs), 1);
  });
}

for (const kind of ["fresh-token", "blank", "same-token", "restart", "number", "changed-total", "malformed", "lookalike",
  "overlap", "wrong-day", "no-confirmation", "preprint", "sparse", "duplicate", "same-doi", "same-pmid", "existing", "initial",
  "changed-config", "disabled", "newer-run", "same-query", "third", "exhausted", "star", "later-window", "outside-latest"]) {
  test(`empty continuation does not permit a partial insert for ${kind}`, async t => {
    const { sid, id, entry, tail, prev, cursor, prior, today } = await olderScan(t);
    const before = await snapshot(id);
    const window = cursor.europePmc.windows[0];
    if (kind === "initial") delete cursor.initializedAt;
    if (kind === "same-query") cursor.europePmc = prev.cursor.europePmc;
    if (kind === "exhausted") window.hitCount = window.read;
    if (kind === "star") Object.assign(window, { read: 0, hitCount: 0, cursor: "*", recentCursorHashes: [] });
    if (kind === "later-window") {
      cursor.europePmc.windows.push({ from: prior, to: today, query: window.query.replace(window.from, prior).replace(" TO " + prior, " TO " + today),
        cursor: "*", read: 0, hitCount: 0 });
      cursor.europePmc.queuedThrough = today;
    }
    const old = (n: number) => new Date(Date.parse(today) - n * 86_400_000).toISOString().slice(0, 10);
    if (kind === "outside-latest") {
      window.query = window.query.replace(window.from, old(20)).replace(prior, old(12));
      window.from = old(20);
      window.to = cursor.europePmc.queuedThrough = old(12);
    }
    await sql`UPDATE sources SET cursor=${sql.json(cursor)} WHERE id=${sid}`;
    const day = kind === "overlap" ? prior : kind === "outside-latest" ? old(10) : today;
    const article = { ...entry, firstPublicationDate: day, electronicPublicationDate: day };
    const alt = { ...article, id: tail.id, doi: tail.doi };
    const rows = kind === "wrong-day" ? [{ ...article, electronicPublicationDate: prior }]
      : kind === "no-confirmation" ? [{ ...article, electronicPublicationDate: undefined }]
      : kind === "preprint" ? [{ ...article, pubTypeList: { pubType: ["Preprint"] } }]
      : kind === "sparse" ? [{ ...article, abstractText: "" }]
      : kind === "duplicate" ? [article, article]
      : kind === "same-doi" ? [article, { ...alt, doi: article.doi }]
      : kind === "same-pmid" ? [article, { ...alt, id: article.id }]
      : kind === "existing" ? [{ ...article, doi: before.bibliography.doi, id: before.bibliography.pmid }] : [article];
    let calls = 0;
    const result = await collectSource(sid, { europePmcRead: async () => {
      if (++calls === 1) return listingPage(rows);
      if (kind === "third" && calls === 2) return { ...listingPage([tail]), hitCount: 5, nextCursorMark: "p4" };
      if (kind === "lookalike") throw new FetchError("Europe PMC empty page before total");
      if (kind === "changed-config") await sql`UPDATE sources SET config=${sql.json({ ...config, sortByPublishedAt: true })} WHERE id=${sid}`;
      if (kind === "disabled") await sql`UPDATE sources SET enabled=false WHERE id=${sid}`;
      if (kind === "newer-run") await sql`INSERT INTO fetch_runs (source_id) VALUES (${sid})`;
      if (kind === "malformed") return { hitCount: 4, resultList: {} };
      const nextCursorMark = kind === "fresh-token" ? "p4" : kind === "blank" ? " " : kind === "same-token" ? "p3"
        : kind === "restart" ? "*" : kind === "number" ? 4 : null;
      return { ...listingPage([]), hitCount: kind === "changed-total" || kind === "third" ? 5 : 4, nextCursorMark };
    } });
    assert.deepEqual([calls, result.status, result.created, result.revised], [kind === "third" ? 3 : 2, "failed", 0, 0]);
    const [state] = await sql`SELECT cursor,last_ok_at,(SELECT count(*) FROM articles WHERE source_id=${sid}) AS n FROM sources WHERE id=${sid}`;
    assert.deepEqual([state!.cursor, state!.last_ok_at, Number(state!.n)], [cursor, prev.last_ok_at, 1]);
    assert.deepEqual(await snapshot(id), before);
  });
}

for (const kind of ["other-array", "substituted-id", "other-text", "unrelated-title"]) {
  test(`empty continuation cannot use ${kind} to confirm another record`, async t => {
    const { sid, entry, cursor, prev, tail } = await olderScan(t);
    const alternate = kind === "other-array" ? { itemsPath: "other" }
      : kind === "substituted-id" ? { urlTemplate: config.urlTemplate.replace("{id}", "{pmid}") }
      : kind === "other-text" ? { summaryPaths: ["notes"] } : { titlePaths: ["headline"] };
    await sql`UPDATE sources SET config=${sql.json({ ...config, ...alternate })} WHERE id=${sid}`;
    const substitute = { ...entry, electronicPublicationDate: undefined };
    const item = kind === "substituted-id" ? { ...entry, pmid: tail.id }
      : kind === "other-text" ? { ...entry, notes: entry.abstractText, abstractText: "" }
      : kind === "unrelated-title" ? { ...entry, headline: entry.title, title: "" } : entry;
    let calls = 0;
    const result = await collectSource(sid, { europePmcRead: async () => ++calls === 1
      ? { ...listingPage([item]), other: [substitute] }
      : { ...listingPage([]), hitCount: 4, other: [] } });
    assert.deepEqual([calls, result.status, result.created, result.revised], [2, "failed", 0, 0]);
    const [state] = await sql`SELECT cursor,last_ok_at,(SELECT count(*) FROM articles WHERE source_id=${sid}) AS n FROM sources WHERE id=${sid}`;
    assert.deepEqual([state!.cursor, state!.last_ok_at, Number(state!.n)], [cursor, prev.last_ok_at, 1]);
  });
}

// A previous scan finished normally. A later scan can have more than one
// page even though there is no unfinished window in the saved cursor.
async function completedWindow() {
  const { sid, id, paper } = await fixture();
  await sql`UPDATE sources SET interval_minutes=180 WHERE id=${sid}`;
  const [prev] = await sql`SELECT cursor, last_ok_at FROM sources WHERE id=${sid}`;
  assert.deepEqual(prev!.cursor.europePmc.windows, []);
  const make = () => ({ ...paper, id: String(10000000000 + Math.floor(Math.random() * 90000000000)), doi: "10.1234/" + tag() });
  return { sid, id, paper, prev: prev!, lead: make(), tail: make() };
}

for (const fault of ["timeout", "HTTP 503"]) for (const ordinal of [2, 3]) {
  test(`fresh scan after a completed window: ${fault} at request ${ordinal} retains only the newest page once`, async () => {
    const { sid, id, paper, prev, lead, tail } = await completedWindow();
    const before = await snapshot(id);
    for (let attempt = 1; attempt <= 2; attempt++) {
      const requests: URL[] = [];
      const result = await collectSource(sid, { europePmcRead: async url => {
        requests.push(new URL(url));
        const n = requests.length;
        if (n === ordinal) throw fault === "timeout" ? timedOut() : new FetchError("opaque", 503);
        return { ...listingPage([n === 1 ? lead : tail]), hitCount: 4, nextCursorMark: "p" + n };
      } });
      assert.deepEqual(requests.map(u => u.searchParams.get("cursorMark")), ["*", "p1", "p2"].slice(0, ordinal));
      assert.equal(new Set(requests.map(u => u.searchParams.get("query"))).size, 1);
      assert.deepEqual([result.status, result.created, result.revised], ["failed", attempt === 1 ? 1 : 0, 0]);
      const [row] = await sql`SELECT s.cursor, s.last_ok_at, s.fail_count,
        s.next_fetch_at - s.last_fetch_at = interval '360 minutes' AS backoff, r.new_count, r.detail, r.status
        FROM sources s JOIN fetch_runs r ON r.source_id=s.id WHERE s.id=${sid} ORDER BY r.id DESC LIMIT 1`;
      assert.deepEqual([row!.cursor, row!.last_ok_at, row!.fail_count, row!.backoff, row!.status, row!.detail.partialLatest, row!.new_count],
        [prev.cursor, prev.last_ok_at, attempt, true, "failed", true, result.created]);
      assert.deepEqual(await snapshot(id), before);
    }
    const added = await sql`SELECT id, bibliography->>'doi' AS doi FROM articles WHERE source_id=${sid} AND id<>${id}`;
    assert.deepEqual(added.map(x => x.doi), [lead.doi]);
    assert.equal(Number((await snapshot(added[0]!.id)).jobs), 1);
    // The newest paper has fallen off the page by the next successful scan.
    assert.equal((await read(sid, paper)).status, "ok");
    const [ok] = await sql`SELECT fail_count, next_fetch_at-last_fetch_at=interval '180 minutes' AS normal FROM sources WHERE id=${sid}`;
    assert.deepEqual([ok!.fail_count, ok!.normal], [0, true]);
    assert.equal((await read(sid, lead)).created, 0);
    assert.equal(Number((await snapshot(added[0]!.id)).jobs), 1);
  });
}

for (const kind of ["latest-timeout", "uninitialized", "gap", "future-boundary", "changed-query", "no-unread", "duplicate", "bad-response"]) {
  test(`no additive recovery in a fresh scan for ${kind}`, async () => {
    const { sid, lead, prev } = await completedWindow();
    const cursor = prev.cursor;
    if (kind === "uninitialized") delete cursor.europePmc;
    if (kind === "gap") cursor.europePmc.queuedThrough = "2024-02-01";
    if (kind === "future-boundary") cursor.europePmc.queuedThrough = "2099-02-01";
    await sql`UPDATE sources SET cursor=${sql.json(cursor)} WHERE id=${sid}`;
    if (kind === "changed-query") await sql`UPDATE sources SET config=${sql.json({ ...config, url: config.url.replace("drug", "medicine") })} WHERE id=${sid}`;
    let calls = 0;
    const result = await collectSource(sid, { europePmcRead: async () => {
      if (++calls === 1 && kind !== "latest-timeout") {
        return { ...listingPage([lead]), hitCount: kind === "no-unread" ? 1 : 4, nextCursorMark: "p1" };
      }
      if (kind === "duplicate" && calls === 2) return { ...listingPage([lead]), hitCount: 4, nextCursorMark: "p2" };
      if (kind === "bad-response") return {};
      throw timedOut();
    } });
    assert.deepEqual([result.status, result.created, result.revised], ["failed", 0, 0]);
    const [state] = await sql`SELECT cursor, last_ok_at, (SELECT count(*) FROM articles WHERE source_id=${sid}) AS articles FROM sources WHERE id=${sid}`;
    assert.deepEqual([state!.cursor, state!.last_ok_at, Number(state!.articles)], [cursor, prev.last_ok_at, 1]);
  });
}

for (const mode of ["latest", "continuation", "completed"]) {
  test(`a configuration edit during a ${mode} request protects the replacement source`, async () => {
    const { sid, lead, prev } = await completedWindow();
    let calls = 0;
    const result = await collectSource(sid, { europePmcRead: async () => {
      if (++calls === 1 && mode === "continuation") return { ...listingPage([lead]), hitCount: 4, nextCursorMark: "p1" };
      await sql`UPDATE sources SET config=${sql.json({ ...config, url: config.url.replace("drug", "medicine") })},
        last_error=NULL, fail_count=0, next_fetch_at=last_ok_at WHERE id=${sid}`;
      if (mode === "completed") return listingPage([lead]);
      throw timedOut();
    } });
    const [state] = await sql`SELECT cursor, last_ok_at, last_error, fail_count, next_fetch_at,
      (SELECT count(*) FROM articles WHERE source_id=${sid}) AS articles FROM sources WHERE id=${sid}`;
    assert.deepEqual([result.status, result.created, result.revised], ["failed", 0, 0]);
    assert.deepEqual([state!.cursor, state!.last_ok_at, state!.last_error, state!.fail_count, state!.next_fetch_at, Number(state!.articles)],
      [prev.cursor, prev.last_ok_at, null, 0, prev.last_ok_at, 1]);
  });
}

for (const failure of ["timeout", "HTTP 503"]) {
  test(`a later increase in hits cannot retroactively validate an exhausted first page after ${failure}`, async () => {
    const { sid, lead, tail, prev } = await completedWindow();
    let calls = 0;
    const result = await collectSource(sid, { europePmcRead: async () => {
      if (++calls === 1) return { ...listingPage([lead]), nextCursorMark: "p1" };
      if (calls === 2) return { ...listingPage([tail]), nextCursorMark: "p2", hitCount: 4 };
      throw failure === "timeout" ? timedOut() : new FetchError("opaque", 503);
    } });
    assert.deepEqual([calls, result.status, result.created, result.revised], [3, "failed", 0, 0]);
    const [state] = await sql`SELECT cursor, last_ok_at, (SELECT count(*) FROM articles WHERE source_id=${sid}) AS articles FROM sources WHERE id=${sid}`;
    assert.deepEqual([state!.cursor, state!.last_ok_at, Number(state!.articles)], [prev.cursor, prev.last_ok_at, 1]);
  });
}

for (const mode of ["latest", "continuation", "completed"]) {
  test(`a pause during a ${mode} request takes effect before the next write`, async () => {
    const { sid, lead, prev } = await completedWindow();
    let calls = 0;
    const result = await collectSource(sid, { europePmcRead: async () => {
      if (++calls === 1 && mode === "continuation") return { ...listingPage([lead]), hitCount: 4, nextCursorMark: "p1" };
      await sql`UPDATE sources SET enabled=false, next_fetch_at=NULL WHERE id=${sid}`;
      if (mode === "completed") return listingPage([lead]);
      throw timedOut();
    } });
    const [state] = await sql`SELECT cursor, last_ok_at, last_error, fail_count, next_fetch_at, enabled,
      (SELECT count(*) FROM articles WHERE source_id=${sid}) AS articles FROM sources WHERE id=${sid}`;
    assert.deepEqual([result.status, result.created, result.revised], ["failed", 0, 0]);
    assert.deepEqual([state!.cursor, state!.last_ok_at, state!.last_error, state!.fail_count, state!.next_fetch_at, state!.enabled, Number(state!.articles)],
      [prev.cursor, prev.last_ok_at, null, 0, null, false, 1]);
    assert.equal((await read(sid, lead)).status, "skipped");
    const forced = await collectSource(sid, { force: true, europePmcRead: async () => listingPage([lead]) });
    assert.deepEqual([forced.status, forced.created], ["ok", 1]);
  });
}

for (const ordinal of [1, 2]) {
  test(`real deadline at request ${ordinal} records the interrupted step without advancing the cursor`, async t => {
    const { sid, lead, prev } = await pendingWindow();
    let hits = 0;
    const server = createServer((_req, res) => {
      hits++;
      if (ordinal === 2) res.write("partial");
    });
    const previous = runtime.allowPrivateNetworkFetch;
    t.after(async () => {
      runtime.allowPrivateNetworkFetch = previous;
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert(address && typeof address !== "string");
    runtime.allowPrivateNetworkFetch = true;
    let calls = 0;
    const result = await collectSource(sid, { europePmcRead: async () => {
      if (++calls < ordinal) return listingPage([lead]);
      await guardedFetch(`http://127.0.0.1:${address.port}/?query=private-fixture`, { route: "direct", timeoutMs: 1500 });
      throw new Error("expected a deadline");
    } });
    const expected = ordinal === 1
      ? "Europe PMC · 第 1 次请求（最新页）· 收到响应头前超时"
      : "Europe PMC · 第 2 次请求（固定窗口）· 读取响应超时";
    assert.deepEqual([calls, hits, result.status, result.error, result.created], [ordinal, 1, "failed", expected, ordinal - 1]);
    const rows = await sql`SELECT s.last_error, r.error, s.cursor, s.last_ok_at, r.new_count
      FROM sources s JOIN fetch_runs r ON r.source_id=s.id WHERE s.id=${sid} AND r.status='failed'`;
    assert.equal(rows.length, 1);
    const row = rows[0]!;
    assert.deepEqual([row.last_error, row.error, row.cursor, row.last_ok_at, row.new_count],
      [expected, expected, prev.cursor, prev.last_ok_at, ordinal - 1]);
  });
}

test("a real HTTP 503 on the saved window leaves a failed receipt and only the complete newest paper", async t => {
  const { sid, lead, prev } = await pendingWindow();
  const server = createServer((_req, res) => {
    res.writeHead(503);
    res.end("private error text");
  });
  const previous = runtime.allowPrivateNetworkFetch;
  t.after(async () => {
    runtime.allowPrivateNetworkFetch = previous;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  runtime.allowPrivateNetworkFetch = true;
  let calls = 0;
  const run = await collectSource(sid, { europePmcRead: async () => {
    if (++calls === 1) return listingPage([lead]);
    return fetchJsonData(listing, `http://127.0.0.1:${address.port}/?query=private-fixture`);
  } });
  const expected = "Europe PMC · 第 2 次请求（固定窗口）· HTTP 503";
  assert.deepEqual([calls, run.status, run.error, run.created, run.revised], [2, "failed", expected, 1, 0]);
  const failed = await sql`SELECT s.last_error, r.error, s.cursor, s.last_ok_at, s.fail_count,
    r.new_count, r.detail FROM sources s JOIN fetch_runs r ON r.source_id=s.id
    WHERE s.id=${sid} AND r.status='failed'`;
  assert.equal(failed.length, 1);
  const row = failed[0]!;
  assert.deepEqual([row.last_error, row.error, row.cursor, row.last_ok_at, row.fail_count, row.new_count, row.detail],
    [expected, expected, prev.cursor, prev.last_ok_at, 1, 1, { partialLatest: true }]);
});

for (const fault of ["timeout", "HTTP 503"]) for (const ordinal of [2, 3]) {
  test(`${fault} at request ${ordinal} retains a displaced complete first-page paper only once`, async () => {
    const { sid, id, update, lead, tail, prev } = await pendingWindow();
    const before = await snapshot(id);
    for (let i = 1; i <= 3; i++) {
      let n = 0;
      const result = await collectSource(sid, { europePmcRead: async () => {
        if (++n === ordinal) throw fault === "timeout" ? timedOut() : new FetchError("private error text", 503);
        if (n === 1) return listingPage([lead, { ...update, title: "Should not replace an existing record" }]);
        return { ...listingPage([tail]), hitCount: 6, nextCursorMark: "p4" };
      } });
      assert.equal(n, ordinal);
      assert.deepEqual([result.status, result.created, result.revised], ["failed", i === 1 ? 1 : 0, 0]);
      const reason = fault === "timeout" ? "请求超时" : "HTTP 503";
      assert.equal(result.error, `Europe PMC · 第 ${ordinal} 次请求（固定窗口）· ${reason}`);
      const [row] = await sql`SELECT cursor, last_ok_at, fail_count, next_fetch_at-last_fetch_at=interval '360 minutes' AS backoff,
        (SELECT new_count FROM fetch_runs WHERE source_id=${sid} ORDER BY id DESC LIMIT 1) AS added FROM sources WHERE id=${sid}`;
      assert.deepEqual([row!.cursor, row!.last_ok_at, row!.fail_count, row!.backoff, row!.added],
        [prev.cursor, prev.last_ok_at, i, true, result.created]);
      assert.deepEqual(await snapshot(id), before);
    }
    const [kept] = await sql`SELECT id FROM articles WHERE source_id=${sid} AND bibliography->>'doi'=${lead.doi}`;
    assert.equal(Number((await snapshot(kept!.id)).jobs), 1);
    const recovered = await collectSource(sid, { europePmcRead: async url =>
      new URL(url).searchParams.get("cursorMark") === "p3" ? listingPage([tail]) : listingPage([]) });
    assert.deepEqual([recovered.status, recovered.created], ["ok", 1]);
    assert.equal((await read(sid, lead)).created, 0);
    assert.equal(Number((await snapshot(kept!.id)).jobs), 1);
  });
}

for (const [reason, failure] of [
  ["a status-like message", new Error("HTTP 503")],
  ["an untyped status", Object.assign(new Error("unavailable"), { status: 503 })],
  ["rate limiting", new FetchError("busy", 429)],
  ["a different server failure", new FetchError("bad gateway", 502)],
] as const) {
  test(`no partial article after ${reason} during continuation`, async () => {
    const { sid, lead, prev } = await pendingWindow();
    let calls = 0;
    const result = await collectSource(sid, { europePmcRead: async () => {
      if (++calls === 1) return listingPage([lead]);
      throw failure;
    } });
    assert.deepEqual([calls, result.status, result.created, result.revised], [2, "failed", 0, 0]);
    const [state] = await sql`SELECT cursor, last_ok_at FROM sources WHERE id=${sid}`;
    assert.deepEqual([state!.cursor, state!.last_ok_at], [prev.cursor, prev.last_ok_at]);
    assert.equal((await sql`SELECT id FROM articles WHERE source_id=${sid} AND bibliography->>'doi'=${lead.doi}`).length, 0);
  });
}

for (const kind of ["duplicate", "same-doi", "sparse", "preprint", "undated", "future", "invalid-date", "invalid-page", "cancelled", "new-query", "superseded"]) {
  test(`no partial inserts for ${kind} on a continuation failure`, async () => {
    const { sid, lead, tail } = await pendingWindow();
    if (kind === "new-query") await sql`UPDATE sources SET config=${sql.json({ ...config, url: config.url.replace("drug", "medicine") })} WHERE id=${sid}`;
    let n = 0;
    const result = await collectSource(sid, { europePmcRead: async () => {
      if (++n === 1) {
        const row = kind === "sparse" ? { ...lead, abstractText: "" }
          : kind === "undated" ? { ...lead, firstPublicationDate: "" }
          : kind === "future" ? { ...lead, firstPublicationDate: new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10) }
          : kind === "invalid-date" ? { ...lead, firstPublicationDate: "2025-02-30" }
          : kind === "preprint" ? { ...lead, pubTypeList: { pubType: ["Preprint"] } } : lead;
        return { ...listingPage(kind === "duplicate" ? [lead, lead] : [row]), hitCount: 6, nextCursorMark: "p1" };
      }
      if (kind === "same-doi" && n === 2) return { ...listingPage([{ ...tail, doi: lead.doi }]), hitCount: 6, nextCursorMark: "p4" };
      if (kind === "invalid-page") return {};
      if (kind === "cancelled") throw new DOMException("cancel", "AbortError");
      if (kind === "superseded") await sql`INSERT INTO fetch_runs (source_id) VALUES (${sid})`;
      throw timedOut();
    } });
    assert.equal(n, kind === "same-doi" ? 3 : 2);
    assert.deepEqual([result.status, result.created, result.revised], ["failed", 0, 0]);
    assert.equal((await sql`SELECT 1 FROM articles WHERE source_id=${sid}`).length, 1);
  });
}

test("a DOI rediscovered by another source retains both discoveries without changing the owning record", async () => {
  const { id, update } = await fixture();
  const before = await snapshot(id);
  const mirror = await source();
  const result = await read(mirror, { ...update, title: "Another rendering", authorList: null });
  assert.deepEqual([result.status, result.created, result.revised], ["ok", 0, 0]);
  assert.equal((await sql`SELECT 1 FROM article_discoveries WHERE article_id=${id}`).length, 2);
  assert.deepEqual(await snapshot(id), before);
});

test("a sparse record cannot erase authors, journal, type, date or preprint protection", async () => {
  const { id, sid, paper } = await fixture();
  const full = { ...paper, pubTypeList: { pubType: ["Preprint"] } };
  assert.equal((await read(sid, full)).status, "ok");
  const before = await snapshot(id);
  assert.equal(before.bibliography.isPreprint, true);
  const sparse = { ...paper, firstPublicationDate: null, authorList: null, journalInfo: null, pubTypeList: null };
  assert.equal((await read(sid, sparse)).status, "ok");
  assert.deepEqual(await snapshot(id), before);
  assert.equal(before.shown.isPreprint, true);
});

test("the same DOI with a conflicting PMID is not an update to the original record", async () => {
  const { id, sid, update } = await fixture();
  const before = await snapshot(id);
  assert.equal((await read(sid, { ...update, id: "99887766", title: "Unrelated title" })).status, "ok");
  assert.deepEqual(await snapshot(id), before);
});

test("source refresh preserves editorial bibliography and withdrawal", async () => {
  const { id, sid, update } = await fixture();
  const fields = { researchBibliography: { ...(await snapshot(id)).bibliography, publishedDate: "2025-01-02" } };
  await overrideFields(id, { fields, version: 0, reason: "核对出版日期" }, "test-editor");
  assert.equal((await read(sid, update)).status, "ok");
  const refreshed = await snapshot(id);
  assert.equal(refreshed.bibliography.publishedDate, corrected);
  assert.equal(refreshed.shown.publishedDate, "2025-01-02");
  await setVisibility(id, { visibility: "withdrawn", version: 1, reason: "撤回测试" }, "test-editor");
  assert.equal((await read(sid, { ...update, firstPublicationDate: original })).status, "ok");
  assert.equal((await snapshot(id)).visibility, "withdrawn");
  assert.notEqual((await loadItemDetail(id)).kind, "found");
});

test("projection failure rolls back the metadata and retains the source cursor for retry", async () => {
  const { id, sid, update } = await fixture();
  const before = await snapshot(id);
  const cursor = async () => (await sql`SELECT cursor FROM sources WHERE id=${sid}`)[0]!.cursor;
  const old = await cursor();
  const other = await fixture();
  const fn = "reject_projection_" + tag();
  await sql.unsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.article_id='${id}' THEN RAISE EXCEPTION 'projection fixture'; END IF; RETURN NEW; END $$`);
  await sql.unsafe(`CREATE TRIGGER ${fn} BEFORE UPDATE ON publications FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
  try {
    const conflict = { ...other.paper, doi: "10.1234/" + tag() };
    const failed = await collectSource(sid, { europePmcRead: async () => ({
      hitCount: 2, resultList: { result: [conflict, update] },
    }) });
    assert.equal(failed.status, "failed");
    assert.equal(failed.error, "Europe PMC · 入库与排队失败");
    const [receipt] = await sql`SELECT detail FROM fetch_runs WHERE source_id=${sid} AND status='failed'`;
    assert.deepEqual(receipt!.detail, { bibliographyConflicts: 1 });
    assert.deepEqual(await cursor(), old);
    assert.deepEqual(await snapshot(id), before);
  } finally {
    await sql.unsafe(`DROP TRIGGER ${fn} ON publications`);
    await sql.unsafe(`DROP FUNCTION ${fn}()`);
  }
  assert.equal((await read(sid, update)).status, "ok");
  assert.equal((await snapshot(id)).shown.publishedDate, corrected);
});

test("a DOI can arrive late without a second article, but cannot replace an established identifier", async () => {
  const sid = await source(), doi = "10.1234/" + tag();
  const item = { id: tag(), source: "PMC", title: "Drug delivery in a synthetic example", firstPublicationDate: original };
  assert.equal((await read(sid, item)).created, 1);
  const id = (await sql`SELECT id FROM articles WHERE source_id=${sid}`)[0]!.id;
  const supplement = await read(sid, { ...item, doi });
  assert.deepEqual([supplement.status, supplement.created, supplement.revised], ["ok", 0, 0]);
  const before = await snapshot(id);
  assert.equal(before.bibliography.doi, doi);
  assert.equal((await read(sid, { ...item, doi: "10.1234/" + tag(), firstPublicationDate: corrected })).created, 0);
  assert.deepEqual(await snapshot(id), before);
});

test("late DOI already owned elsewhere leaves both links intact and reports the conflict", async () => {
  const sid = await source();
  const first = { id: tag(), source: "PMC", title: "Drug delivery example A", firstPublicationDate: original };
  assert.equal((await read(sid, first)).created, 1);
  const owner = await fixture();
  const second = await read(sid, { ...first, doi: owner.paper.doi, firstPublicationDate: corrected });
  assert.deepEqual([second.status, second.created, second.revised], ["ok", 0, 0]);
  const [report] = await sql`SELECT detail FROM fetch_runs WHERE source_id=${sid} ORDER BY id DESC LIMIT 1`;
  assert.equal(report!.detail.bibliographyConflicts, 1);
  const rows = await sql`SELECT id FROM articles WHERE bibliography->>'doi'=${owner.paper.doi}`;
  assert.deepEqual(rows.map(r => r.id), [owner.id]);
  const [prior] = await sql`SELECT bibliography FROM articles WHERE source_id=${sid}`;
  assert.equal(prior!.bibliography.publishedDate, original);
});

test("without a DOI, the same URL remains a discovery even from a second query", async () => {
  const { id, paper } = await fixture();
  const before = await snapshot(id);
  const mirror = await source();
  const result = await read(mirror, { id: paper.id, source: paper.source, title: paper.title });
  assert.deepEqual([result.status, result.created, result.revised], ["ok", 0, 0]);
  assert.equal((await sql`SELECT 1 FROM article_discoveries WHERE article_id=${id}`).length, 2);
  assert.deepEqual(await snapshot(id), before);
});

test("publication type alone can signal a preprint without losing its original DOI", async () => {
  const sid = await source(), doi = "10.1234/" + tag();
  const sparse = { id: tag(), source: "PMC", title: "Drug discovery with natural products" };
  assert.equal((await read(sid, { ...sparse, doi, firstPublicationDate: original })).created, 1);
  const result = await read(sid, { ...sparse, pubTypeList: { pubType: ["Preprint"] } });
  assert.deepEqual([result.status, result.created, result.revised], ["ok", 0, 0]);
  const [stored] = await sql`SELECT bibliography FROM articles WHERE source_id=${sid}`;
  assert.equal(stored!.bibliography.isPreprint, true);
  assert.equal(stored!.bibliography.doi, doi);
  assert.equal(stored!.bibliography.publishedDate, original);
});

test("late responses cannot overwrite a newer successful refresh before cursor comparison", async () => {
  const { id, sid, update, paper } = await fixture();
  const older = await collectSource(sid, { europePmcRead: async () => {
    assert.equal((await read(sid, update)).status, "ok");
    return { hitCount: 1, resultList: { result: [{ ...paper, title: "Outdated drug discovery article" }] } };
  } });
  assert.equal(older.status, "failed");
  const after = await snapshot(id);
  assert.equal(after.revision, 1);
  assert.equal(after.shown.publishedDate, corrected);
  assert.equal(after.bibliography.publishedDate, corrected);
  const [s] = await sql`SELECT health,fail_count FROM sources WHERE id=${sid}`;
  assert.equal(s!.health, "ok");
  assert.equal(s!.fail_count, 0);
});

const listing: SourceRow = {
  id: "pmc-pages", name: "PMC", kind: "json_list", tier: "T1_5", participation_mode: "editorial",
  first_party: false, interval_minutes: 180, enabled: true, cursor: null, fail_count: 0, config,
};
const index = { source: "MED", id: "37105", doi: "10.1234/overlap", title: "Drug discovery in a synthetic study" };
const paper = {
  ...index, firstPublicationDate: original, authorString: "First Author", pubTypeList: { pubType: ["Preprint"] },
  journalInfo: { journal: { title: "Fixture journal" } },
  abstractText: "We examined drug discovery in a synthetic example. Results showed differences across the two computational methods tested in the study.",
};
function pages(...items: Record<string, unknown>[]) {
  let n = 0;
  return async () => {
    assert.ok(n < items.length);
    return { hitCount: items.length, resultList: { result: [items[n++]] }, nextCursorMark: n < items.length ? "p" + n : null };
  };
}
const fetchPages = (...items: Record<string, unknown>[]) => fetchEuropePmc(listing, { read: pages(...items) });

// The rolling page and yesterday's fixed window can both contain the same MED
// paper. Only a single, complete, identical record on both sides is eligible.
for (const variant of ["timeout", "503", "same query", "different third window", "second duplicate",
  "third identity", "sparse", "body conflict", "author conflict", "date conflict", "mirror",
  "before overlap", "after overlap", "exhausted", "first duplicate", "partial page"]) {
  test(`interrupted overlap: ${variant}`, async () => {
    const now = Date.parse("2026-01-09T12:00:00Z");
    const saved = await fetchEuropePmc(listing, {
      now: variant === "same query" ? now : now - 86_400_000, read: pages(index, index, index, index, index, index, index),
    });
    const before = structuredClone(saved.cursor);
    const lead = { ...paper, pubTypeList: { pubType: ["Journal Article"] },
      firstPublicationDate: variant === "before overlap" ? "2026-01-01" : variant === "after overlap" ? "2026-01-09" : "2026-01-08" };
    const copy = structuredClone(lead);
    const repeat = variant === "sparse" ? { ...copy, abstractText: "" }
      : variant === "body conflict" ? { ...copy, abstractText: copy.abstractText + " A correction." }
      : variant === "author conflict" ? { ...copy, authorString: "Second Author" }
      : variant === "date conflict" ? { ...copy, firstPublicationDate: "2026-01-07" }
      : variant === "mirror" ? { ...copy, id: "PMC37105", source: "PMC", pmid: lead.id } : copy;
    const second = variant === "second duplicate" ? [repeat, copy]
      : variant === "third identity" ? [repeat, { ...copy, id: "37106" }]
      : variant === "partial page" ? [repeat, {}] : [repeat];
    const calls: URL[] = [];
    const retained: string[][] = [];
    const fault = variant === "503" ? new FetchError("unavailable", 503) : timedOut();
    await assert.rejects(fetchEuropePmc({ ...listing, cursor: { europePmc: saved.cursor } }, {
      now, onContinuationInterruption: rows => retained.push(rows.map(r => r.url)),
      read: async url => {
        calls.push(new URL(url));
        if (calls.length === 1) return listingPage(variant === "first duplicate" ? [lead, lead] : [lead]);
        if (calls.length === 2) return { ...listingPage(second),
          hitCount: variant === "exhausted" || variant === "different third window" ? 4 : 7,
          nextCursorMark: variant === "different third window" ? null : "p4" };
        throw fault;
      },
    }), err => variant === "partial page" ? err instanceof FetchError && /unmapped/.test(err.message) : err === fault);
    assert.deepEqual(saved.cursor, before);
    assert.deepEqual(calls.map(u => u.searchParams.get("cursorMark")), variant === "partial page" ? ["*", "p3"]
      : ["*", "p3", variant === "different third window" ? "*" : "p4"]);
    assert.equal(calls[0].searchParams.get("query") === calls[1].searchParams.get("query"), variant === "same query");
    assert.deepEqual(retained.flat(), variant === "timeout" || variant === "503" ? ["https://europepmc.org/article/MED/" + lead.id] : []);
  });
}

test("interrupted overlap is stored once and never advances the fixed window", async () => {
  const { sid, id, lead, prev } = await pendingWindow();
  const before = await snapshot(id);
  // Shift the saved scan back a day without changing its progress.
  const cursor = structuredClone(prev.cursor);
  const window = cursor.europePmc.windows[0];
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  window.query = window.query.replace(window.to, yesterday);
  window.to = cursor.europePmc.queuedThrough = yesterday;
  await sql`UPDATE sources SET cursor=${sql.json(cursor)} WHERE id=${sid}`;
  const entry = { ...lead, firstPublicationDate: yesterday };
  for (const created of [1, 0]) {
    let n = 0;
    const result = await collectSource(sid, { europePmcRead: async () => {
      if (++n === 1) return listingPage([entry]);
      if (n === 2) return { ...listingPage([structuredClone(entry)]), hitCount: 6, nextCursorMark: "p4" };
      throw timedOut();
    } });
    assert.deepEqual([n, result.status, result.created, result.revised], [3, "failed", created, 0]);
    const [state] = await sql`SELECT cursor,last_ok_at,fail_count FROM sources WHERE id=${sid}`;
    assert.deepEqual([state!.cursor, state!.last_ok_at, state!.fail_count], [cursor, prev.last_ok_at, 2 - created]);
  }
  const kept = await sql`SELECT id FROM articles WHERE source_id=${sid} AND bibliography->>'doi'=${lead.doi}`;
  assert.equal(kept.length, 1);
  assert.equal(Number((await snapshot(kept[0]!.id)).jobs), 1);
  assert.deepEqual(await snapshot(id), before);
  const recovered = await read(sid, entry);
  assert.deepEqual([recovered.status, recovered.created], ["ok", 0]);
  assert.equal(Number((await snapshot(kept[0]!.id)).jobs), 1);
});

test("a sparse repeat cannot erase the abstract, date evidence or preprint status, in either order", async () => {
  const expected = (await fetchPages(paper)).candidates;
  for (const pair of [[paper, index], [index, paper]]) {
    const result = await fetchPages(...pair);
    assert.deepEqual(result.candidates, expected);
    assert.equal(result.detail.duplicates, 1);
    assert.equal(result.detail.read, 2);
    assert.deepEqual(result.cursor.windows, []);
  }
});

test("same record with an omitted DOI keeps one candidate and the available DOI", async () => {
  const sparse = { ...index, doi: null };
  for (const pair of [[paper, sparse], [sparse, paper]]) {
    const result = await fetchPages(...pair);
    assert.deepEqual(result.candidates, (await fetchPages(paper)).candidates);
    assert.equal(result.detail.duplicates, 1);
  }
});

test("complementary pages retain date provenance and one intact abstract, with conservative preprint status", async () => {
  const text = { ...index, abstractText: paper.abstractText, pubTypeList: { pubType: ["Journal Article"] } };
  const metadata = { ...paper, abstractText: "References: " + "10.1234/ref ".repeat(12) };
  const [result] = (await fetchPages(text, metadata)).candidates;
  const [reference] = (await fetchPages(paper)).candidates;
  assert.deepEqual(result.raw, reference.raw);
  assert.deepEqual(result.publishedAt, reference.publishedAt);
  assert.equal(result.bodyText, text.abstractText);
  assert.equal(result.excerpt, text.abstractText);
  assert.equal(result.bibliography?.isPreprint, true);
  assert.deepEqual(result.bibliography?.authors, ["First Author"]);
  assert.equal(result.bibliography?.publishedDate, original);
  assert.equal(result.bibliography?.journal, "Fixture journal");
  const other = { ...paper, abstractText: paper.abstractText + " Another rendering." };
  assert.deepEqual((await fetchPages(paper, other)).candidates, [reference]);
  // Keep the first intact abstract, even when we cannot choose a publication day.
  const conflicting = { ...other, firstPublicationDate: corrected };
  for (const pair of [[paper, conflicting], [conflicting, paper]]) {
    const [own] = (await fetchPages(pair[0])).candidates;
    const expected = { ...own, backfill: "pmc-day-conflict", publishedAt: null,
      raw: { ...own.raw as object, publicationTime: null, pmcDayConflict: true },
      bibliography: { ...own.bibliography, publishedDate: null } };
    assert.deepEqual((await fetchPages(...pair)).candidates, [expected]);
  }
});

test("no fields cross conflicting titles, record URLs or identifiers even through a sparse third row", async () => {
  const otherTitle = { ...index, title: "Another study" };
  assert.deepEqual((await fetchPages(paper, otherTitle)).candidates, (await fetchPages(otherTitle)).candidates);
  for (const other of [{ ...index, id: "37106" }, { ...index, pmid: "37106" }, { ...index, doi: "10.1234/other" }]) {
    for (const rows of [[paper, other], [other, paper], [paper, { ...index, doi: null, pmid: null }, other]]) {
      const overlap = await fetchPages(...rows);
      assert.deepEqual(overlap.candidates, []);
      assert.ok(Number(overlap.detail.bibliographyConflicts) > 0);
      assert.equal(overlap.detail.read, rows.length);
      assert.equal(Number(overlap.detail.duplicates) + Number(overlap.detail.bibliographyConflicts), rows.length);
    }
  }
  const mixed = await fetchPages(paper, { ...index, id: "37106" }, index);
  assert.deepEqual(mixed.candidates, []);
  assert.equal(mixed.detail.bibliographyConflicts, 1);
});

test("gap filling requires a canonical record URL and a consistent MED identifier", async () => {
  for (const identity of [{ id: ".." }, { id: "a" }, { pmid: "991" }, { id: "PMC42", source: "OTHER" }]) {
    const result = await fetchPages({ ...paper, ...identity }, { ...index, ...identity });
    assert.deepEqual(result.candidates, (await fetchPages({ ...index, ...identity })).candidates);
  }
  for (const source of ["PMC", "PPR"]) {
    const identity = { source, id: source + "42", doi: null };
    const full = { ...paper, ...identity, pubTypeList: null };
    const result = await fetchPages(full, { ...index, ...identity });
    assert.deepEqual(result.candidates, (await fetchPages(full)).candidates);
    assert.equal(result.candidates[0].bibliography?.isPreprint, source === "PPR");
  }
});

test("latest and saved-window overlap keeps cursor progress in raw rows even for a single record", async () => {
  const now = Date.parse("2026-01-08");
  const saved = await fetchEuropePmc(listing, { now, read: pages(index, index, index, index, index, index) });
  const before = structuredClone(saved.cursor);
  const calls: string[] = [];
  const result = await fetchEuropePmc({ ...listing, cursor: { europePmc: saved.cursor } }, {
    now: now + 86_400_000, read: async url => {
      const cursor = new URL(url).searchParams.get("cursorMark")!;
      calls.push(cursor);
      return { hitCount: 6, nextCursorMark: "p" + (3 + calls.length), resultList: { result: [cursor === "*" ? paper : index] } };
    },
  });
  assert.deepEqual(calls, ["*", "p3", "p5"]);
  assert.deepEqual(result.candidates, (await fetchPages(paper)).candidates);
  assert.deepEqual([result.detail.duplicates, result.detail.read, result.detail.truncated], [2, 3, true]);
  assert.equal(result.cursor.windows[0].read, 5);
  assert.equal(result.cursor.windows[0].cursor, "p6");
  assert.deepEqual(saved.cursor, before);
});

test("an overlapping page cannot suppress a supported correction or trigger new model work", async () => {
  const { sid, id, update } = await fixture();
  const before = await snapshot(id);
  const sparse = { id: update.id, doi: update.doi, source: update.source, title: update.title };
  const correctedPage = { ...update, pubTypeList: { pubType: ["Preprint"] } };
  const result = await collectSource(sid, { europePmcRead: pages(correctedPage, sparse) });
  assert.deepEqual([result.status, result.found, result.created, result.revised], ["ok", 1, 0, 0]);
  const current = await snapshot(id);
  assert.equal(current.shown.publishedDate, corrected);
  assert.equal(current.shown.isPreprint, true);
  for (const key of ["revision", "analysis_id", "processing_state", "first_public_at", "jobs", "receipts"]) {
    assert.deepEqual(current[key], before[key], key);
  }
  assert.equal((await collectSource(sid, { europePmcRead: pages(sparse, correctedPage) })).status, "ok");
  assert.deepEqual(await snapshot(id), current);
});

function mirrorPair(owner: "MED" | "PMC") {
  const pmid = String(10000000000 + Math.floor(Math.random() * 90000000000));
  const shared = { pmid, doi: "10.1234/" + tag(), title: "Drug discovery for natural products " + tag() };
  const med = { ...shared, source: "MED", id: pmid };
  const pmc = { ...shared, source: "PMC", id: "PMC9" + pmid };
  const primary = owner === "MED" ? med : pmc;
  const old = { ...primary, abstractText: paper.abstractText, firstPublicationDate: original };
  return { old, update: { ...old, abstractText: old.abstractText + " Updated by the original record." },
    mirror: owner === "MED" ? pmc : med };
}

for (const owner of ["MED", "PMC"] as const) {
  for (const first of [true, false]) {
    test(`an established ${owner} record refreshes once with its mirror ${first ? "last" : "first"}`, async () => {
      const sid = await source();
      const { old, update, mirror } = mirrorPair(owner);
      assert.equal((await read(sid, old)).created, 1);
      const page = () => pages(...(first ? [update, mirror] : [mirror, update]));
      const refresh = await collectSource(sid, { europePmcRead: page() });
      assert.deepEqual([refresh.status, refresh.found, refresh.created, refresh.revised], ["ok", 1, 0, 1]);
      const replay = await collectSource(sid, { europePmcRead: page() });
      assert.deepEqual([replay.status, replay.created, replay.revised], ["ok", 0, 0]);
      const matches = await sql`SELECT url,revision,body_text FROM articles WHERE source_id=${sid}`;
      assert.equal(matches.length, 1);
      assert.equal(matches[0]!.url, "https://europepmc.org/article/" + owner + "/" + old.id);
      assert.equal(matches[0]!.revision, 2);
      assert.equal(matches[0]!.body_text, update.abstractText);
      const [run] = await sql`SELECT detail FROM fetch_runs WHERE source_id=${sid} ORDER BY id DESC LIMIT 1`;
      assert.deepEqual([run!.detail.read, run!.detail.duplicates, run!.detail.truncated], [2, 1, false]);
    });
  }
}

test("owner metadata reaches the projection without taking the mirror's text or authors", async () => {
  const { sid, id, update } = await fixture();
  const mirror = { ...update, source: "PMC", id: "PMC9" + update.id, pmid: update.id,
    abstractText: paper.abstractText, authorList: null, authorString: "Mirror", firstPublicationDate: original };
  const before = await snapshot(id);
  const result = await collectSource(sid, { europePmcRead: pages(update, mirror) });
  assert.deepEqual([result.status, result.created, result.revised], ["ok", 0, 0]);
  const current = await snapshot(id);
  assert.equal(current.shown.publishedDate, corrected);
  assert.deepEqual(current.shown.authors, before.shown.authors);
  for (const key of ["revision", "analysis_id", "jobs", "receipts"]) assert.deepEqual(current[key], before[key]);
});

test("a mirror cannot change ownership on first discovery or a second source's listing", async () => {
  const sid = await source();
  const other = await source();
  const { old, update, mirror } = mirrorPair("PMC");
  const fresh = await collectSource(sid, { europePmcRead: pages(mirror, old) });
  assert.deepEqual([fresh.status, fresh.created, fresh.revised], ["ok", 1, 0]);
  const discovery = await collectSource(other, { europePmcRead: pages(update, mirror) });
  assert.deepEqual([discovery.status, discovery.created, discovery.revised], ["ok", 0, 0]);
  const rows = await sql`SELECT url, revision, body_text,
    (SELECT count(*)::int FROM article_discoveries WHERE article_id=a.id) AS discoveries
    FROM articles a WHERE source_id IN (${sid},${other})`;
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.url, "https://europepmc.org/article/PMC/" + old.id);
  assert.deepEqual([rows[0]!.revision, rows[0]!.body_text, rows[0]!.discoveries], [1, old.abstractText, 2]);
});

test("a conflicting mirror still reports a PMID conflict without replacing the original", async () => {
  const sid = await source();
  const { old, update, mirror } = mirrorPair("MED");
  await read(sid, old);
  const result = await collectSource(sid, { europePmcRead: pages(update, { ...mirror, pmid: "99887766" }) });
  assert.deepEqual([result.status, result.created, result.revised], ["ok", 0, 0]);
  const [run] = await sql`SELECT detail FROM fetch_runs WHERE source_id=${sid} ORDER BY id DESC LIMIT 1`;
  assert.equal(run!.detail.bibliographyConflicts, 1);
  const [record] = await sql`SELECT revision,body_text FROM articles WHERE source_id=${sid}`;
  assert.deepEqual([record!.revision, record!.body_text], [1, old.abstractText]);
});

for (const owner of ["MED", "PMC"] as const) {
  test(`an address owned by another source must not hide DOI conflicts for ${owner}`, async () => {
    const sid = await source(), other = await source();
    const { old, update, mirror } = mirrorPair(owner);
    assert.equal((await read(sid, old)).created, 1);
    // Reproduce a legacy conflict directly. New acquisitions must reject it.
    const distinct = { ...mirror, doi: "10.1234/" + tag(), pmid: null };
    const orphan = { ...distinct, source: "PMC", id: "PMC" + old.pmid };
    assert.equal((await read(other, orphan)).created, 1);
    await sql`UPDATE articles SET url=${"https://europepmc.org/article/" + mirror.source + "/" + mirror.id},
      bibliography=jsonb_set(bibliography,'{pmid}',to_jsonb(${old.pmid}::text)) WHERE source_id=${other}`;
    const rows = () => sql`SELECT id, revision, body_text, bibliography FROM articles
      WHERE source_id IN (${sid}, ${other}) ORDER BY id`;
    const before = await rows();
    const result = await collectSource(sid, { europePmcRead: pages(update, mirror) });
    assert.deepEqual([result.status, result.created, result.revised], ["ok", 0, 0]);
    const [run] = await sql`SELECT detail FROM fetch_runs WHERE source_id=${sid} ORDER BY id DESC LIMIT 1`;
    assert.equal(run!.detail.bibliographyConflicts, 1);
    assert.deepEqual(await rows(), before);
  });
}

test("a timeout cannot take ownership from a mirror and recovery still updates only the owner", async () => {
  const { sid } = await pendingWindow();
  const { old, update, mirror } = mirrorPair("PMC");
  const other = await source();
  const seed = await read(other, old);
  assert.equal(seed.created, 1);
  const med = { ...mirror, firstPublicationDate: original, abstractText: paper.abstractText };
  let requests = 0;
  const failed = await collectSource(sid, { europePmcRead: async () => {
    if (++requests === 2) throw timedOut();
    return listingPage([med]);
  } });
  assert.deepEqual([failed.status, failed.created, failed.revised], ["failed", 0, 0]);
  const discovery = () => sql`SELECT a.source_id,a.revision,a.body_text,(SELECT count(*)::int FROM article_discoveries d WHERE d.article_id=a.id) AS seen
    FROM articles a WHERE a.bibliography->>'doi'=${old.doi}`;
  const [before] = await discovery();
  assert.deepEqual([before!.source_id, before!.revision, before!.seen], [other, 1, 1]);
  const recovery = await collectSource(other, { europePmcRead: pages(update, mirror) });
  assert.deepEqual([recovery.status, recovery.created, recovery.revised], ["ok", 0, 1]);
  const after = await discovery();
  assert.equal(after.length, 1);
  assert.deepEqual([after[0]!.source_id,after[0]!.revision,after[0]!.body_text], [other,2,update.abstractText]);
});

for (const variant of ["different PMID", "different DOI", "unchanged"] as const) {
  test(`partial listing records an identity conflict only for contradictory metadata: ${variant}`, async () => {
    const { sid, lead, prev } = await pendingWindow();
    const other = await source();
    const prior = { ...lead };
    if (variant === "different PMID") prior.id = String(Number(lead.id) + 1);
    if (variant === "different DOI") prior.doi = "10.1234/" + tag();
    assert.equal((await read(other, prior)).created, 1);
    const rows = () => sql`SELECT id, revision, bibliography, url,
      (SELECT count(*)::int FROM article_discoveries WHERE article_id=a.id) AS discoveries
      FROM articles a WHERE bibliography->>'pmid' IN (${lead.id}, ${prior.id})
      OR bibliography->>'doi' IN (${lead.doi}, ${prior.doi})`;
    const initial = await rows();
    assert.equal(initial.length, 1);
    let requests = 0;
    const run = await collectSource(sid, { europePmcRead: async () => {
      if (++requests === 2) throw timedOut();
      return listingPage([lead]);
    } });
    assert.deepEqual([run.status, run.created, run.revised], ["failed", 0, 0]);
    const [audit] = await sql`SELECT detail FROM fetch_runs WHERE source_id=${sid} ORDER BY id DESC LIMIT 1`;
    assert.equal(audit!.detail.bibliographyConflicts ?? 0, variant === "unchanged" ? 0 : 1);
    const [state] = await sql`SELECT cursor, last_ok_at FROM sources WHERE id=${sid}`;
    assert.deepEqual([state!.cursor, state!.last_ok_at], [prev.cursor, prev.last_ok_at]);
    assert.deepEqual([...await rows()], [...initial]);
  });
}

// Distinct URLs and DOIs cannot bypass the shared PMID check. Include both
// directions, with and without a timeout on the MED listing.
for (const partial of [false, true]) {
  for (const first of ["MED", "PMC", "concurrent"] as const) {
    test(`same PMID, different DOIs: ${partial ? "partial" : "full"} MED, ${first} first`, async () => {
      const { sid, lead, prev } = await pendingWindow(), other = await source();
      const mirror = { ...lead, source: "PMC", id: "PMC9" + lead.id, pmid: lead.id, doi: "10.1234/" + tag() };
      let requests = 0;
      const med = () => collectSource(sid, { europePmcRead: async () => {
        if (++requests === 1) return listingPage([lead]);
        if (partial) throw timedOut();
        return listingPage([]);
      } });
      const pmc = () => read(other, mirror);
      const acquire = async () => {
        if (first === "concurrent") return Promise.all([med(), pmc()]);
        if (first === "MED") return [await med(), await pmc()] as const;
        const b = await pmc();
        return [await med(), b] as const;
      };
      const [a, b] = await acquire();
      assert.deepEqual([a.status, b.status, a.created + b.created, a.revised + b.revised],
        [partial ? "failed" : "ok", "ok", 1, 0]);
      if (first !== "concurrent") assert.equal(a.created, first === "MED" ? 1 : 0);
      const losingSource = a.created ? other : sid;
      const [audit] = await sql`SELECT detail FROM fetch_runs WHERE source_id=${losingSource} ORDER BY id DESC LIMIT 1`;
      assert.equal(audit!.detail.bibliographyConflicts, 1);
      const rows = await sql`SELECT a.bibliography->>'doi' AS doi, a.source_id, a.revision,
        (SELECT count(*)::int FROM article_discoveries d WHERE d.article_id=a.id) AS discoveries
        FROM articles a WHERE a.bibliography->>'pmid'=${lead.id}`;
      assert.equal(rows.length, 1);
      assert.deepEqual([rows[0]!.doi, rows[0]!.source_id, rows[0]!.revision, rows[0]!.discoveries],
        [a.created ? lead.doi : mirror.doi, a.created ? sid : other, 1, 1]);
      if (partial) {
        const [state] = await sql`SELECT cursor, last_ok_at FROM sources WHERE id=${sid}`;
        assert.deepEqual([state!.cursor, state!.last_ok_at], [prev.cursor, prev.last_ok_at]);
      }
    });
  }
}

test("a latest header replay consumes a request but not a continuation page", async t => {
  const previous = runtime.allowPrivateNetworkFetch;
  const server = createServer(() => {});
  t.after(async () => {
    runtime.allowPrivateNetworkFetch = previous;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  runtime.allowPrivateNetworkFetch = true;
  const timeout = await guardedFetch("http://127.0.0.1:" + address.port, { route: "direct", timeoutMs: 1200 })
    .then(() => assert.fail("expected a header timeout"), (err: unknown) => err);
  assert(timeout instanceof Error);

  for (const retry of [false, true]) for (const defect of ["duplicate", "padded", "invalid"]) {
    await t.test("latest before gap: " + defect + (retry ? " retry" : ""), async t => {
      const { sid, entry, cursor, prev } = await olderScan(t);
      const canonical = { ...config, url: config.url + "&format=json&resultType=core&pageSize=15" };
      cursor.europePmc.windows = [];
      cursor.europePmc.queuedThrough = new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10);
      await sql`UPDATE sources SET config=${sql.json(canonical)}, cursor=${sql.json(cursor)} WHERE id=${sid}`;
      let calls = 0;
      const result = await collectSource(sid, { europePmcRead: async () => {
        ++calls;
        if (retry && calls === 1) throw timeout;
        if (calls > (retry ? 2 : 1)) return listingPage([]);
        return defect === "duplicate" ? listingPage([entry, entry])
          : { ...listingPage([entry]), nextCursorMark: defect === "padded" ? " sensitive-next " : 42 };
      } });
      const where = retry ? "第 2 次请求（最新页重试）" : "第 1 次请求（最新页）";
      const category = defect === "duplicate" ? "同一窗口重复记录，保留原进度"
        : defect === "padded" ? "续页标记前后有空白，保留原进度" : "窗口末页标记异常，保留原进度";
      assert.equal(calls, retry ? 3 : 2);
      assert.equal(result.status, "failed");
      assert.equal(result.error, `Europe PMC · ${where}· ${category}`);
      const [s] = await sql`SELECT cursor,last_ok_at FROM sources WHERE id=${sid}`;
      assert.deepEqual([s!.cursor,s!.last_ok_at],[cursor,prev.last_ok_at]);
    });
  }
  await t.test("unconsumed latest page cannot block a valid open gap", async t => {
    const { sid, entry, tail, cursor } = await olderScan(t);
    const canonical = { ...config, url: config.url + "&format=json&resultType=core&pageSize=15" };
    cursor.europePmc.windows = [];
    const day = new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10);
    cursor.europePmc.queuedThrough = day;
    await sql`UPDATE sources SET config=${sql.json(canonical)}, cursor=${sql.json(cursor)} WHERE id=${sid}`;
    let calls = 0;
    const result = await collectSource(sid, { europePmcRead: async () => {
      if (++calls === 1) return listingPage([entry, entry]);
      const item = { ...tail, firstPublicationDate: day, id: String(Number(tail.id) + calls), doi: tail.doi + calls };
      return { ...listingPage([item]), hitCount: 40, nextCursorMark: "pos" + calls };
    } });
    assert.equal(calls, 3);
    assert.equal(result.status, "ok");
    const [s] = await sql`SELECT cursor FROM sources WHERE id=${sid}`;
    const windows = s!.cursor.europePmc.windows;
    assert.equal(windows.length, 2);
    assert.deepEqual([windows[0].read, windows[0].hitCount, windows[0].cursor], [2, 40, "pos3"]);
    assert.deepEqual([windows[1].read, windows[1].cursor], [0, "*"]);
  });
  for (const kind of ["saved-empty", "wrong-position", "wrong-query", "total-change", "saved-503", "latest-503", "success"] as const) {
    await t.test(kind, async t => {
      const { sid, id, entry, cursor, prev, tail } = await olderScan(t);
      const canonical = { ...config, url: config.url + "&format=json&resultType=core&pageSize=15" };
      await sql`UPDATE sources SET config=${sql.json(canonical)} WHERE id=${sid}`;
      const before = await snapshot(id);
      const partial = kind === "saved-empty" || kind === "saved-503";
      const latestError = kind === "latest-503";
      for (const round of (partial ? [1, 2] : [1])) {
        const tokens: string[] = [];
        const result = await collectSource(sid, { europePmcRead: async url => {
          const params = new URL(url).searchParams;
          const mark = params.get("cursorMark")!;
          const queryString = params.get("query")!;
          tokens.push(mark);
          if (tokens.length === 1) throw timeout;
          if (latestError) throw new FetchError("fixture", 503);
          if (tokens.length === 2) return { ...listingPage([entry]), request: { cursorMark: mark, queryString, pageSize: 15, resultType: "core" } };
          if (kind === "saved-503") throw new FetchError("fixture", 503);
          if (kind === "success") return { ...listingPage([tail]), hitCount: 4, request: { cursorMark: mark, queryString } };
          return { ...listingPage([]), hitCount: kind === "total-change" ? 5 : 4,
            request: { cursorMark: kind === "wrong-position" ? "*" : mark, queryString: kind === "wrong-query" ? "different" : queryString,
              pageSize: 15, resultType: "core" } };
        } });
        assert.deepEqual(tokens, latestError ? ["*", "*"] : ["*", "*", "p3"]);
        const [s] = await sql`SELECT cursor,last_ok_at,fail_count FROM sources WHERE id=${sid}`;
        const [f] = await sql`SELECT status,detail,new_count FROM fetch_runs WHERE source_id=${sid} ORDER BY id DESC LIMIT 1`;
        if (kind === "success") {
          assert.deepEqual([result.status, result.created, f!.detail.requests, f!.detail.pages], ["ok", 2, 3, 2]);
          assert.equal(s!.fail_count, 0);
          assert.equal(s!.cursor.europePmc.windows[0].cursor, "*");
          assert.equal(s!.cursor.europePmc.windows.length, 1);
          return;
        }
        const added = partial && round === 1 ? 1 : 0;
        const label = latestError ? "第 2 次请求（最新页重试）" : "第 3 次请求（固定窗口）";
        const cause = kind.endsWith("503") ? "HTTP 503" : kind.startsWith("wrong-") ? "返回页与请求不符" : "未读完却返回空页";
        assert.equal(result.error, "Europe PMC · " + label + "· " + cause);
        assert.deepEqual([result.status, result.created, result.revised, f!.status, f!.new_count], ["failed", added, 0, "failed", added]);
        assert.equal(!!f!.detail?.partialLatest, partial);
        assert.deepEqual([s!.cursor, s!.last_ok_at, s!.fail_count], [cursor, prev.last_ok_at, round]);
        assert.deepEqual(await snapshot(id), before);
        const rows = await sql`SELECT id FROM articles WHERE source_id=${sid} AND bibliography->>'doi'=${entry.doi}`;
        assert.equal(rows.length, partial ? 1 : 0);
        if (partial) assert.equal(Number((await snapshot(rows[0]!.id)).jobs), 1);
      }
    });
  }
});

async function withEditedIds() {
  const sid = await source();
  const pmid = String(10000000000 + Math.floor(Math.random() * 90000000000));
  const doi = "10.1234/" + tag();
  const item = { source: "PMC", id: "PMC" + pmid, title: "Synthetic drug delivery " + sid,
    firstPublicationDate: original, journalInfo: { journal: { title: "Example Journal" } } };
  assert.equal((await read(sid, item)).created, 1);
  const id = (await sql`SELECT id FROM articles WHERE source_id=${sid}`)[0]!.id as string;
  const before = await snapshot(id);
  assert.equal(before.bibliography.doi, null);
  assert.equal(before.bibliography.pmid, null);
  await overrideFields(id, { version: 0, reason: "核对模拟出版标识和电子日期",
    fields: { researchBibliography: { ...before.bibliography, doi, pmid, publishedDate: corrected } } }, "test-editor");
  const after = await snapshot(id);
  assert.equal(after.shown.doi, doi);
  assert.equal(after.shown.pmid, pmid);
  assert.equal(after.shown.publishedDate, corrected);
  assert.deepEqual(after.bibliography, before.bibliography);
  return { id, sid, item, doi, pmid, after };
}

test("a MED mirror after an audited DOI and PMID addition preserves the corrected publication", async () => {
  const { id, item, doi, pmid, after } = await withEditedIds();
  const mirror = await source();
  const r = await read(mirror, { ...item, source: "MED", id: pmid, doi });
  assert.deepEqual([r.status, r.created, r.revised], ["ok", 0, 0]);
  const links = await sql`SELECT article_id FROM article_discoveries WHERE source_id=${mirror}`;
  assert.deepEqual(links.map(l => l.article_id), [id]);
  assert.deepEqual(await snapshot(id), after);
});

test("an audited PMID prevents a conflicting mirror from creating a second article", async () => {
  const { id, item, pmid, after } = await withEditedIds();
  const mirror = await source();
  const r = await read(mirror, { ...item, source: "MED", id: pmid, doi: "10.1234/" + tag() });
  assert.deepEqual([r.status, r.created, r.revised], ["ok", 0, 0]);
  const [report] = await sql`SELECT detail FROM fetch_runs WHERE source_id=${mirror} ORDER BY id DESC LIMIT 1`;
  assert.equal(report!.detail.bibliographyConflicts, 1);
  assert.equal((await sql`SELECT 1 FROM article_discoveries WHERE source_id=${mirror}`).length, 0);
  assert.deepEqual(await snapshot(id), after);
});

test("an owning feed cannot silently replace an audited DOI on a previously unlabelled record", async () => {
  const { id, item, sid, after } = await withEditedIds();
  const r = await read(sid, { ...item, doi: "10.1234/" + tag(), title: item.title + " changed" });
  assert.deepEqual([r.status, r.created, r.revised], ["ok", 0, 0]);
  const [report] = await sql`SELECT detail FROM fetch_runs WHERE source_id=${sid} ORDER BY id DESC LIMIT 1`;
  assert.equal(report!.detail.bibliographyConflicts, 1);
  assert.deepEqual(await snapshot(id), after);
});

for (const kind of ["same", "different DOI", "different PMID"] as const) {
  test(`an interrupted listing respects audited identifiers: ${kind}`, async () => {
    const { sid, lead, prev } = await pendingWindow();
    const { id, pmid, doi, after } = await withEditedIds();
    let requests = 0;
    const row = { ...lead, id: kind === "different PMID" ? lead.id : pmid,
      doi: kind === "different DOI" ? lead.doi : doi };
    const r = await collectSource(sid, { europePmcRead: async () => {
      if (++requests === 2) throw timedOut();
      return listingPage([row]);
    } });
    assert.deepEqual([r.status, r.created, r.revised], ["failed", 0, 0]);
    const [report] = await sql`SELECT detail FROM fetch_runs WHERE source_id=${sid} ORDER BY id DESC LIMIT 1`;
    assert.equal(report!.detail.bibliographyConflicts ?? 0, kind === "same" ? 0 : 1);
    const [sourceState] = await sql`SELECT cursor,last_ok_at FROM sources WHERE id=${sid}`;
    assert.deepEqual([sourceState!.cursor,sourceState!.last_ok_at],[prev.cursor,prev.last_ok_at]);
    assert.equal((await sql`SELECT 1 FROM article_discoveries WHERE source_id=${sid} AND article_id=${id}`).length, 0);
    assert.deepEqual(await snapshot(id), after);
  });
}

test("an audited DOI never masks an incompatible PMID on a second MED entry", async () => {
  const { item, doi, id, pmid, after } = await withEditedIds();
  const mirror = await source();
  const r = await read(mirror, { ...item, source: "MED", id: String(Number(pmid) + 1), doi });
  assert.deepEqual([r.status, r.created, r.revised], ["ok", 0, 0]);
  const [report] = await sql`SELECT detail FROM fetch_runs WHERE source_id=${mirror} ORDER BY id DESC LIMIT 1`;
  assert.equal(report!.detail.bibliographyConflicts, 1);
  assert.equal((await sql`SELECT 1 FROM article_discoveries WHERE source_id=${mirror}`).length, 0);
  assert.deepEqual(await snapshot(id), after);
});

test("the original URL can acquire matching identifiers without undoing an audited date", async () => {
  const { item, id, sid, doi, pmid, after } = await withEditedIds();
  const result = await read(sid, { ...item, pmid, doi });
  assert.deepEqual([result.status, result.created, result.revised], ["ok", 0, 0]);
  const current = await snapshot(id);
  assert.deepEqual(current.bibliography, { ...after.bibliography, doi, pmid });
  assert.deepEqual(current.shown, after.shown);
  assert.equal(current.jobs, after.jobs);
  assert.equal(current.receipts, after.receipts);
});

test("a withdrawn corrected article cannot be re-created by a MED mirror", async () => {
  const { item, id, doi, pmid } = await withEditedIds();
  await setVisibility(id, { visibility: "withdrawn", version: 1, reason: "撤回模拟资料" }, "test-editor");
  const before = await snapshot(id);
  const mirror = await source();
  const r = await read(mirror, { ...item, source: "MED", id: pmid, doi });
  assert.deepEqual([r.status, r.created, r.revised], ["ok", 0, 0]);
  assert.deepEqual(await snapshot(id), before);
  assert.equal((await loadItemDetail(id)).kind, "not_found");
  assert.equal((await sql`SELECT id FROM articles WHERE source_id=${mirror}`).length, 0);
});

test("two different editorial identifiers never bridge two owners", async () => {
  const a = await withEditedIds(), b = await withEditedIds();
  const mirror = await source();
  const r = await read(mirror, { ...a.item, source: "MED", id: b.pmid, doi: a.doi });
  assert.deepEqual([r.status, r.created, r.revised], ["ok", 0, 0]);
  const [report] = await sql`SELECT detail FROM fetch_runs WHERE source_id=${mirror} ORDER BY id DESC LIMIT 1`;
  assert.equal(report!.detail.bibliographyConflicts, 1);
  assert.equal((await sql`SELECT 1 FROM article_discoveries WHERE source_id=${mirror}`).length, 0);
  assert.deepEqual(await snapshot(a.id), a.after);
  assert.deepEqual(await snapshot(b.id), b.after);
});

for (const ownerFirst of [true, false]) {
  test(`an edited owner refreshes once when its MED mirror comes ${ownerFirst ? "last" : "first"}`, async () => {
    const { id, sid, item, doi, pmid } = await withEditedIds();
    const own = { ...item, doi, pmid, abstractText: paper.abstractText };
    const mirror = { ...own, source: "MED", id: pmid, abstractText: "Different mirror. " + paper.abstractText };
    const scan = () => collectSource(sid, { europePmcRead: pages(...(ownerFirst ? [own, mirror] : [mirror, own])) });
    const first = await scan(), replay = await scan();
    assert.deepEqual([first.status, first.created, first.revised, replay.status, replay.created, replay.revised], ["ok", 0, 1, "ok", 0, 0]);
    const rows = await sql`SELECT id, revision, body_text FROM articles WHERE source_id=${sid}`;
    assert.deepEqual(rows.map(row => [row.id, row.revision, row.body_text]), [[id, 2, own.abstractText]]);
    assert.equal((await snapshot(id)).shown.publishedDate, corrected);
  });
}

for (const kind of ["blank", "wrong"]) {
  test(`a ${kind} PMID cannot associate the wrong MED URL with an edited DOI`, async () => {
    const { id, item, doi, pmid, after } = await withEditedIds();
    const mirror = await source();
    const r = await read(mirror, { ...item, source: "MED", id: String(Number(pmid) + 1), pmid: kind === "blank" ? "" : pmid, doi });
    assert.deepEqual([r.status, r.created, r.revised], ["ok", 0, 0]);
    const [report] = await sql`SELECT detail FROM fetch_runs WHERE source_id=${mirror} ORDER BY id DESC LIMIT 1`;
    assert.equal(report!.detail.bibliographyConflicts, 1);
    assert.equal((await sql`SELECT 1 FROM article_discoveries WHERE source_id=${mirror}`).length, 0);
    assert.deepEqual(await snapshot(id), after);
  });
}

test("a conflicting mirror cannot disappear when the owning record comes last", async () => {
  const sid = await source();
  const { old, update, mirror } = mirrorPair("MED");
  await read(sid, old);
  const result = await collectSource(sid, { europePmcRead: pages({ ...mirror, pmid: "99887766" }, update) });
  assert.deepEqual([result.status, result.created, result.revised], ["ok", 0, 0]);
  const [run] = await sql`SELECT detail FROM fetch_runs WHERE source_id=${sid} ORDER BY id DESC LIMIT 1`;
  assert.equal(run!.detail.bibliographyConflicts, 1);
  const [record] = await sql`SELECT revision,body_text FROM articles WHERE source_id=${sid}`;
  assert.deepEqual([record!.revision, record!.body_text], [1, old.abstractText]);
});

test("dropping editorial identifiers during a row lock invalidates the mirror match", async () => {
  const { id, item, doi, pmid } = await withEditedIds();
  const mirror = await source();
  let waiting = false;
  let pending!: ReturnType<typeof read>;
  await sql.begin(async tx => {
    await tx`SELECT id FROM articles WHERE id=${id} FOR UPDATE`;
    pending = read(mirror, { ...item, source: "MED", id: pmid, doi });
    const until = Date.now() + 4000;
    while (!waiting && Date.now() < until) {
      const rows = await tx`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
        AND pg_backend_pid()=ANY(pg_blocking_pids(pid)) LIMIT 1`;
      waiting = rows.length > 0;
      if (!waiting) await new Promise(resolve => setTimeout(resolve, 25));
    }
    await tx`UPDATE editorial_overrides SET fields=fields-'researchBibliography' WHERE article_id=${id}`;
  });
  const result = await pending;
  assert.ok(waiting, "the reader must reach the article lock");
  assert.deepEqual([result.status, result.created, result.revised], ["ok", 0, 0]);
  const [run] = await sql`SELECT detail FROM fetch_runs WHERE source_id=${mirror} ORDER BY id DESC LIMIT 1`;
  assert.equal(run!.detail.bibliographyConflicts, 1);
  assert.equal((await sql`SELECT 1 FROM article_discoveries WHERE source_id=${mirror}`).length, 0);
});

test("a conflict on two pages leaves independent papers and their continuation intact", async () => {
  const sid = await source();
  const { old, mirror } = mirrorPair("MED"), other = mirrorPair("MED").old;
  const result = await collectSource(sid, { europePmcRead: pages(old, { ...mirror, pmid: "99887766" }, other, other) });
  assert.deepEqual([result.status, result.found, result.created, result.revised], ["ok", 2, 1, 0]);
  const [state] = await sql`SELECT cursor, detail FROM sources s JOIN fetch_runs f ON f.source_id=s.id
    WHERE s.id=${sid} ORDER BY f.id DESC LIMIT 1`;
  assert.deepEqual([state!.detail.bibliographyConflicts, state!.detail.read, state!.detail.duplicates], [1, 3, 1]);
  assert.equal(state!.cursor.europePmc.windows[0].read, 3);
  const rows = await sql`SELECT bibliography FROM articles WHERE source_id=${sid}`;
  assert.deepEqual(rows.map(r => r.bibliography.doi), [other.doi]);
});

test("a cleared DOI does not authorize a new cross-URL discovery by its prior value", async () => {
  const { id, paper } = await fixture();
  const before = await snapshot(id);
  await overrideFields(id, { version: 0, reason: "核对模拟文献标识",
    fields: { researchBibliography: { ...before.bibliography, doi: null } } }, "test-editor");
  const after = await snapshot(id);
  assert.equal(after.shown.doi, null);
  const mirror = await source();
  const result = await read(mirror, { ...paper, source: "PMC", id: "PMC" + paper.id, pmid: paper.id });
  assert.deepEqual([result.status, result.created, result.revised], ["ok", 0, 0]);
  const [run] = await sql`SELECT detail FROM fetch_runs WHERE source_id=${mirror} ORDER BY id DESC LIMIT 1`;
  assert.equal(run!.detail.bibliographyConflicts, 1);
  assert.equal((await sql`SELECT 1 FROM article_discoveries WHERE source_id=${mirror}`).length, 0);
  assert.deepEqual(await snapshot(id), after);
});

for (const ownerFirst of [true, false]) {
  for (const flagged of ["owner", "mirror"] as const) {
    test(`a preprint mark on the ${flagged} keeps the intact owner, owner first: ${ownerFirst}`, async () => {
      const { id, sid, item, doi, pmid } = await withEditedIds();
      const own = { ...item, doi, pmid, abstractText: paper.abstractText,
        pubTypeList: { pubType: [flagged === "owner" ? "Preprint" : "Journal Article"] } };
      const mirror = { ...own, source: "MED", id: pmid, abstractText: "Different mirror. " + paper.abstractText,
        pubTypeList: { pubType: [flagged === "mirror" ? "Preprint" : "Journal Article"] } };
      const scan = () => collectSource(sid, { europePmcRead: pages(...(ownerFirst ? [own, mirror] : [mirror, own])) });
      const first = await scan(), replay = await scan();
      assert.deepEqual([first.status, first.revised, replay.status, replay.revised], ["ok", 1, "ok", 0]);
      const current = await snapshot(id);
      assert.deepEqual(current.bibliography.publicationTypes, own.pubTypeList.pubType);
      assert.equal(current.shown.isPreprint, flagged === "owner");
      assert.equal(current.shown.publishedDate, corrected);
      const [row] = await sql`SELECT body_text FROM articles WHERE id=${id}`;
      assert.equal(row!.body_text, own.abstractText);
    });
  }
}

test("missing source on a legacy MED template is distinct from a contradictory identifier", async () => {
  const oldListing = { ...listing, config: { ...config, urlTemplate: "https://europepmc.org/article/MED/{id}" } };
  const legacy = { id: "99123", doi: "10.1234/legacy", title: "Drug research" };
  const result = await fetchEuropePmc(oldListing, { read: pages(legacy, { ...legacy, id: "99124", doi: "10.1234/different", pmid: "" }) });
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0]!.bibliography?.pmid, null);
  assert.equal(result.candidates[0]!.bibliography?.doi, legacy.doi);
  assert.equal(result.detail.bibliographyConflicts, 1);
});

for (const kind of ["matching", "different link", "different DOI"] as const) {
  test(`a legacy fixed MED listing checks its link against the audited PMID: ${kind}`, async () => {
    const { id, item, doi, pmid, after } = await withEditedIds();
    const mirror = await source();
    const fixed = { ...config, urlTemplate: "https://europepmc.org/article/MED/{id}" };
    await sql`UPDATE sources SET config=${sql.json(fixed)} WHERE id=${mirror}`;
    const row = { id: kind === "different link" ? String(Number(pmid) + 1) : pmid, title: item.title,
      doi: kind === "different DOI" ? "10.1234/" + tag() : doi };
    const r = await read(mirror, row);
    assert.deepEqual([r.status, r.created, r.revised], ["ok", 0, 0]);
    const [report] = await sql`SELECT detail FROM fetch_runs WHERE source_id=${mirror} ORDER BY id DESC LIMIT 1`;
    assert.equal(report!.detail.bibliographyConflicts ?? 0, kind === "matching" ? 0 : 1);
    const links = await sql`SELECT article_id FROM article_discoveries WHERE source_id=${mirror}`;
    assert.deepEqual(links.map(l => l.article_id), kind === "matching" ? [id] : []);
    assert.deepEqual(await snapshot(id), after);
  });
}

test("legacy MED numbers prevent mixed-URL matches even when no explicit PMID arrived", async () => {
  const fixed = { ...listing, config: { ...config, urlTemplate: "https://europepmc.org/article/MED/{id}" } };
  const legacy = { id: "99123", doi: "10.1234/legacy", title: "Drug research" };
  const result = await fetchEuropePmc(fixed, { read: pages(legacy, { ...legacy, id: "99124" }) });
  assert.deepEqual(result.candidates, []);
  assert.deepEqual([result.detail.read, result.detail.bibliographyConflicts], [2, 1]);
});

test("a saved-window timeout cannot admit a substituted MED number", async () => {
  const { sid, lead } = await pendingWindow();
  const fixed = { ...config, urlTemplate: "https://europepmc.org/article/MED/{pmid}" };
  await sql`UPDATE sources SET config=${sql.json(fixed)} WHERE id=${sid}`;
  let n = 0;
  const result = await collectSource(sid, { europePmcRead: async () => {
    if (++n === 1) return listingPage([{ ...lead, pmid: String(Number(lead.id) + 1) }]);
    throw timedOut();
  } });
  assert.deepEqual([n, result.status, result.created, result.revised], [2, "failed", 0, 0]);
  assert.equal((await sql`SELECT 1 FROM articles WHERE source_id=${sid} AND bibliography->>'doi'=${lead.doi}`).length, 0);
});

// The newest query and both copies of the saved request must agree on
// provenance. The second copy consumes the third (and last) request.
for (const kind of ["same-empty", "resume", "resume-more", "missing-next", "token", "drift", "shrink",
  "no-echo", "no-latest-echo", "bad-reply", "wrong-query", "bad-size", "same-position", "missing-list",
  "503", "timeout", "nonempty-growth", "bad-day", "duplicate", "prior-day", "preprint", "collision",
  "paused-before", "changed-after", "replaced-after", "cancelled-after", "shrank-again", "bad-final-token",
  "below-read", "at-read", "no-metadata", "invalid-id", "dot-id", "bad-pmid", "cycle-eight", "padded", "same-resume", "stable-more"]) {
  test("saved Europe PMC window recheck: " + kind, async t => {
    const { sid, id, entry, tail, prev, cursor, prior } = await olderScan(t);
    const canonical = { ...config, url: config.url + "&format=json&resultType=core&pageSize=15" };
    const more = ["resume-more", "stable-more", "missing-next", "same-position", "cycle-eight", "padded"].includes(kind);
    if (kind === "cycle-eight") cursor.europePmc.windows[0].recentCursorHashes =
      Array.from({ length: 8 }, (_, i) => createHash("sha256").update("old-" + i).digest("hex"));
    if (more) cursor.europePmc.windows[0].hitCount = 6;
    await sql`UPDATE sources SET config=${sql.json(canonical)}, cursor=${sql.json(cursor)} WHERE id=${sid}`;
    const before = await snapshot(id);
    const older = { ...tail, firstPublicationDate: prior, electronicPublicationDate: prior };
    const latest = kind === "prior-day" ? [older]
      : kind === "preprint" ? [{ ...entry, pubTypeList: { pubType: ["Preprint"] } }]
      : kind === "collision" ? [entry, { ...entry, id: tail.id }]
      : kind === "duplicate" ? [entry, entry] : [entry];
    // A nonempty reply that falls back to the stored total is still inconsistent
    // with the immediately preceding empty reply. Retry from the same position.
    const fallsBack = kind === "resume" || kind === "resume-more";
    const firstOnly = ["no-echo", "no-latest-echo", "token", "paused-before", "below-read", "at-read", "no-metadata"].includes(kind);
    for (const turn of kind === "same-empty" || fallsBack ? [1, 2] : [1]) {
      const ok = kind === "same-resume" || kind === "stable-more" || (fallsBack && turn === 2);
      const urls: string[] = [];
      const result = await collectSource(sid, { europePmcRead: async url => {
        const p = new URL(url).searchParams;
        const request = { cursorMark: p.get("cursorMark"), queryString: p.get("query"), resultType: "core", pageSize: 15 };
        if (urls.push(url) === 1) return { ...listingPage(latest), request: kind === "no-latest-echo" ? null : request };
        const growth = more ? 8 : 5;
        const blank = { ...listingPage([]), hitCount: growth, request };
        if (urls.length === 2) {
          if (kind === "below-read" || kind === "at-read") return { ...blank, hitCount: kind === "at-read" ? 3 : 0 };
          if (kind === "no-metadata") return { ...blank, hitCount: 4, request: undefined };
          // Keep counts stable for independent validation and ownership checks.
          if (ok || ["missing-next", "same-position", "cycle-eight", "padded", "bad-final-token",
            "invalid-id", "dot-id", "bad-pmid", "bad-day", "cancelled-after"].includes(kind)) {
            return { ...blank, hitCount: more ? 6 : 4 };
          }
          if (kind === "paused-before") await sql`UPDATE sources SET enabled=false WHERE id=${sid}`;
          if (kind === "no-echo") return { ...blank, request: { cursorMark: request.cursorMark } };
          if (kind === "token") return { ...blank, nextCursorMark: "sensitive-position" };
          return blank;
        }
        if (kind === "503") throw new FetchError("sensitive-body", 503);
        if (kind === "timeout") throw timedOut();
        if (kind === "missing-list") return { request, hitCount: growth };
        if (["invalid-id", "dot-id", "bad-pmid"].includes(kind)) return { request, hitCount: 4,
          ...{ resultList: { result: [{ ...older, id: kind === "dot-id" ? ".." : kind === "invalid-id" ? "abc" : older.id, pmid: "123" }] } } };
        if (kind === "cycle-eight" || kind === "padded") return { request, ...listingPage([older]), hitCount: 6,
          nextCursorMark: kind === "cycle-eight" ? "old-0" : " p3 " };
        if (kind === "bad-reply") return { ...blank, request: { ...request, cursorMark: "*" } };
        if (kind === "bad-size") return { ...blank, request: { ...request, pageSize: 30 } };
        if (kind === "wrong-query") return { ...blank, request: { ...request, queryString: "sensitive-search" } };
        if (kind === "drift" || kind === "shrink") return { ...blank, hitCount: kind === "drift" ? growth + 1 : 3 };
        if (kind === "shrank-again") return { ...blank, hitCount: 4 };
        if (kind === "changed-after") await sql`UPDATE sources SET config=${sql.json(config)} WHERE id=${sid}`;
        if (kind === "replaced-after") await sql`INSERT INTO fetch_runs (source_id) VALUES (${sid})`;
        if (kind === "cancelled-after") await sql`UPDATE sources SET enabled=false WHERE id=${sid}`;
        if (ok || fallsBack || more || kind === "nonempty-growth" || kind === "bad-day" || kind === "bad-final-token" || kind === "cancelled-after") {
          return { ...listingPage([kind === "bad-day" ? tail : older]), request,
            hitCount: more ? 6 : kind === "nonempty-growth" ? growth : 4,
            nextCursorMark: kind === "resume-more" || kind === "stable-more" || kind === "nonempty-growth" ? "p4"
              : kind === "same-position" ? "p3" : kind === "bad-final-token" ? "*" : null };
        }
        return { ...blank, nextCursorMark: null };
      } });
      assert.equal(urls.length, firstOnly ? 2 : 3);
      if (!firstOnly) assert.equal(urls[1], urls[2]);
      const [s] = await sql`SELECT cursor, last_ok_at, fail_count, health FROM sources WHERE id=${sid}`;
      const [f] = await sql`SELECT status,detail,error,new_count FROM fetch_runs WHERE source_id=${sid}
        AND finished_at IS NOT NULL ORDER BY id DESC LIMIT 1`;
      const kept = kind === "same-empty" && turn === 1 ? 1 : 0;
      assert.deepEqual([result.status, result.created, result.revised, f!.status, f!.new_count],
        [ok ? "ok" : "failed", ok ? 2 : kept, 0, result.status, result.created]);
      assert.deepEqual(await snapshot(id), before);
      assert.doesNotMatch(JSON.stringify([f!.detail, f!.error]), /sensitive-|p3|cursorMark|FIRST_PDATE|abstractText|TimeoutError/);
      if (ok) {
        assert.deepEqual([f!.detail.pages, f!.detail.requests, f!.detail.read, s!.fail_count, s!.health], [2, 3, 2, 0, "ok"]);
        const window = s!.cursor.europePmc.windows[0];
        assert.deepEqual([window.cursor, window.read], more ? ["p4", 4] : ["*", 0]);
        assert.equal(f!.detail.savedEmpty.replay, "rows");
      } else {
        assert.deepEqual([s!.cursor, s!.last_ok_at], [cursor, prev.last_ok_at]);
        const failure = "Europe PMC · 第 3 次请求（固定窗口）· ";
        if (fallsBack) {
          assert.equal(result.error, failure + "窗口计数不一致，保留原进度");
          assert.equal(s!.fail_count, 1);
          assert.equal(f!.detail.savedEmpty.replay, "requested");
          assert.equal(f!.detail.savedEmpty.total, "increased");
          assert(!f!.detail.partialLatest);
        }
        if (["invalid-id", "dot-id", "bad-pmid", "bad-day"].includes(kind)) {
          assert.equal(result.error, failure + "复取记录与窗口不符");
        }
        if (["missing-next", "same-position", "padded", "bad-final-token"].includes(kind)) {
          assert.equal(result.error, failure + "复取续页标记异常");
        }
        if (kind === "cycle-eight") assert.equal(result.error, failure + "续页标记回到已读位置");
        if (kind === "same-empty") {
          assert.deepEqual(f!.detail, { partialLatest: true, savedEmpty: {
            total: "increased", echo: "matched", token: "absent", eligibleLatest: 1, replay: "empty-again" } });
          assert.equal(result.error, "Europe PMC · 第 3 次请求（固定窗口）· 未读完却返回空页");
          assert.equal(s!.fail_count, turn);
          const rows = await sql`SELECT id FROM articles WHERE source_id=${sid} AND bibliography->>'doi'=${entry.doi}`;
          assert.equal(rows.length, 1);
          assert.equal(Number((await snapshot(rows[0]!.id)).jobs), 1);
        } else {
          assert.equal(Number((await sql`SELECT count(*) AS n FROM articles WHERE source_id=${sid}`)[0]!.n), 1);
          if (kind === "no-echo" || kind === "no-latest-echo") assert.equal(f!.detail.savedEmpty.echo, "incomplete");
          if (kind === "token") assert.equal(f!.detail.savedEmpty.token, "present");
          if (kind === "below-read" || kind === "at-read") assert.equal(f!.detail.savedEmpty.total, "decreased");
          if (["collision", "duplicate", "prior-day", "preprint"].includes(kind)) assert.equal(f!.detail.savedEmpty.eligibleLatest, 0);
        }
      }
    }
  });
}

for (const kind of ["shrink-final", "shrink-more", "overrun", "overrun-more", "same-page", "two-pages",
  "legitimate-end", "growth", "two-distinct", "overlap", "closed-tail", "padded", "non-string", "restart",
  "closed-same", "closed-absent", "tail-self", "self-early", "end-same", "number-text", "mixed-pages",
  "adjacent", "padded-mid", "reused-latest", "tail-shrank"]) {
  test("Europe PMC fixed-window coverage: " + kind, async t => {
    const { sid, id, cursor, prev, prior, tail, entry } = await olderScan(t);
    const canonical = { ...config, url: config.url + "&format=json&resultType=core&pageSize=15" };
    const w = cursor.europePmc.windows[0];
    if (["same-page", "two-pages", "two-distinct", "shrink-final", "shrink-more"].includes(kind)) w.hitCount = 5;
    if (["closed-tail", "closed-same", "closed-absent"].includes(kind)) w.hitCount = 3;
    if (["number-text", "mixed-pages", "self-early"].includes(kind)) w.hitCount = 5;
    if (kind === "padded-mid") w.hitCount = 6;
    if (kind === "reused-latest") cursor.europePmc.windows = [];
    await sql`UPDATE sources SET config=${sql.json(canonical)}, cursor=${sql.json(cursor)} WHERE id=${sid}`;
    const before = await snapshot(id);
    const older = { ...tail, firstPublicationDate: prior, electronicPublicationDate: prior };
    const second = { ...entry, firstPublicationDate: prior, electronicPublicationDate: prior };
    const asNumber = { ...older, id: Number(older.id) };
    for (const round of [1, 2]) {
      let calls = 0;
      const result = await collectSource(sid, { europePmcRead: async url => {
        const p = new URL(url).searchParams;
        const request = { queryString: p.get("query"), cursorMark: p.get("cursorMark"), pageSize: 15, resultType: "core" };
        const reply = (rows: Record<string, unknown>[], hitCount: number, nextCursorMark: unknown = null) =>
          ({ ...listingPage(rows), request, hitCount, nextCursorMark });
        assert(++calls <= 3);
        if (kind === "reused-latest") return calls === 1 ? reply([older], 2, "sensitive-next") : reply([older], 2);
        if (calls === 1) return kind === "overlap" ? reply([older], 1) : reply([], 0);
        if (calls === 3) {
          if (kind === "tail-shrank") return reply([], 0);
          if (kind === "tail-self") return reply([], 4, "sensitive-next");
          if (kind === "adjacent") return reply([older], 1);
          if (kind === "mixed-pages") return reply([older], 5);
          if (kind === "padded-mid") return reply([second], 6, " sensitive-tail ");
          if (["two-pages", "two-distinct"].includes(kind)) return reply([kind === "two-pages" ? older : second], 5);
          if (kind === "growth") return reply([second], 6, "sensitive-tail");
          return reply([], 0);
        }
        assert.equal(request.cursorMark, w.cursor);
        switch (kind) {
          case "number-text": return reply([asNumber, older], 5);
          case "mixed-pages": return reply([asNumber], 5, "sensitive-next");
          case "closed-same": return reply([], 3, w.cursor);
          case "closed-absent": return { ...listingPage([]), request, hitCount: 3 };
          case "tail-shrank":
          case "tail-self": return reply([older], 4, "sensitive-next");
          case "end-same": return reply([older], 4, w.cursor);
          case "self-early": return reply([older], 5, w.cursor);
          case "padded-mid": return reply([older], 6, "sensitive-next");
          case "same-page": return reply([older, older], 5);
          case "two-pages":
          case "two-distinct": return reply([older], 5, "sensitive-next");
          case "shrink-more": return reply([older], 4, "sensitive-next");
          case "growth": return reply([older], 6, "sensitive-next");
          case "overrun": return reply([older, second], 4);
          case "overrun-more": return reply([older, second], 4, "sensitive-next");
          case "closed-tail": return reply([], 3);
          case "padded": return reply([older], 4, " sensitive-next ");
          case "non-string": return reply([older], 4, 7);
          case "restart": return reply([older], 4, "*");
          default: return reply([older], 4);
        }
      } });
      const good = ["legitimate-end", "growth", "two-distinct", "overlap", "closed-tail",
        "closed-same", "closed-absent", "tail-self", "end-same", "adjacent"].includes(kind);
      const [s] = await sql`SELECT cursor,last_ok_at,health,fail_count FROM sources WHERE id=${sid}`;
      const [receipt] = await sql`SELECT status,detail,error FROM fetch_runs WHERE source_id=${sid} ORDER BY id DESC LIMIT 1`;
      assert.equal(receipt!.status, result.status);
      assert.equal(result.status, good ? "ok" : "failed");
      assert.equal(calls, good || ["two-pages", "padded-mid", "mixed-pages", "tail-shrank"].includes(kind) ? 3 : 2);
      assert.doesNotMatch(JSON.stringify(receipt), /sensitive-|cursorMark|FIRST_PDATE|abstractText/);
      if (good) {
        assert.equal(s!.fail_count, 0);
        assert.equal(s!.cursor.europePmc.windows.length, kind === "growth" ? 2 : ["tail-self", "two-distinct"].includes(kind) ? 1 : 0);
        if (kind === "growth") assert.equal(s!.cursor.europePmc.windows[0].read, 5);
        if (kind === "overlap" || kind === "adjacent") assert.equal(receipt!.detail.duplicates, 1);
        break;
      }
      const category = kind === "self-early" ? "续页标记未变化"
        : ["padded-mid", "padded"].includes(kind) ? "续页标记前后有空白，保留原进度"
        : ["two-pages", "same-page", "number-text", "mixed-pages", "reused-latest"].includes(kind) ? "同一窗口重复记录，保留原进度"
        : ["non-string", "restart"].includes(kind) ? "窗口末页标记异常，保留原进度" : "窗口计数不一致，保留原进度";
      assert.equal(result.error, `Europe PMC · 第 ${calls} 次请求（固定窗口）· ${category}`);
      assert.deepEqual([s!.cursor,s!.last_ok_at,s!.fail_count],[cursor,prev.last_ok_at,round]);
      assert.equal(result.created, 0);
      assert.deepEqual(await snapshot(id), before);
    }
  });
}

for (const kind of ["first", "last", "after-empty", "after-growth", "late-third"]) {
  test("Europe PMC rejects previously consumed rows across collections: " + kind, async t => {
    const { sid, id, cursor, prior, entry, tail } = await olderScan(t);
    const canonical = { ...config, url: config.url + "&format=json&resultType=core&pageSize=15" };
    const total = kind === "late-third" ? 7 : 6;
    cursor.europePmc.windows[0].hitCount = total;
    await sql`UPDATE sources SET config=${sql.json(canonical)},cursor=${sql.json(cursor)} WHERE id=${sid}`;
    const first = { ...entry, firstPublicationDate: prior, electronicPublicationDate: prior };
    const last = { ...tail, firstPublicationDate: prior, electronicPublicationDate: prior };
    const fresh = { ...last, id: String(Number(last.id) + 1), doi: "10.1234/" + tag() };
    const extra = { ...last, id: String(Number(last.id) + 2), doi: "10.1234/" + tag() };
    const state = async () => (await sql`SELECT cursor,last_ok_at,fail_count FROM sources WHERE id=${sid}`)[0]!;
    const before = await snapshot(id);
    let saved: Awaited<ReturnType<typeof state>> | undefined;
    for (const phase of ["seed", "repeat", "recover"]) {
      let calls = 0;
      const result = await collectSource(sid, { europePmcRead: async url => {
        const p = new URL(url).searchParams;
        const request = { queryString: p.get("query"), cursorMark: p.get("cursorMark"), pageSize: 15, resultType: "core" };
        const reply = (rows: Record<string, unknown>[], hitCount: number, nextCursorMark: string | null = null) =>
          ({ ...listingPage(rows), request, hitCount, nextCursorMark });
        assert(++calls <= 3);
        if (calls === 1) return reply(phase === "seed" ? [] : [first], phase === "seed" ? 0 : 1);
        if (phase === "seed") return calls === 2 ? reply([first], total, "private-4") : reply([last], total, "private-5");
        if (calls === 2) assert.equal(request.cursorMark, "private-5");
        if (phase === "recover") return calls === 2 ? reply(total === 7 ? [fresh, extra] : [fresh], total) : reply([last], 1);
        if (kind === "after-empty" && calls === 2) return reply([], total);
        if (kind === "late-third" && calls === 2) return reply([fresh], total, "private-6");
        const replay = kind === "last" ? { ...last, id: Number(last.id) } : first;
        return kind === "after-growth" ? reply([replay], total + 1, "private-6") : reply([replay], total);
      } });
      const s = await state();
      const [receipt] = await sql`SELECT status,detail,error FROM fetch_runs WHERE source_id=${sid} ORDER BY id DESC LIMIT 1`;
      assert.equal(receipt!.status, result.status);
      assert.doesNotMatch(JSON.stringify(receipt), /recentRecord|private-|cursorMark|FIRST_PDATE|[a-f0-9]{64}/);
      assert.deepEqual(await snapshot(id), before);
      if (phase === "seed") {
        assert.deepEqual([result.status, calls, result.created], ["ok", 3, 2]);
        const w = s.cursor.europePmc.windows[0];
        assert.deepEqual([w.read, w.cursor, w.recentRecordHashes.length], [5, "private-5", 2]);
        assert(w.recentRecordHashes.every((h: string) => /^[a-f0-9]{64}$/.test(h)));
        assert(!s.cursor.europePmc.windows[1].recentRecordHashes);
        saved = s;
      } else if (phase === "repeat") {
        assert.equal(calls, ["late-third", "after-empty"].includes(kind) ? 3 : 2);
        assert.deepEqual([result.status, result.created, s.fail_count], ["failed", 0, 1]);
        assert.equal(result.error, `Europe PMC · 第 ${calls} 次请求（固定窗口）· 同一窗口重复记录，保留原进度`);
        assert.deepEqual([s.cursor, s.last_ok_at], [saved!.cursor, saved!.last_ok_at]);
        assert.equal((await sql`SELECT id FROM articles WHERE source_id=${sid}`).length, 3);
      } else {
        assert.deepEqual([result.status, calls, result.created, s.fail_count], ["ok", 3, total - 5, 0]);
        assert.deepEqual(s.cursor.europePmc.windows, []);
      }
    }
  });
}

test("Europe PMC bounds history only at commit and rejects invalid checkpoints before fetching", async () => {
  const now = Date.parse("2026-01-09T12:00:00Z");
  const src = { ...listing, config: { ...config, url: config.url + "&format=json&resultType=core&pageSize=15" } };
  const batch = (start: number) => Array.from({ length: 15 }, (_, i) =>
    ({ ...index, id: String(start + i), doi: "10.1234/record." + (start + i) }));
  let requests = 0;
  const seed = await fetchEuropePmc(src, { now, read: async () => {
    const out = batch(1000 + requests * 15);
    return { ...listingPage(out), hitCount: 76, nextCursorMark: "step" + ++requests };
  } });
  assert.equal(requests, 3);
  const current = seed.cursor.windows[0]!;
  const history = current.recentRecordHashes!;
  assert.equal(history.length, 45);
  const source = { ...src, cursor: { europePmc: seed.cursor } };
  const run = (repeat: boolean) => {
    let calls = 0;
    return fetchEuropePmc(source, { now, read: async () => {
      if (++calls === 1) return listingPage([]);
      const start = calls === 2 ? 1045 : repeat ? 1000 : 1060;
      return { ...listingPage(batch(start)), hitCount: 76, nextCursorMark: "next" + calls };
    } });
  };
  await assert.rejects(run(true), /duplicate window record/);
  const later = (await run(false)).cursor.windows[0]!;
  assert.equal(later.read, 75);
  assert.equal(later.recentRecordHashes!.length, 45);
  assert.deepEqual(later.recentRecordHashes!.slice(0,15), history.slice(-15));
  assert.equal(current.read, 45);
  for (const bad of [null, {}, history[0], [null], ["X".repeat(64)], [history[0],history[0]],
    [...history, "f".repeat(64)], history]) {
    const invalid = { ...current, read: bad === history ? 44 : 45, recentRecordHashes: bad };
    const cursor = { europePmc: { ...seed.cursor, windows: [invalid] } };
    await assert.rejects(fetchEuropePmc({ ...src, cursor }, { now, read: async () => assert.fail("unexpected request") }),
      /invalid saved progress/);
  }
});
