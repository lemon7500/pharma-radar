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
import { jsonListCandidates } from "@aihot/backend/sources/json-list";
import { europePmcBibliography } from "@aihot/backend/research/profile";
import { enrichResearchMaterial } from "@aihot/backend/research/enrich";
import { isHistorical } from "@aihot/backend/content/materials";

after(async () => { await stopBoss(); await closeDb(); });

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

const listing: SourceRow = {
  id: "pmc-pages", name: "PMC", kind: "json_list", tier: "T1_5", participation_mode: "editorial",
  first_party: false, interval_minutes: 180, enabled: true, cursor: null, fail_count: 0, config,
};

const first = "2025-01-01";
const issue = { dateOfPublication: "2025 Jan", printPublicationDate: first, yearOfPublication: "2025", monthOfPublication: 1 };
const monthly = { id: "37105", source: "MED", title: "Research study", journalInfo: issue,
  firstPublicationDate: first, firstIndexDate: "2024-12-23", fullTextReceivedDate: "2024-12-27" };
const map = (item: Record<string, unknown>, override = {}) =>
  jsonListCandidates({ ...listing, config: { ...config, ...override } }, { resultList: { result: [item] } })[0]!;

test("matching MED issue month and normalized print day alone cannot establish a publication day", () => {
  for (const item of [monthly, { ...monthly, electronicPublicationDate: " ", journalInfo: { ...issue, dateOfPublication: " 2025 JAN " } }]) {
    const candidate = map(item);
    assert.equal(europePmcBibliography(item).publishedDate, null);
    assert.equal(candidate.publishedAt, null);
    assert.equal((candidate.raw as any).publicationTime, null);
    assert.equal(candidate.bibliography?.pmid, monthly.id);
    assert.equal(candidate.backfill, "pmc-issue-month");
  }
});

test("do not suppress an independent day, another record family, or a mismatched issue", () => {
  for (const item of [
    { ...monthly, electronicPublicationDate: first },
    { ...monthly, journalInfo: { ...issue, dateOfPublication: "2025 Jan 1" } },
    { ...monthly, journalInfo: { ...issue, dateOfPublication: "2025 Feb" } },
    { ...monthly, journalInfo: { ...issue, monthOfPublication: 2 } },
    { ...monthly, journalInfo: { ...issue, yearOfPublication: "2026" } },
    { ...monthly, journalInfo: { ...issue, printPublicationDate: "2025-02-01" } },
    { ...monthly, journalInfo: undefined }, { ...monthly, source: "PPR" }, { ...monthly, source: "PMC" },
    { ...monthly, firstPublicationDate: "2025-01-07" },
  ]) {
    const c = map(item);
    assert.equal(c.bibliography?.publishedDate, item.firstPublicationDate);
    assert.equal(c.publishedAt?.toISOString().slice(0, 10), item.firstPublicationDate);
    assert.equal(c.backfill, undefined);
  }
  assert.equal(map(monthly, { url: "https://example.org" }).publishedAt?.toISOString().slice(0, 10), first);
  const alternate = map({ ...monthly, separateDay: "2024-12-25" }, { publishedAtPath: "separateDay" });
  assert.equal(alternate.publishedAt?.toISOString().slice(0, 10), "2024-12-25");
  assert.equal(alternate.backfill, undefined);
});

test("a supported day on a second page wins over the ambiguous month in either order", async () => {
  const exact = { ...monthly, firstPublicationDate: "2024-12-28", electronicPublicationDate: "2024-12-28" };
  const sparse = { id: monthly.id, title: monthly.title, source: "MED" };
  for (const rows of [[monthly, exact], [exact, monthly], [sparse, monthly], [monthly, sparse]]) {
    let i = 0;
    const result = await fetchEuropePmc(listing, { read: async () => ({
      hitCount: 2, resultList: { result: [rows[i++]] }, nextCursorMark: i < 2 ? "next" : null,
    }) });
    const [candidate] = result.candidates;
    assert.equal(result.candidates.length, 1);
    assert.equal(result.detail.read, 2);
    assert.deepEqual(result.cursor.windows, []);
    const expected = map(rows.includes(exact) ? exact : monthly);
    assert.deepEqual(candidate!.publishedAt, expected.publishedAt);
    assert.deepEqual(candidate!.raw, expected.raw);
    assert.equal(candidate!.backfill, expected.backfill);
    assert.equal(candidate!.bibliography?.publishedDate, expected.bibliography?.publishedDate);
  }
});

test("uncertain dates stay indexable without gaining recency, and better metadata survives a weak replay", async () => {
  const sid = await source();
  const item = { ...monthly, title: "Drug discovery study " + sid, id: String(10000000000 + Math.floor(Math.random() * 90000000000)),
    doi: "10.1234/" + tag(), authorString: "Fixture Author", abstractText: "The synthetic study examined computational methods to evaluate a proposed drug discovery hypothesis and compared outcomes against a prior ranking." };
  assert.equal((await read(sid, item)).created, 1);
  const [row] = await sql`SELECT id,published_at,backfill,backfill_reason,discovered_at,bibliography FROM articles WHERE source_id=${sid}`;
  assert.equal(row!.published_at, null);
  assert.equal(row!.bibliography.publishedDate, null);
  assert.equal(row!.backfill_reason, "pmc-issue-month");
  assert.ok(isHistorical({ published_at: row!.published_at, discovered_at: row!.discovered_at, backfill: row!.backfill }));
  const id = row!.id as string;
  await sql`INSERT INTO analyses(article_id,input_revision,origin,relevance,title_zh,summary_zh,score,selected,category)
    VALUES (${id},1,'rule','pass',${sid},'研究摘要',70,false,'paper')`;
  await sql`UPDATE articles SET processing_state='analyzed',research_enriched_at=now() WHERE id=${id}`;
  await publishArticle(id);
  const query = { channel: "all" as const, category: null, tag: null, q: sid, timeBasis: "publication" as const };
  const pool = await loadPool(query);
  assert.deepEqual(pool.items.map(i => [i.id, i.publicationTime?.precision]), [[id, "unknown"]]);
  assert.equal((await loadPool({ ...query, from:first, to:first })).total, 0);
  assert.ok((await exportMarkdown(id))?.body.includes("发表日期：待确认"));
  const corrected = "2024-12-27";
  const exact = { ...item, firstPublicationDate: corrected, electronicPublicationDate: corrected };
  assert.equal((await read(sid, exact)).status, "ok");
  const stable = async () => (await sql`SELECT a.revision,p.revision AS public_revision,p.analysis_id,p.first_public_at,
    p.research->'bibliography'->>'publishedDate' AS day, (SELECT count(*) FROM pgboss.job WHERE data->>'articleId'=a.id) AS jobs
    FROM articles a JOIN publications p ON p.article_id=a.id WHERE a.id=${id}`)[0]!;
  const before = await stable();
  assert.equal(before.day, corrected);
  assert.equal((await read(sid, item)).status, "ok");
  assert.deepEqual(await stable(), before);
  const detail = await loadItemDetail(id);
  assert.equal(detail.kind, "found");
  if (detail.kind === "found") assert.equal(detail.detail.research?.bibliography.publishedDate, corrected);
  assert.ok((await exportMarkdown(id))?.body.includes("发表日期：" + corrected));
  assert.equal((await loadPool({ ...query, from:corrected, to:corrected })).total, 1);
});

test("PMC enrichment preserves the date saved during lookup and rejects a changed revision", async () => {
  const sid = await source();
  const paper = { ...monthly, title: "Drug discovery methods " + sid, doi: "10.1234/" + tag(),
    id: String(10000000000 + Math.floor(Math.random() * 90000000000)) };
  assert.equal((await read(sid, paper)).created, 1);
  const id = (await sql`SELECT id FROM articles WHERE source_id=${sid}`)[0]!.id as string;
  const inspect = async () => (await sql`SELECT bibliography->>'publishedDate' AS day, bibliography->>'journal' AS journal
    FROM articles WHERE id=${id}`)[0]!;
  const fetch = (journal: string, change: "none" | "date" | "revision") => enrichResearchMaterial(id, { fetchPmc: async (url) => {
    assert.equal(new URL(url).hostname, "www.ebi.ac.uk");
    if (change === "date") await sql`UPDATE articles SET bibliography = bibliography || '{"publishedDate":"2024-12-23"}'::jsonb WHERE id=${id}`;
    if (change === "revision") await sql`UPDATE articles SET revision=revision+1 WHERE id=${id}`;
    const record = { ...paper, journalInfo: { ...issue, journal: { title: journal } } };
    const text = () => JSON.stringify({ resultList: { result: [record] } });
    return { status: 200, url, headers: new Headers(), body: Buffer.from(text()), text };
  } });
  await fetch("One", "none");
  assert.deepEqual(await inspect(), { day: null, journal: "One" });
  await fetch("Two", "date");
  assert.deepEqual(await inspect(), { day: "2024-12-23", journal: "Two" });
  await fetch("Stale", "revision");
  assert.deepEqual(await inspect(), { day: "2024-12-23", journal: "Two" });
});

test("nonmatching, malformed or partial electronic dates do not validate a first-of-month placeholder", () => {
  for (const electronicPublicationDate of ["2025-01-09", "N/A", "2025-01", "2025-02-29", true]) {
    const item = { ...monthly, electronicPublicationDate };
    assert.equal(europePmcBibliography(item).publishedDate, null);
    assert.equal(map(item).publishedAt, null);
    assert.equal(map(item).confirmedPmcDay, undefined);
  }
});

test("provider properties cannot mint local conflict, hold or correction markers", () => {
  const candidate = map({ ...monthly, electronicPublicationDate: first, pmcDayConflict: true, pmcIssueMonth: true,
    pmcIndexCorrection: { revision: 1 } });
  for (const key of ["pmcDayConflict", "pmcIssueMonth", "pmcIndexCorrection"]) {
    assert.equal(Object.hasOwn(candidate.raw as object, key), false);
  }
});

for (const changed of [false, true]) for (const weakFirst of [false, true]) {
  test("a sparse MED row cannot reintroduce a monthly print placeholder / " + changed + "/" + weakFirst, async () => {
    const weak = { ...monthly, journalInfo: undefined, title: changed ? "Revised study title" : monthly.title };
    const rows = weakFirst ? [weak, monthly] : [monthly, weak];
    let i = 0;
    const result = await fetchEuropePmc(listing, { read: async () => ({
      hitCount: 2, resultList: { result: [rows[i++]] }, nextCursorMark: i < 2 ? "next" : null,
    }) });
    assert.equal(result.candidates.length, 1);
    const row = result.candidates[0]!;
    assert.equal(row.publishedAt, null);
    assert.equal(row.bibliography?.publishedDate, null);
    assert.equal(row.backfill, "pmc-issue-month");
    assert.equal((row.raw as any).publicationTime, null);
    assert.equal((row.raw as any).pmcIssueMonth, true);
    assert.equal(row.confirmedPmcDay, undefined);
    assert.deepEqual(result.cursor.windows, []);
  });
}

test("a confirmed electronic first day still resolves the month on overlapping pages", async () => {
  const sparse = { ...monthly, journalInfo: undefined };
  const strong = { ...sparse, electronicPublicationDate: first };
  for (const rows of [[monthly, sparse, strong], [strong, monthly, sparse], [sparse, strong, monthly]]) {
    let i = 0;
    const result = await fetchEuropePmc(listing, { read: async () => ({
      hitCount: 3, resultList: { result: [rows[i++]] }, nextCursorMark: i < 3 ? "next" + i : null,
    }) });
    assert.equal(result.candidates.length, 1);
    assert.deepEqual(result.cursor.windows, []);
    assert.equal(result.candidates[0]!.bibliography?.publishedDate, first);
    assert.equal(result.candidates[0]!.confirmedPmcDay, true);
    assert.equal(result.candidates[0]!.backfill, undefined);
  }
});

test("a literal print day survives the same MED issue even when a sparse row overlaps", async () => {
  const weak = { ...monthly, journalInfo: undefined };
  const actual = { ...monthly, journalInfo: { ...issue, dateOfPublication: "2025 Jan 1" } };
  for (const rows of [[monthly, weak, actual], [actual, weak, monthly]]) {
    let i = 0;
    const result = await fetchEuropePmc(listing, { read: async () => ({
      hitCount: 3, resultList: { result: [rows[i++]] }, nextCursorMark: i < 3 ? "next" + i : null,
    }) });
    const row = result.candidates[0]!;
    assert.equal(row.bibliography?.publishedDate, first);
    assert.equal(row.publishedAt?.toISOString().slice(0, 10), first);
    assert.equal(row.confirmedPmcDay, undefined);
    assert.equal(row.backfill, undefined);
  }
});
