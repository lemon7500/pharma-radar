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
import { sourceIssue } from "@aihot/contracts/source-issue";
import { emptyPageCheck } from "@aihot/contracts/source-fetch";
import { europePmcQuery, fetchEuropePmc, type EuropePmcCursor } from "@aihot/backend/sources/europe-pmc";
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
  return { sid, id, paper, update, lead, tail, prev: prev! };
}
const listingPage = (result: Record<string, unknown>[]) => ({ hitCount: result.length, resultList: { result } });
const timedOut = () => new DOMException("do-not-record-test-value", "TimeoutError");


// The saved search was unfinished yesterday. Today's independent paper
// can disappear from the newest page while the old search is unavailable.
async function olderScan(t: import("node:test").TestContext) {
  const { sid, id, paper, lead, tail, prev } = await pendingWindow();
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
  return { sid, id, paper, entry, tail, prev, cursor, prior, today };
}

for (const mode of ["saved", "start", "legacy", "latest", "boundary", "canonical", "third", "fake"] as const) {
  test("second empty response: " + mode, async t => {
    const { sid, entry, tail, cursor, prev, prior } = await olderScan(t);
    if (mode === "latest") cursor.europePmc = prev.cursor.europePmc;
    const w = cursor.europePmc.windows[0];
    if (mode === "start" || mode === "legacy") Object.assign(w, { read: 0, hitCount: 0, cursor: "*", recentCursorHashes: [], recentRecordHashes: [] });
    if (mode === "boundary") w.hitCount = w.read;
    const canonical = { ...config, url: config.url + "&format=json&resultType=core&pageSize=15" };
    const cfg = mode === "saved" ? { ...canonical, headers: {} }
      : mode === "legacy" ? { ...canonical, authorPaths: ["authorString"], externalIdPath: "id", url: canonical.url + "&sort_date=y" }
      : canonical;
    await sql`UPDATE sources SET config=${sql.json(cfg)}, cursor=${sql.json(cursor)} WHERE id=${sid}`;
    let requests = 0;
    const result = await collectSource(sid, { europePmcRead: async () => {
      if (++requests === 1) return listingPage([entry]);
      if (mode === "third" && requests === 2) return { ...listingPage([{ ...tail, firstPublicationDate: prior }]), hitCount: 5, nextCursorMark: "private-marker" };
      if (mode === "fake") throw new FetchError("Europe PMC empty page before total");
      return { ...listingPage([]), hitCount: 5, nextCursorMark: "private-marker" };
    } });
    assert.deepEqual([result.status, requests], ["failed", mode === "third" ? 3 : 2]);
    const [row] = await sql`SELECT s.cursor, s.last_ok_at, f.detail FROM sources s
      JOIN fetch_runs f ON f.source_id=s.id WHERE s.id=${sid} ORDER BY f.id DESC LIMIT 1`;
    assert.deepEqual([row!.cursor, row!.last_ok_at], [cursor, prev.last_ok_at]);
    assert.doesNotMatch(JSON.stringify(row!.detail ?? {}), /private-marker|p3|query|sort_date|https?:|cursor/i);
    if (mode === "canonical" || mode === "third" || mode === "fake") {
      assert.equal(row!.detail?.emptyPath, undefined);
      if (mode === "canonical") assert.equal(row!.detail.savedEmpty.token, "present");
    } else {
      assert.deepEqual(row!.detail, { emptyPath: { profile: mode === "saved" ? "other" : mode === "legacy" ? "legacy" : "standard",
        position: mode === "legacy" ? "start" : mode } });
    }
  });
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
      assert.deepEqual([f!.status, f!.new_count, f!.detail, f!.error], ["failed", added, { partialLatest: true, emptyPath: { profile: "other", position: "saved" } }, result.error]);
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

  await t.test("legacy sort does not authorize a header retry", async t => {
    const { sid, cursor, prev } = await olderScan(t);
    const legacy = { ...config, authorPaths: ["authorString"], externalIdPath: "id",
      url: config.url + "&format=json&resultType=core&pageSize=15&sort_date=y" };
    await sql`UPDATE sources SET config=${sql.json(legacy)} WHERE id=${sid}`;
    let calls = 0;
    const result = await collectSource(sid, { europePmcRead: async () => { calls++; throw timeout; } });
    const [s] = await sql`SELECT cursor,last_ok_at FROM sources WHERE id=${sid}`;
    assert.deepEqual([calls, result.status, s!.cursor, s!.last_ok_at], [1, "failed", cursor, prev.last_ok_at]);
  });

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
      const { sid, id, entry, cursor, prev, tail, prior } = await olderScan(t);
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
          if (kind === "success") return { ...listingPage([{ ...tail, firstPublicationDate: prior }]),
            hitCount: 4, request: { cursorMark: mark, queryString } };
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

// Older packs put sorting outside the query. The effective search and
// saved queryKey must still agree, without accepting arbitrary URL options.
for (const kind of ["resume", "empty", "shrink", "incomplete", "conflict", "wrong-sort", "twice", "extra", "mixed", "headers",
  "missing-history", "partial-history", "known-duplicate", "extra-date", "mapped", "filtered", "replayed-old"]) {
  test("legacy Europe PMC sort: " + kind, async t => {
    const { sid, id, entry, tail, prev, cursor, prior } = await olderScan(t);
    const resumes = ["resume", "missing-history", "partial-history", "known-duplicate", "replayed-old"].includes(kind);
    const w = cursor.europePmc.windows[0];
    const digest = (key: string) => createHash("sha256").update("epmc-record\0").update(key).digest("hex");
    if (kind === "resume" || kind === "known-duplicate" || kind === "partial-history") {
      w.recentRecordHashes = ["paper1", "paper2", kind === "known-duplicate"
        ? "https://europepmc.org/article/MED/" + tail.id : "paper3"].map(digest);
      if (kind === "partial-history") w.recentRecordHashes.shift();
    }
    const query = kind === "extra-date" ? config.url.replace("drug", "drug+AND+FIRST_PDATE:[NOW-7DAYS+TO+NOW]")
      : config.url + (kind === "mixed" ? "+sort_date%3Ay" : "");
    const sort = kind === "wrong-sort" ? "n" : kind === "twice" ? "y&sort_date=y" : kind === "extra" ? "y&extra=y" : "y";
    if (kind === "extra-date") {
      for (const [row, key] of [[cursor.europePmc, "queryKey"], [w, "query"]] as const) {
        row[key] = row[key].replace(/FIRST_PDATE:\[[^\]]+\]/, "$& AND $&");
      }
    }
    const legacy = { ...config, authorPaths: ["authorString"], externalIdPath: "id",
      titlePaths: kind === "mapped" ? ["title", "name"] : ["title"],
      ...(kind === "filtered" ? { urlTemplateFallback: "https://example.invalid/{id}" } : {}),
      url: query + "&format=json&resultType=core&pageSize=15&sort_date=" + sort,
      ...(kind === "headers" ? { headers: {} } : {}) };
    await sql`UPDATE sources SET config=${sql.json(legacy)}, cursor=${sql.json(cursor)} WHERE id=${sid}`;
    const oldId = kind === "replayed-old" ? (await sql`SELECT url FROM articles WHERE id=${id}`)[0]!.url.split("/").at(-1) : tail.id;
    const urls: string[] = [];
    const result = await collectSource(sid, { europePmcRead: async url => {
      const p = new URL(url).searchParams;
      const request = { cursorMark: p.get("cursorMark"), queryString: p.get("query"), resultType: "core", pageSize: 15 };
      if (urls.push(url) === 1) return { ...listingPage([entry]), request };
      if (resumes && urls.length === 3) {
        return { ...listingPage([{ ...tail, id: oldId, firstPublicationDate: prior, electronicPublicationDate: prior }]), hitCount: 4, request };
      }
      const hitCount = kind === "shrink" ? 0 : resumes || kind === "incomplete" ? 4
        : kind === "conflict" && urls.length === 3 ? 6 : 5;
      return { ...listingPage([]), hitCount, request: kind === "incomplete" ? undefined : request };
    } });
    const [s] = await sql`SELECT cursor,last_ok_at FROM sources WHERE id=${sid}`;
    const [f] = await sql`SELECT detail,error FROM fetch_runs WHERE source_id=${sid} ORDER BY id DESC LIMIT 1`;
    assert.doesNotMatch(JSON.stringify([f!.detail, f!.error]), /p3|cursorMark|FIRST_PDATE|abstractText|sort_date/);
    const replay = resumes || kind === "empty" || kind === "conflict";
    assert.equal(urls.length, replay ? 3 : 2);
    if (replay) assert.equal(urls[1], urls[2]);
    const saved = new URL(urls[1]!).searchParams;
    assert.equal(saved.has("sort_date"), false);
    assert.equal(saved.get("query"), cursor.europePmc.windows[0].query);
    assert.equal(saved.get("cursorMark"), cursor.europePmc.windows[0].cursor);
    const diagnostic = f!.detail?.savedEmpty;
    if (kind === "resume") {
      assert.deepEqual([result.status, result.created, diagnostic?.replay], ["ok", 2, "rows"]);
      assert.equal(s!.cursor.europePmc.windows[0].read, 0);
    } else {
      assert.deepEqual([result.status, result.created, s!.cursor, s!.last_ok_at],
        ["failed", kind === "empty" ? 1 : 0, cursor, prev.last_ok_at]);
      if (kind === "known-duplicate") assert.match(result.error!, /同一窗口重复记录/);
      else if (resumes) assert.match(result.error!, /缺少完整的已读记录/);
      else if (kind === "empty") assert.equal(diagnostic?.replay, "empty-again");
      else if (kind === "shrink") assert.equal(diagnostic?.total, "decreased");
      else if (kind === "incomplete") assert.equal(diagnostic?.echo, "incomplete");
      else if (kind === "conflict") assert.equal(diagnostic?.replay, "requested");
      else assert.equal(diagnostic, undefined);
    }
  });
}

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

for (const kind of ["first", "last", "after-empty", "after-growth", "late-third", "gap-final", "gap-more"]) {
  test("Europe PMC rejects duplicate or unverifiable rows across collections: " + kind, async t => {
    const { sid, id, paper, cursor, prior, entry, tail } = await olderScan(t);
    const canonical = { ...config, url: config.url + "&format=json&resultType=core&pageSize=15" };
    const sparse = kind === "gap-final" || kind === "gap-more";
    const total = kind === "late-third" || kind === "gap-more" ? 7 : 6;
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
        if ((kind === "after-empty" || sparse) && calls === 2) return reply([], total);
        // The imported v1 prefix includes paper, but only first and last have saved hashes.
        if (kind === "gap-final") return reply([{ ...paper, firstPublicationDate: prior }], total);
        if (kind === "gap-more") return reply([fresh], total, "private-6");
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
        assert.deepEqual(s.cursor.europePmc.recordHistory, { format: "epmc-records", read: 5, retained: 2 });
        const w = s.cursor.europePmc.windows[0];
        assert.deepEqual([w.read, w.cursor, w.recentRecordHashes.length], [5, "private-5", 2]);
        assert(w.recentRecordHashes.every((h: string) => /^[a-f0-9]{64}$/.test(h)));
        assert(!s.cursor.europePmc.windows[1].recentRecordHashes);
        saved = s;
      } else if (phase === "repeat") {
        assert.equal(calls, sparse || ["late-third", "after-empty"].includes(kind) ? 3 : 2);
        assert.deepEqual([result.status, result.created, s.fail_count], ["failed", 0, 1]);
        if (sparse) assert.equal(receipt!.detail.savedEmpty.replay, "requested");
        const reason = sparse ? "缺少完整的已读记录" : "同一窗口重复记录";
        assert.equal(result.error, `Europe PMC · 第 ${calls} 次请求（固定窗口）· ${reason}，保留原进度`);
        assert.deepEqual([s.cursor, s.last_ok_at], [saved!.cursor, saved!.last_ok_at]);
        assert.equal((await sql`SELECT id FROM articles WHERE source_id=${sid}`).length, 3);
      } else {
        assert.deepEqual([result.status, calls, result.created, s.fail_count], ["ok", 3, total - 5, 0]);
        assert.deepEqual(s.cursor.europePmc.windows, []);
      }
    }
  });
}

test("Europe PMC accepts a confirmed replay from a short complete v2 history", async () => {
  const now = Date.parse("2026-01-09T12:00:00Z");
  const src = { ...listing, config: { ...config, url: config.url + "&format=json&resultType=core&pageSize=15" } };
  const record = (n: number) => ({ ...index, id: String(2000 + n), doi: "10.1234/replay." + n,
    firstPublicationDate: "2026-01-09", electronicPublicationDate: "2026-01-09" });
  let pages = 0;
  const seed = await fetchEuropePmc(src, { now, read: async () =>
    ({ ...listingPage([record(++pages)]), hitCount: 4, nextCursorMark: "page-" + pages }) });
  assert.deepEqual(seed.cursor.recordHistory, { format: "epmc-records", read: 3, retained: 3 });
  const replays: string[] = [];
  let calls = 0;
  const resumed = await fetchEuropePmc({ ...src, cursor: { initializedAt: "2026-01-09", europePmc: seed.cursor } }, {
    now: now + 86_400_000, onSavedEmpty: d => { replays.push(d.replay); }, read: async url => {
      const p = new URL(url).searchParams;
      const request = { queryString: p.get("query"), cursorMark: p.get("cursorMark"), pageSize: 15, resultType: "core" };
      assert.equal(request.cursorMark, ++calls === 1 ? "*" : "page-3");
      return { ...listingPage(calls === 3 ? [record(4)] : []), request, hitCount: calls === 1 ? 0 : 4 };
    },
  });
  assert.equal(calls, 3);
  assert.deepEqual(replays, ["none", "requested", "rows"]);
  assert.deepEqual(resumed.candidates.map(row => row.url), ["https://europepmc.org/article/MED/2004"]);
  assert.deepEqual(resumed.cursor.windows.map(w => [w.from, w.to, w.cursor, w.read]),
    [["2026-01-09", "2026-01-10", "*", 0]]);
});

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

test("saved history label: preserve a sanitized cause in both the API and the runs loader", () => {
  const label = "第 3 次请求（固定窗口）· 缺少完整的已读记录，保留原进度";
  const raw = "Europe PMC · " + label;
  assert.equal(sourceIssue(raw), label);
  assert.equal(sourceIssue(sourceIssue(raw), true), label);
  for (const dirty of [raw + " ", raw + "\n", raw + " https://example.invalid/?x=1", raw + " cursorMark=example", label]) {
    assert.equal(sourceIssue(dirty), "其他采集异常（原文已隐藏）");
    if (dirty !== label) assert.equal(sourceIssue(dirty, true), "其他采集异常（原文已隐藏）");
  }
});

// After a contradictory empty page a full rolling tail is not necessarily
// a complete history. Model both a final page and an intermediate one.
for (const [readCount, total, chain] of [[68, 71, 2], [521, 760, 16], [45, 48, 2], [46, 49, 2]] as const) {
  const modes = readCount < 68 ? ["unique"] : ["outside-tail", "unique", "direct", "double-empty",
    "legacy-empty", "no-confirmation", "boundary", "drift", "wrong-query", "legacy-unique"];
  for (const mode of modes) {
    test("long Europe PMC " + readCount + " " + mode, async t => {
      const { sid, id, entry, tail, prev, cursor, today } = await olderScan(t);
      const start = cursor.europePmc.windows[0];
      const day = (ago: number) => new Date(Date.parse(today) - ago * 86_400_000).toISOString().slice(0, 10);
      const query = (from: string, to: string) =>
        start.query.replace(/FIRST_PDATE:\[[^\]]+\]/, "FIRST_PDATE:[" + from + " TO " + to + "]");
      const from = day(chain + 3), to = day(chain + 2);
      const digest = (url: string) => createHash("sha256").update("epmc-record\0").update(url).digest("hex");
      const history = Array.from({ length: 45 }, (_, i) => digest("https://europepmc.org/article/MED/" + (100000 + i)));
      const first = { ...start, from, to, query: query(from, to), read: readCount, hitCount: total, recentRecordHashes: history };
      cursor.europePmc.windows = [first, ...Array.from({ length: chain - 1 }, (_, i) => {
        const a = day(chain + 2 - i), b = day(chain + 1 - i);
        return { from: a, to: b, query: query(a, b), read: 0, hitCount: 0, cursor: "*" };
      })];
      cursor.europePmc.queuedThrough = day(3);
      const canonical = { ...config, authorPaths: ["authorString"], externalIdPath: "id",
        url: config.url + "&format=json&resultType=core&pageSize=15" + (mode.startsWith("legacy") ? "&sort_date=y" : "") };
      await sql`UPDATE sources SET config=${sql.json(canonical)}, cursor=${sql.json(cursor)} WHERE id=${sid}`;
      const before = await snapshot(id);
      const [seed] = await sql`SELECT url,bibliography->>'doi' AS doi FROM articles WHERE id=${id}`;
      const oldId = seed!.url.split("/").at(-1);
      assert(!history.includes(digest(seed!.url)));
      const size = Math.min(total - readCount, 15);
      const older = Array.from({ length: size }, (_, i) => ({
        ...tail, firstPublicationDate: to, electronicPublicationDate: to,
        id: i === 0 && mode === "outside-tail" ? oldId : String(Number(tail.id) + i),
        doi: i === 0 && mode === "outside-tail" ? seed!.doi : "10.1234/" + tag(),
      }));
      const latest = mode === "no-confirmation" ? { ...entry, electronicPublicationDate: undefined }
        : mode === "boundary" ? { ...entry, firstPublicationDate: day(3), electronicPublicationDate: day(3) } : entry;
      const partial = mode === "double-empty" || mode === "legacy-empty";
      const empty = partial || ["no-confirmation", "boundary", "drift", "wrong-query"].includes(mode);
      for (const turn of partial ? [1, 2] : [1]) {
        const urls: string[] = [];
        const result = await collectSource(sid, { europePmcRead: async url => {
          const p = new URL(url).searchParams;
          const request = { cursorMark: p.get("cursorMark"), queryString: p.get("query"), resultType: "core", pageSize: 15 };
          if (urls.push(url) === 1) return { ...listingPage([latest]), request };
          if (mode === "direct" && urls.length === 3) {
            if (readCount !== 521) return { ...listingPage([]), request };
            return { ...listingPage([{ ...older[0], id: String(Number(tail.id) + 16), doi: "10.1234/" + tag() }]),
              hitCount: total, nextCursorMark: "synthetic-following", request };
          }
          if (mode !== "direct" && (urls.length === 2 || empty)) {
            return { ...listingPage([]), hitCount: total + (empty ? 1 : 0) + (mode === "drift" && urls.length === 3 ? 1 : 0),
              request: mode === "wrong-query" && urls.length === 3 ? { ...request, queryString: "different-search" } : request };
          }
          return { ...listingPage(older), hitCount: total, request, nextCursorMark: total === readCount + size ? null : "synthetic-next" };
        } });
        assert.equal(urls.length, 3);
        assert.equal(new URL(urls[1]!).searchParams.get("query"), first.query);
        assert.equal(new URL(urls[1]!).searchParams.get("cursorMark"), first.cursor);
        if (mode !== "direct") assert.equal(urls[1], urls[2]);
        const [saved] = await sql`SELECT cursor,last_ok_at,fail_count FROM sources WHERE id=${sid}`;
        const [f] = await sql`SELECT status,detail,error,new_count FROM fetch_runs WHERE source_id=${sid} ORDER BY id DESC LIMIT 1`;
        assert.doesNotMatch(JSON.stringify([f!.detail, f!.error]), /p3|synthetic-next|different-search|FIRST_PDATE|abstractText|cursorMark/);
        if (mode === "direct" || readCount === 45) {
          assert.deepEqual([result.status, result.created, saved!.fail_count], ["ok", 1 + size + (readCount === 521 ? 1 : 0), 0]);
          const next = saved!.cursor.europePmc.windows[0];
          if (readCount === 521) assert.deepEqual([next.read, next.cursor], [537, "synthetic-following"]);
          else assert.notEqual(next.query, first.query);
          continue;
        }
        assert.equal(result.status, "failed", "retain the incomplete window");
        assert.deepEqual([saved!.cursor, saved!.last_ok_at, saved!.fail_count], [cursor, prev.last_ok_at, turn]);
        assert.deepEqual(await snapshot(id), before);
        const added = partial && turn === 1 ? 1 : 0;
        assert.deepEqual([result.created, result.revised, f!.status, f!.new_count], [added, 0, "failed", added]);
        if (!empty) {
          assert.match(result.error!, /缺少完整的已读记录/);
          const check = emptyPageCheck(f!.detail.savedEmpty, { state: "failed", startedAt: null, finishedAt: null }, sourceIssue(f!.error));
          assert.equal(check?.replay, "requested");
          assert.equal(check?.total, "unchanged");
        }
        const rows = await sql`SELECT id,bibliography->>'doi' AS doi FROM articles WHERE source_id=${sid} AND id<>${id}`;
        assert.equal(rows.length, partial ? 1 : 0);
        if (partial) {
          assert.equal(f!.detail.savedEmpty.replay, "empty-again");
          assert.equal(rows[0]!.doi, entry.doi);
          assert.equal(Number((await snapshot(rows[0]!.id)).jobs), 1);
        }
        if (mode === "no-confirmation" || mode === "boundary") assert.equal(f!.detail.savedEmpty.eligibleLatest, 0);
      }
    });
  }
}

test("long Europe PMC 68 evicted", async t => {
  // Read 68 real fixture rows through the fetcher, then put the first
  // one back on the last page after its hash has actually been evicted.
  const { sid, id, prev, entry, today, prior } = await olderScan(t);
  const canonical = { ...config, url: config.url + "&format=json&resultType=core&pageSize=15" };
  const now = Date.parse(prior + "T12:00:00Z");
  const records = Array.from({ length: 71 }, (_, i) => ({
    ...entry, id: String(Number(entry.id) + i + 1), doi: "10.1234/" + tag(),
    firstPublicationDate: prior, electronicPublicationDate: prior,
  }));
  const first = { ...listing, config: canonical };
  const fixed = async (url: string) => {
    const at = new URL(url).searchParams.get("cursorMark")!;
    assert(["*", "15", "30", "45", "60"].includes(at));
    const i = at === "*" ? 0 : Number(at);
    const end = Math.min(i + 15, 68);
    return { ...listingPage(records.slice(i, end)), hitCount: 71, nextCursorMark: String(end) };
  };
  const start = await fetchEuropePmc(first, { now, read: fixed });
  assert.deepEqual([start.cursor.windows[0]?.read, start.candidates.length], [45, 45]);
  const checkpoint = await fetchEuropePmc({ ...first, cursor: { europePmc: start.cursor } }, { now, read: fixed });
  const w = checkpoint.cursor.windows[0]!;
  const hash = createHash("sha256").update("epmc-record\0https://europepmc.org/article/MED/" + records[0]!.id).digest("hex");
  assert.equal(start.cursor.windows[0]!.recentRecordHashes![0], hash);
  assert.deepEqual([w.read, w.hitCount, w.recentRecordHashes?.length, w.recentRecordHashes?.includes(hash)], [68, 71, 45, false]);
  const cursor = { ...prev.cursor, europePmc: checkpoint.cursor };
  await sql`UPDATE sources SET config=${sql.json(canonical)}, cursor=${sql.json(cursor)} WHERE id=${sid}`;
  const before = await snapshot(id);
  for (const recover of [false, true]) {
    const urls: string[] = [];
    const result = await collectSource(sid, { europePmcRead: async url => {
      const p = new URL(url).searchParams;
      const request = { cursorMark: p.get("cursorMark"), queryString: p.get("query"), resultType: "core", pageSize: 15 };
      if (urls.push(url) === 1) return { ...listingPage([entry]), request };
      if (!recover && urls.length === 2) return { ...listingPage([]), request, hitCount: 71 };
      if (recover && urls.length === 3) return { ...listingPage([]), request };
      const last = records.slice(68);
      if (!recover) last[0] = records[0]!;
      return { ...listingPage(last), hitCount: 71, request };
    } });
    assert.equal(urls.length, 3);
    assert.equal(new URL(urls[1]!).searchParams.get("cursorMark"), "68");
    assert.equal(new URL(urls[1]!).searchParams.get("query"), w.query);
    const [s] = await sql`SELECT cursor,fail_count,last_ok_at FROM sources WHERE id=${sid}`;
    const rows = await sql`SELECT bibliography->>'doi' AS doi FROM articles WHERE source_id=${sid} AND id<>${id}`;
    if (!recover) {
      assert.equal(urls[1], urls[2]);
      assert.equal(result.status, "failed", "retain the incomplete window");
      assert.match(result.error!, /缺少完整的已读记录/);
      assert.deepEqual([result.created, rows.length, s!.cursor, s!.fail_count, s!.last_ok_at], [0, 0, cursor, 1, prev.last_ok_at]);
    } else {
      assert.notEqual(urls[1], urls[2]);
      assert.deepEqual([result.status, result.created, s!.fail_count, s!.cursor.europePmc.windows], ["ok", 4, 0, []]);
      assert.equal(s!.cursor.europePmc.queuedThrough, today);
      assert.deepEqual(rows.map(r => r.doi).sort(), [entry.doi, ...records.slice(68).map(r => r.doi)].sort());
    }
    assert.deepEqual(await snapshot(id), before);
  }
});

// A real core listing can return 15 + 10 + an empty confirmation for 25 hits.
// A further position on the empty reply is inconsistent, even at a matching total.
for (const kind of ["new", "cycle", "missing-echo", "wrong-size", "wrong-type", "missing-query",
  "legacy-new", "legacy-no-position", "third-new", "third-no-echo", "blank", "number", "smaller",
  "larger", "shrink-to-read", "restart", "padded-self", "no-list", "wrong-query", "same", "absent", "null", "legacy-same", "third-absent"]) {
  test("Europe PMC terminal confirmation: " + kind, async t => {
    const { sid, id, cursor, prior, tail, prev } = await olderScan(t);
    const canonical = { ...config, authorPaths: ["authorString"], externalIdPath: "id",
      url: config.url + "&format=json&resultType=core&pageSize=15" + (kind.startsWith("legacy-") ? "&sort_date=y" : "") };
    const w = cursor.europePmc.windows[0];
    const third = kind.startsWith("third-");
    w.read = third || kind === "shrink-to-read" ? 24 : 25;
    w.hitCount = 25;
    w.recentCursorHashes = [createHash("sha256").update("hidden-earlier").digest("hex")];
    await sql`UPDATE sources SET config=${sql.json(canonical)},cursor=${sql.json(cursor)} WHERE id=${sid}`;
    const before = await snapshot(id);
    const older = { ...tail, firstPublicationDate: prior, electronicPublicationDate: prior };
    const good = ["same", "absent", "null", "legacy-same", "third-absent"].includes(kind);
    for (const recovery of good ? [false] : [false, true]) {
      const marks: (string | null)[] = [];
      const result = await collectSource(sid, { europePmcRead: async url => {
        const p = new URL(url).searchParams;
        const request = { cursorMark: p.get("cursorMark"), queryString: p.get("query"), resultType: "core", pageSize: 15 };
        const call = marks.push(request.cursorMark);
        assert(call <= 3);
        if (call === 1 || (!third && call === 3)) return { ...listingPage([]), request };
        assert.equal(request.queryString, w.query);
        if (third && call === 2) return { ...listingPage([older]), hitCount: 25, request, nextCursorMark: "hidden-end" };
        const reply = { resultList: { result: [] }, request, hitCount: 25 };
        if (recovery) return kind === "shrink-to-read" ? { ...reply, resultList: { result: [older] } } : reply;
        switch (kind) {
          case "legacy-new": case "new": case "third-new": return { ...reply, nextCursorMark: "hidden-fresh" };
          case "cycle": return { ...reply, nextCursorMark: "hidden-earlier" };
          case "third-no-echo": case "missing-echo": return { ...reply, request: undefined };
          case "wrong-size": return { ...reply, request: { ...request, pageSize: 30 } };
          case "wrong-type": return { ...reply, request: { ...request, resultType: "lite" } };
          case "wrong-query": return { ...reply, request: { ...request, queryString: "hidden-query" } };
          case "missing-query": return { ...reply, request: { cursorMark: request.cursorMark, resultType: "core", pageSize: 15 } };
          case "legacy-no-position": return { ...reply, request: { queryString: request.queryString, resultType: "core", pageSize: 15 } };
          case "blank": return { ...reply, nextCursorMark: "" };
          case "number": return { ...reply, nextCursorMark: 4 };
          case "restart": return { ...reply, nextCursorMark: "*" };
          case "padded-self": return { ...reply, nextCursorMark: " " + request.cursorMark };
          case "shrink-to-read": case "smaller": return { ...reply, hitCount: 24 };
          case "larger": return { ...reply, hitCount: 26 };
          case "no-list": return { request, hitCount: 25 };
          case "legacy-same": case "same": return { ...reply, nextCursorMark: request.cursorMark };
          case "null": return { ...reply, nextCursorMark: null };
          default: return reply;
        }
      } });
      const [s] = await sql`SELECT cursor,last_ok_at,fail_count FROM sources WHERE id=${sid}`;
      const [f] = await sql`SELECT status,detail,error FROM fetch_runs WHERE source_id=${sid} ORDER BY id DESC LIMIT 1`;
      assert.doesNotMatch(JSON.stringify(f), /hidden-|cursorMark|FIRST_PDATE|abstractText|[a-f0-9]{64}/);
      assert.equal(f!.status, result.status);
      assert.deepEqual(await snapshot(id), before);
      if (!good && !recovery) {
        assert.equal(result.status, "failed", "keep the terminal checkpoint");
        assert.deepEqual(marks, third ? ["*", w.cursor, "hidden-end"] : ["*", w.cursor]);
        assert.deepEqual([s!.cursor, s!.last_ok_at, s!.fail_count, result.created], [cursor, prev.last_ok_at, 1, 0]);
        assert(sourceIssue(result.error!));
      } else {
        assert.deepEqual(marks, ["*", w.cursor, third ? "hidden-end" : "*"]);
        assert.deepEqual([result.status, result.created, s!.fail_count], ["ok", third || kind === "shrink-to-read" ? 1 : 0, 0]);
        assert.notEqual(s!.last_ok_at, null);
        assert.equal(s!.cursor.europePmc.windows.length, third ? 1 : 0);
        if (third) assert.equal(s!.cursor.europePmc.windows[0].cursor, "*");
      }
    }
  });
}

test("Europe PMC terminal confirmation: three-page boundary", async () => {
  const now = Date.parse("2026-12-13T12:00:00Z");
  const src = { ...listing, config: { ...config, url: config.url + "&format=json&resultType=core&pageSize=15" } };
  const marks: (string | null)[] = [];
  const read = async (url: string) => {
    const p = new URL(url).searchParams;
    const request = { cursorMark: p.get("cursorMark"), queryString: p.get("query"), resultType: "core", pageSize: 15 };
    marks.push(request.cursorMark);
    const at = request.cursorMark === "*" ? 0 : Number(request.cursorMark);
    const size = Math.min(15, 37 - at);
    const result = Array.from({ length: size }, (_, i) => ({ ...index, id: String(at + i + 100), doi: "10.1234/record." + (at + i) }));
    return { resultList: { result }, hitCount: 37, request, ...(size ? { nextCursorMark: String(at + size) } : {}) };
  };
  const start = await fetchEuropePmc(src, { now, read });
  assert.deepEqual(marks, ["*", "15", "30"]);
  assert.equal(start.candidates.length, 37);
  assert.equal(start.cursor.windows[0]?.read, 37);
  assert.equal(start.cursor.windows[0]?.cursor, "37");
  const checkpoint = structuredClone(start.cursor);
  const end = await fetchEuropePmc({ ...src, cursor: { europePmc: start.cursor } }, { now, read });
  assert.deepEqual(marks.slice(3), ["*", "37"]);
  assert.deepEqual(start.cursor, checkpoint);
  assert.deepEqual(end.cursor.windows, []);
});

test("Europe PMC terminal confirmation: contradictory empty start", async () => {
  const src = { ...listing, config: { ...config, url: config.url + "&format=json&resultType=core&pageSize=15" } };
  await assert.rejects(fetchEuropePmc(src, { read: async () => ({ ...listingPage([]), nextCursorMark: "hidden-fresh" }) }),
    /invalid end token/, "keep the terminal checkpoint");
});

// An exhausted historical cursor can outlive the total it was saved with.
// An independently confirmed latest row never repairs the historical checkpoint.
for (const variant of ["new", "legacy", "missing-history", "duplicate", "no-echo", "lease", "rows", "drift", "token", "old"]) {
  test("Europe PMC saved end with a growing total: " + variant, async () => {
    const now = Date.parse("2026-12-13T12:00:00Z");
    const url = config.url + "&format=json&resultType=core&pageSize=15" + (variant === "legacy" ? "&sort_date=y" : "");
    const src = { ...listing, config: { ...config, authorPaths: ["authorString"], externalIdPath: "id", url } };
    const entry = (id: number, date: string) => ({
      ...index, id: String(id), pmid: String(id), doi: "10.1234/synthetic." + id,
      firstPublicationDate: date, electronicPublicationDate: date,
      abstractText: "We compared drug discovery methods on a synthetic benchmark. Two independent approaches to screening were evaluated. The ranking remained stable across simulated datasets.",
    });
    const echo = (page: string) => {
      const q = new URL(page).searchParams;
      return { cursorMark: q.get("cursorMark"), queryString: q.get("query"), pageSize: 15, resultType: "core" };
    };
    const { cursor } = await fetchEuropePmc(src, { now, read: async page => {
      const request = echo(page);
      const at = request.cursorMark === "*" ? 0 : Number(request.cursorMark);
      const n = Math.min(15, 37 - at);
      const rows = Array.from({ length: n }, (_, i) => entry(60000 + at + i, "2026-12-11"));
      return { ...listingPage(rows), hitCount: 37, request, nextCursorMark: String(at + n) };
    } });
    const w = cursor.windows[0]!;
    assert.deepEqual([w.read, w.hitCount, w.recentRecordHashes?.length], [37, 37, 37]);
    if (variant === "missing-history") {
      cursor.version = 1;
      delete cursor.recordHistory;
      w.recentRecordHashes!.shift();
    }
    const checkpoint = structuredClone(cursor);
    const calls: string[] = [], kept: string[] = [], paths: string[] = [], replays: string[] = [];
    let leaseChecks = 0;
    const eligible = variant === "new" || variant === "legacy";
    const replay = eligible || ["rows", "drift", "token"].includes(variant);
    const newer = entry(variant === "duplicate" ? 60001 : 60100, variant === "old" ? "2026-12-13" : "2026-12-14");
    await assert.rejects(fetchEuropePmc({ ...src, cursor: { europePmc: cursor, initializedAt: "2026-12-13T12:00:00Z" } }, {
      now: now + 86_400_000,
      beforeLatestRetry: async () => { leaseChecks++; if (variant === "lease") throw new Error("ownership changed"); },
      onContinuationInterruption: rows => { kept.push(...rows.map(r => r.url)); },
      onEmptyPath: p => { paths.push(p.position); },
      onSavedEmpty: d => { replays.push(d.replay); },
      read: async page => {
        const call = calls.push(page), request = echo(page);
        if (call === 1) return { ...listingPage([newer]), request };
        if (call === 2) return { ...listingPage([]), hitCount: 38, request: variant === "no-echo" ? undefined : request };
        const rows = variant === "rows" ? [entry(61000, "2026-12-11")] : [];
        return { ...listingPage(rows), request, hitCount: variant === "drift" ? 39 : 38,
          nextCursorMark: variant === "token" ? "unexpected" : null };
      },
    }), variant === "lease" ? /ownership changed/ : variant === "rows" ? /inconsistent window count/
      : variant === "drift" || variant === "token" ? /inconsistent replay/ : /empty page before total/);
    assert.deepEqual(cursor, checkpoint);
    assert.deepEqual(paths, ["boundary"]);
    assert.equal(leaseChecks, replay || variant === "lease" ? 1 : 0);
    assert.equal(calls.length, replay ? 3 : 2);
    if (replay) assert.equal(calls[1], calls[2]);
    assert.deepEqual(kept, eligible ? ["https://europepmc.org/article/MED/60100"] : []);
    assert.deepEqual(replays, eligible ? ["requested", "empty-again"] : replay ? ["requested"] : []);
  });
}

for (const size of [68, 521, 975]) {
  test("Europe PMC ordinary nonempty continuation rejects earlier records across rounds at " + size, async () => {
    const now = Date.parse("2026-12-13T12:00:00Z");
    const src = { ...listing, config: { ...config, url: config.url + "&format=json&resultType=core&pageSize=15" } };
    const total = size + 3;
    const entry = (i: number) => ({
      ...index, id: String(51000 + i), pmid: String(51000 + i), doi: "10.1234/sample." + i,
      firstPublicationDate: "2026-12-12", electronicPublicationDate: "2026-12-12",
    });
    let calls = 0;
    const pages = (repeat?: number) => async (url: string) => {
      assert(++calls <= 3);
      const q = new URL(url).searchParams;
      const cursorMark = q.get("cursorMark");
      const start = cursorMark === "*" ? 0 : Number(cursorMark);
      const request = { cursorMark, queryString: q.get("query"), resultType: "core", pageSize: 15 };
      const end = start === size ? total : Math.min(start + 15, size);
      const records = Array.from({ length: end - start }, (_, i) => entry(start + i));
      if (start === size && repeat !== undefined) records[0] = entry(repeat);
      return { ...listingPage(records), hitCount: total, request, nextCursorMark: end < total ? String(end) : null };
    };
    let { cursor } = await fetchEuropePmc(src, { now, read: pages() });
    for (let pos = 45; pos < size; pos += 30) {
      assert.equal(cursor.windows[0]?.read, pos);
      calls = 0;
      ({ cursor } = await fetchEuropePmc({ ...src, cursor: { europePmc: cursor } }, { now, read: pages() }));
    }
    const checkpoint = structuredClone(cursor);
    const w = cursor.windows[0]!;
    assert.deepEqual([w.read, w.recentRecordHashes?.length], [size, 45]);
    const resume = { ...src, cursor: { europePmc: cursor } };
    for (const repeat of [Math.max(0, size - 960), size - 46, size - 1]) {
      calls = 0;
      await assert.rejects(fetchEuropePmc(resume, { now, read: pages(repeat) }), /duplicate window record/);
      assert.equal(calls, 2);
      assert.deepEqual(cursor, checkpoint);
    }
    calls = 0;
    const done = await fetchEuropePmc(resume, { now, read: pages() });
    assert.deepEqual([done.cursor.windows.length, done.candidates.length, calls], [0, 18, 2]);
    const older = w.earlierRecordHashes!;
    assert.equal(older.length, Math.min(960, size) - 45);
    assert(JSON.stringify(older).length < 64 * 1024);
    assert(older.every(h => /^[0-9a-f]{64}$/.test(h)));
    assert.equal(new Set([...older, ...w.recentRecordHashes!]).size, Math.min(960, size));
    if (size !== 68) return;
    calls = 0;
    await assert.rejects(fetchEuropePmc({ ...resume, config: { ...resume.config, headers: {} } },
      { now, read: pages() }), /invalid saved progress/);
    assert.equal(calls, 0);
    assert.deepEqual(cursor, checkpoint);
    for (const invalid of [[], null, ["xyz"], [older[0], older[0]], [w.recentRecordHashes![0]], [...older, "0".repeat(64)]]) {
      const bad = { ...cursor, windows: [{ ...w, earlierRecordHashes: invalid }] };
      calls = 0;
      await assert.rejects(fetchEuropePmc({ ...src, cursor: { europePmc: bad } }, { now, read: pages() }), /invalid saved progress/);
      assert.equal(calls, 0);
    }
    // A v1 checkpoint made before the extension still resumes with the known suffix.
    cursor.version = 1;
    delete cursor.recordHistory;
    delete w.earlierRecordHashes;
    calls = 0;
    await assert.rejects(fetchEuropePmc(resume, { now, read: pages(67) }), /duplicate window record/);
    calls = 0;
    assert.equal((await fetchEuropePmc(resume, { now, read: pages() })).cursor.windows.length, 0);
  });
}

// A correct request echo or total cannot make a row from another day count.
for (const legacy of [false, true]) {
  test("Europe PMC checks the actual date of each page, legacy=" + legacy, async () => {
    const now = Date.parse("2026-12-13T12:00:00Z");
    const url = config.url + "&format=json&resultType=core&pageSize=15" + (legacy ? "&sort_date=y" : "");
    const src = { ...listing, config: { ...config, authorPaths: ["authorString"], externalIdPath: "id", url } };
    const entry = (n: number, day?: unknown) => ({
      ...index, id: String(70000 + n), doi: "10.1234/date." + n,
      ...(day === undefined ? {} : { firstPublicationDate: day }),
    });
    const seed = await fetchEuropePmc(src, { now, read: async page => {
      const mark = new URL(page).searchParams.get("cursorMark");
      const start = mark === "*" ? 0 : Number(mark);
      return { ...listingPage([entry(start, "2026-12-11")]), hitCount: 6, nextCursorMark: String(start + 1) };
    } });
    const cursor = seed.cursor, before = structuredClone(cursor);
    assert.equal(cursor.windows[0]!.read, 3);
    assert.equal(cursor.windows[0]!.recentRecordHashes?.length, 3);
    assert.equal(cursor.windows[0]!.earlierRecordHashes, undefined);
    for (const changed of [{ headers: {} }, { urlTemplate: "https://europepmc.org/article/MED/{id}" }]) {
      let calls = 0;
      await assert.rejects(fetchEuropePmc({ ...src, config: { ...src.config, ...changed }, cursor: { europePmc: cursor } },
        { now, read: async () => { calls++; return listingPage([]); } }), /invalid saved progress/);
      assert.equal(calls, 0);
      assert.deepEqual(cursor, before);
    }
    const run = async (bad: number, date?: unknown, echo = true) => {
      let requests = 0;
      const result = fetchEuropePmc({ ...src, cursor: { europePmc: cursor } }, {
        now: now + 11 * 86_400_000,
        onContinuationInterruption: () => assert.fail("unverified page"),
        read: async page => {
          const p = new URL(page).searchParams;
          const request = echo ? { queryString: p.get("query"), cursorMark: p.get("cursorMark"), resultType: "core", pageSize: 15 } : undefined;
          const call = ++requests;
          if (call === 1) return { ...listingPage([entry(20, bad === 1 ? date : "2026-12-24")]), request };
          if (call === 2) return { ...listingPage([entry(3, "2026-12-06"), entry(4, bad === 2 ? date : "2026-12-13")]),
            request, hitCount: 6, nextCursorMark: "5" };
          return { ...listingPage([entry(5, bad === 3 ? date : undefined)]), request, hitCount: 6 };
        },
      });
      if (bad) await assert.rejects(result, /response cursor mismatch/);
      else {
        const ok = await result;
        assert.equal(ok.cursor.windows[0]?.from, "2026-12-13");
        assert.equal(ok.candidates.length, 4);
      }
      assert.equal(requests, bad || 3);
      assert.deepEqual(cursor, before);
    };
    await run(1, "2026-12-13");
    for (const date of ["2026-12-05", "2026-12-14", "2026-12-24", "2026-12-32", "", null, 20261206]) {
      await run(2, date);
      await run(3, date, false);
    }
    await run(0);
  });
}

// A bad third response must not commit the valid second page or its jobs.
test("Europe PMC date mismatch preserves the position until a complete retry", async t => {
  const { sid, id, cursor, prior, today, prev, tail, entry } = await olderScan(t);
  const canonical = { ...config, url: config.url + "&format=json&resultType=core&pageSize=15" };
  cursor.europePmc.windows[0].hitCount = 5;
  await sql`UPDATE sources SET config=${sql.json(canonical)}, cursor=${sql.json(cursor)} WHERE id=${sid}`;
  const before = await snapshot(id);
  const articleJobs = async () => (await sql`SELECT count(*) AS n FROM pgboss.job WHERE data->>'articleId' IS NOT NULL`)[0]!.n;
  const initialJobs = Number(await articleJobs());
  for (const retry of [false, true]) {
    let calls = 0;
    const out = await collectSource(sid, { europePmcRead: async page => {
      const p = new URL(page).searchParams;
      const request = { queryString: p.get("query"), cursorMark: p.get("cursorMark"), resultType: "core", pageSize: 15 };
      if (++calls === 1) return { ...listingPage([]), request };
      if (calls === 2) {
        assert.equal(request.cursorMark, "p3");
        return { ...listingPage([{ ...tail, firstPublicationDate: prior }]), request, hitCount: 5, nextCursorMark: "next" };
      }
      const date = retry ? prior : today;
      return { ...listingPage([{ ...entry, firstPublicationDate: date, electronicPublicationDate: date }]), request, hitCount: 5 };
    } });
    assert.equal(calls, 3);
    const [s] = await sql`SELECT cursor, fail_count, last_ok_at FROM sources WHERE id=${sid}`;
    const added = await sql`SELECT id FROM articles WHERE source_id=${sid} AND id<>${id}`;
    assert.equal(Number(await articleJobs()), initialJobs + (retry ? 2 : 0));
    if (!retry) {
      assert.deepEqual([out.status, out.created, added.length, s!.fail_count], ["failed", 0, 0, 1]);
      assert.equal(out.error, "Europe PMC · 第 3 次请求（固定窗口）· 返回页与请求不符");
      assert.deepEqual([s!.cursor, s!.last_ok_at, await snapshot(id)], [cursor, prev.last_ok_at, before]);
    } else {
      assert.deepEqual([out.status, out.created, added.length, s!.fail_count], ["ok", 2, 2, 0]);
      assert.equal(s!.cursor.europePmc.windows[0]?.from, prior);
      for (const a of added) assert.equal(Number((await snapshot(a.id)).jobs), 1);
    }
  }
});

test("Europe PMC only resumes the first saved window", async () => {
  const url = config.url + "&format=json&resultType=core&pageSize=15";
  const src = { ...listing, config: { ...config, authorPaths: ["authorString"], externalIdPath: "id", url } };
  const window = (from: string, to: string) => ({
    from, to, query: europePmcQuery(url, from, to), cursor: "*", read: 0, hitCount: 0,
  });
  const first = { ...window("2026-12-10", "2026-12-13"), cursor: "first-tail", read: 15, hitCount: 16 };
  const second = window(first.to, "2026-12-14");
  const third = window(second.to, "2026-12-15");
  const now = Date.parse(third.to + "T12:00:00Z");
  const chain: EuropePmcCursor = {
    version: 1, queryKey: europePmcQuery(url, "DATE_FROM", "DATE_TO"),
    windows: [first, second, third], queuedThrough: third.to,
  };
  const original = structuredClone(chain);
  for (const i of [1, 2]) {
    const damaged = structuredClone(chain);
    Object.assign(damaged.windows[i]!, { read: 15, hitCount: 16, cursor: "untrusted" });
    const before = structuredClone(damaged);
    let requests = 0;
    await assert.rejects(fetchEuropePmc({ ...src, cursor: { europePmc: damaged } }, {
      now, read: async () => { requests++; return listingPage([]); },
    }), /Europe PMC invalid saved progress/);
    assert.equal(requests, 0);
    assert.deepEqual(damaged, before);
  }

  const marks: string[] = [];
  const read = async (page: string) => {
    const params = new URL(page).searchParams;
    const query = params.get("query"), mark = params.get("cursorMark")!;
    marks.push(mark);
    const entry = (n: number, date: string) => ({
      ...index, id: String(81000 + n), doi: "10.1234/position." + n, firstPublicationDate: date,
    });
    if (query === first.query) return { ...listingPage([entry(0, first.from)]), hitCount: 16 };
    if (query === second.query && mark === "*") {
      return { ...listingPage([entry(1, second.from)]), hitCount: 2, nextCursorMark: "second-tail" };
    }
    if (query === second.query) return { ...listingPage([entry(2, second.to)]), hitCount: 2 };
    return listingPage([]);
  };
  const round = await fetchEuropePmc({ ...src, cursor: { europePmc: chain } }, { now, read });
  assert.deepEqual(chain, original);
  assert.deepEqual(marks, ["*", "first-tail", "*"]);
  assert.equal(round.cursor.windows[0]!.query, second.query);
  assert.equal(round.cursor.windows[0]!.read, 1);
  assert.deepEqual(round.cursor.windows[1], third);
  const end = await fetchEuropePmc({ ...src, cursor: { europePmc: round.cursor } }, { now, read });
  assert.deepEqual(marks.slice(3), ["*", "second-tail", "*"]);
  assert.deepEqual(end.cursor.windows, []);
});

for (const legacy of [false, true]) {
  test("Europe PMC fences pending record history across upgrades, legacy=" + legacy, async () => {
    const now = Date.parse("2026-12-13T12:00:00Z");
    const url = config.url + "&format=json&resultType=core&pageSize=15" + (legacy ? "&sort_date=y" : "");
    const src = { ...listing, config: { ...config, url, authorPaths: ["authorString"], externalIdPath: "id" } };
    const calls: string[] = [];
    const read = async (link: string) => {
      const p = new URL(link).searchParams;
      const mark = p.get("cursorMark")!;
      calls.push(mark);
      const start = mark === "*" ? 0 : Number(mark);
      const end = Math.min(start + 15, 77);
      const result = Array.from({ length: end - start }, (_, k) => ({
        ...index, id: String(80000 + start + k), doi: "10.1234/scan." + (start + k),
      }));
      return { ...listingPage(result), hitCount: 77, nextCursorMark: end < 77 ? String(end) : null };
    };
    const initial = await fetchEuropePmc(src, { now, read });
    assert.deepEqual(calls.splice(0), ["*", "15", "30"]);
    assert.equal(initial.cursor.version, 2);
    assert.deepEqual(initial.cursor.recordHistory, { format: "epmc-records", read: 45, retained: 45 });
    const first = initial.cursor.windows[0]!;
    for (const retained of [0, 2, 45]) {
      const past = structuredClone(initial.cursor);
      past.version = 1;
      delete past.recordHistory;
      if (retained) past.windows[0]!.recentRecordHashes = first.recentRecordHashes!.slice(-retained);
      else delete past.windows[0]!.recentRecordHashes;
      const before = structuredClone(past);
      const run = (europePmc: unknown) => fetchEuropePmc({ ...src, cursor: { europePmc } }, { now, read });
      const { cursor } = await run(past);
      assert.deepEqual(calls.splice(0), ["*", "45", "60"]);
      assert.deepEqual(past, before);
      assert.equal(cursor.version, 2);
      assert.deepEqual(cursor.recordHistory, { format: "epmc-records", read: 75, retained: retained + 30 });
      const head = cursor.windows[0]!;
      for (const bad of [
        { ...cursor, version: 1 }, { ...cursor, version: 3 },
        { ...cursor, recordHistory: undefined },
        { ...cursor, recordHistory: { read: 75, retained: retained + 30 } },
        { ...cursor, recordHistory: { ...cursor.recordHistory, format: "other" } },
        { ...cursor, recordHistory: { ...cursor.recordHistory, schema: "other" } },
        { ...cursor, windows: [{ ...head, cursor: 123 }] },
        { ...cursor, recordHistory: { ...cursor.recordHistory, read: 76 } },
        { ...cursor, recordHistory: { ...cursor.recordHistory, retained: retained + 31 } }, { ...cursor, windows: [] },
        { ...cursor, windows: [{ ...head, recentRecordHashes: head.recentRecordHashes!.slice(1) }] },
      ]) {
        await assert.rejects(run(bad), /invalid saved progress/);
        assert.equal(calls.length, 0);
      }
      const done = await run(cursor);
      assert.deepEqual(calls.splice(0), ["*", "75"]);
      assert.equal(done.cursor.version, 1);
      assert(!Object.hasOwn(done.cursor, "recordHistory"));
      assert.deepEqual(done.cursor.windows, []);
      assert.equal(cursor.version, 2);
    }
  });

  test("Europe PMC checks pending windows before treating a key change as a new search, legacy=" + legacy, async () => {
    const now = Date.parse("2026-12-13T12:00:00Z");
    const url = config.url + "&format=json&resultType=core&pageSize=15" + (legacy ? "&sort_date=y" : "");
    const src = { ...listing, config: { ...config, url, authorPaths: ["authorString"], externalIdPath: "id" } };
    const { cursor } = await fetchEuropePmc(src, { now, read: async link => {
      const m = new URL(link).searchParams.get("cursorMark")!;
      const i = m === "*" ? 1 : Number(m);
      return { ...listingPage([{ ...index, id: String(80800 + i), doi: "10.1234/fence." + i }]),
        hitCount: 4, nextCursorMark: String(i + 1) };
    } });
    const w = cursor.windows[0]!;
    const before = structuredClone(cursor);
    assert.equal(cursor.version, 2);
    const run = (query: string, europePmc: EuropePmcCursor, calls: string[]) =>
      fetchEuropePmc({ ...src, config: { ...src.config, url: query }, cursor: { europePmc } }, {
        now, read: async link => { calls.push(link); return listingPage([]); },
      });
    const changed = url.replace("drug", "herb");
    for (const bad of [
      { ...cursor, queryKey: "x" + cursor.queryKey },
      { ...cursor, queryKey: w.query },
      { ...cursor, windows: [{ ...w, query: "x" + w.query }] },
      { ...cursor, queuedThrough: "2026-12-12" },
      { ...cursor, windows: [w, { ...w, from: w.to, read: 0, cursor: "*", hitCount: 0, recentRecordHashes: [] }] },
    ]) {
      const calls: string[] = [];
      await assert.rejects(run(changed, bad, calls), /invalid saved progress/);
      assert.equal(calls.length, 0);
      await assert.rejects(run(url, bad, calls), /invalid saved progress/);
      assert.equal(calls.length, 0);
    }
    const calls: string[] = [];
    const next = await run(changed, cursor, calls);
    assert.equal(calls.length, 1);
    const p = new URL(calls[0]!).searchParams;
    assert.equal(p.get("cursorMark"), "*");
    assert.equal(p.get("query"), europePmcQuery(changed, w.from, w.to));
    assert.equal(next.cursor.queryKey, europePmcQuery(changed, "DATE_FROM", "DATE_TO"));
    assert.equal(next.cursor.version, 1);
    assert.deepEqual(next.cursor.windows, []);
    assert.deepEqual(cursor, before);
  });
}

// Imported v1 scan: three old records have no retained identities. A
// contradictory page must not be counted even on successive retries.
for (const more of [false, true]) {
  test("Europe PMC keeps a partial v2 checkpoint over two contradictory replies then resumes " + (more ? "mid-scan" : "on the last row"), async t => {
    const { sid, id, paper, cursor, prior, entry, tail } = await olderScan(t);
    const total = more ? 7 : 6;
    const canonical = { ...config, url: config.url + "&format=json&resultType=core&pageSize=15" };
    cursor.europePmc.windows[0].hitCount = total;
    await sql`UPDATE sources SET config=${sql.json(canonical)},cursor=${sql.json(cursor)} WHERE id=${sid}`;
    const first = { ...entry, firstPublicationDate: prior, electronicPublicationDate: prior };
    const last = { ...tail, firstPublicationDate: prior, electronicPublicationDate: prior };
    const make = (n: number) => ({ ...last, id: String(Number(last.id) + n), doi: "10.1234/" + tag() });
    const target = make(1), end = make(2);
    const original = await snapshot(id);
    const readState = async () => (await sql`SELECT cursor,last_ok_at,fail_count,health,last_error,
      extract(epoch FROM next_fetch_at-last_fetch_at)::int AS wait_s FROM sources WHERE id=${sid}`)[0]!;
    const count = async () => (await sql`SELECT id,bibliography->>'doi' AS doi FROM articles WHERE source_id=${sid}`);
    const owned = async () => {
      const items = await sql`SELECT a.id, a.bibliography->>'doi' AS doi, j.id AS job
        FROM articles a LEFT JOIN pgboss.job j ON j.data->>'articleId'=a.id
        WHERE a.source_id=${sid} AND a.id<>${id} ORDER BY a.id,j.id`;
      return items.map(row => [row.id, row.doi, row.job] as const);
    };
    let retained: Awaited<ReturnType<typeof owned>> = [];
    let resumed: Awaited<ReturnType<typeof owned>> = [];
    let saved: Awaited<ReturnType<typeof readState>> | undefined;
    for (const turn of [0, 1, 2, 3, 4]) {
      const seen: string[] = [];
      const result = await collectSource(sid, { europePmcRead: async url => {
        const p = new URL(url).searchParams;
        const request = { queryString: p.get("query"), cursorMark: p.get("cursorMark"), pageSize: 15, resultType: "core" };
        const reply = (rows: Record<string, unknown>[], hitCount: number, nextCursorMark: string | null = null) =>
          ({ ...listingPage(rows), request, hitCount, nextCursorMark });
        seen.push(request.cursorMark!);
        assert(seen.length <= 3);
        if (seen.length === 1) return turn === 0 ? reply([], 0) : reply([turn === 4 ? target : first], 1);
        if (turn === 0) return seen.length === 2 ? reply([first], total, "fixed-4") : reply([last], total, "fixed-5");
        if (turn === 4) return reply([target], 1);
        if (seen.length === 2 || turn < 3 || more) assert.equal(request.queryString, cursor.europePmc.windows[0].query);
        if (turn < 3) {
          if (seen.length === 2) return reply([], total);
          return more ? reply([target], total, "fixed-6") : reply([{ ...paper, firstPublicationDate: prior }], total);
        }
        if (seen.length === 2) return reply([target], total, more ? "fixed-6" : null);
        return more ? reply([end], total) : reply([last], 1);
      } });
      const state = await readState();
      const [receipt] = await sql`SELECT status,new_count,detail,error FROM fetch_runs WHERE source_id=${sid} ORDER BY id DESC LIMIT 1`;
      assert.deepEqual([receipt!.status, receipt!.new_count], [result.status, result.created]);
      assert.doesNotMatch(JSON.stringify(receipt), /recentRecord|fixed-|cursorMark|FIRST_PDATE|[a-f0-9]{64}/);
      assert.deepEqual(await snapshot(id), original);
      const articles = await count();
      if (turn === 0) {
        assert.deepEqual([result.status, result.created, articles.length], ["ok", 2, 3]);
        assert.deepEqual(state.cursor.europePmc.recordHistory, { format: "epmc-records", read: 5, retained: 2 });
        retained = await owned();
        assert.equal(retained.length, 2);
        assert.deepEqual(retained.map(r => r[1]).sort(), [first.doi, last.doi].sort());
        assert(retained.every(r => r[2]));
        saved = state;
        continue;
      }
      if (turn < 3) {
        assert.deepEqual(seen, ["*", "fixed-5", "fixed-5"]);
        assert.deepEqual([result.status, result.created, result.revised, articles.length], ["failed", 0, 0, 3]);
        assert.deepEqual([state.cursor, state.last_ok_at, state.fail_count, state.health, state.wait_s],
          [saved!.cursor, saved!.last_ok_at, turn, "degraded", 360 * 60]);
        assert.equal(receipt!.detail.savedEmpty.replay, "requested");
        assert.deepEqual(await owned(), retained);
        assert.match(result.error!, /缺少完整的已读记录/);
        continue;
      }
      if (turn === 3) assert.deepEqual(seen, ["*", "fixed-5", more ? "fixed-6" : "*"]);
      assert.deepEqual([result.status, result.created, result.revised, articles.length],
        ["ok", turn === 3 ? total - 5 : 0, 0, total - 2]);
      assert.deepEqual([state.fail_count, state.health, state.last_error, state.wait_s], [0, "ok", null, 180 * 60]);
      assert(state.last_ok_at > saved!.last_ok_at);
      if (!more || turn === 4) assert.deepEqual(state.cursor.europePmc.windows, []);
      else assert.deepEqual(state.cursor.europePmc.windows.map((w: { read: number }) => w.read), [0]);
      const ids = await owned();
      assert.equal(ids.length, total - 3);
      assert.deepEqual(ids.filter(r => r[1] === first.doi || r[1] === last.doi), retained);
      assert(ids.every(r => r[2]));
      if (turn === 3) resumed = ids;
      else assert.deepEqual(ids, resumed);
      for (const item of more ? [target, end] : [target]) {
        const matched = articles.filter(row => row.doi === item.doi);
        assert.equal(matched.length, 1);
        const restored = await snapshot(matched[0]!.id);
        assert.deepEqual([restored.bibliography.publishedDate, Number(restored.jobs)], [prior, 1]);
      }
    }
  });
}
