import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { collectSource } from "@aihot/backend/sources/collect";
import { fetchEuropePmc } from "@aihot/backend/sources/europe-pmc";
import type { SourceRow } from "@aihot/backend/sources/types";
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
  for (const other of [{ ...index, title: "Another study" }, { ...index, id: "37106" }, { ...index, pmid: "37106" }]) {
    assert.deepEqual((await fetchPages(paper, other)).candidates, (await fetchPages(other)).candidates);
  }
  for (const other of [{ ...index, doi: "10.1234/other" }, { ...index, pmid: "37106" }]) {
    const overlap = await fetchPages(paper, { ...index, doi: null, pmid: null }, other);
    const middle = overlap.candidates.find(c => !c.bibliography?.doi)!;
    assert.equal(middle.bodyText, null);
    assert.equal(middle.bibliography?.isPreprint, false);
    assert.equal(middle.publishedAt, null);
  }
  const mixed = await fetchPages(paper, { ...index, id: "37106" }, index);
  assert.deepEqual(mixed.candidates, (await fetchPages(index)).candidates);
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
