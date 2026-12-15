import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { collectSource } from "@aihot/backend/sources/collect";
import { classifyRequestWorkload } from "@aihot/backend/providers/budget";
import { enrichResearchMaterial } from "@aihot/backend/research/enrich";
import { refreshProcessingPriorities } from "@aihot/backend/jobs/content";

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

async function fixture(firstImport = false) {
  const sid = await source();
  if (firstImport) await sql`UPDATE sources SET cursor=NULL WHERE id=${sid}`;
  // Use today's UTC date, even shortly before midnight or on the first of a month.
  const today = new Date();
  const day = today.toISOString().slice(0, 10);
  const first = day.slice(0, 8) + "01";
  const month = today.toLocaleString("en-US", { timeZone: "UTC", month: "short" });
  const paper = {
    id: String(10000000000 + Math.floor(Math.random() * 90000000000)), source: "MED",
    doi: "10.1234/" + tag(), title: "Research methods " + sid, firstPublicationDate: first,
    journalInfo: { dateOfPublication: day.slice(0, 4) + " " + month, printPublicationDate: first },
  };
  assert.equal((await read(sid, paper)).created, 1);
  const id = (await sql`SELECT id FROM articles WHERE source_id=${sid}`)[0]!.id as string;
  const inspect = async () => (await sql`SELECT a.revision,a.backfill,a.backfill_reason,a.published_at,
    a.discovered_at,a.timeline_at,a.bibliography->>'publishedDate' AS day,
    (SELECT min(id::text) FROM pgboss.job WHERE data->>'articleId'=a.id) AS job_id,
    (SELECT count(*)::int FROM pgboss.job WHERE data->>'articleId'=a.id) AS jobs,
    (SELECT max(priority)::int FROM pgboss.job WHERE data->>'articleId'=a.id) AS priority
    FROM articles a WHERE a.id=${id}`)[0]!;
  const workload = () => classifyRequestWorkload({ purpose: "prefilter_article", subject: "article:" + id + "@1" });
  const confirm = async (value = day, electronic: string | null = value) => {
    const result = await read(sid, { ...paper, firstPublicationDate: value, electronicPublicationDate: electronic });
    assert.equal(result.status, "ok");
    assert.equal(result.created, 0);
    assert.equal(result.revised, 0);
    await refreshProcessingPriorities();
  };
  return { sid, paper, id, day, inspect, workload, confirm };
}

test("a confirmed recent day restores priority on the same queued job without rediscovery", async () => {
  const { sid, paper, day, inspect, workload, confirm } = await fixture();
  const original = await inspect();
  assert.equal(original.published_at, null);
  assert.equal(original.backfill_reason, "pmc-issue-month");
  assert.equal(original.priority, -2);
  assert.equal(original.jobs, 1);
  assert.equal(await workload(), "background");
  await confirm();
  const current = await inspect();
  assert.equal(current.day, day);
  assert.deepEqual([current.priority, await workload()], [2, "recent"]);
  assert.deepEqual(current, { ...original, published_at: new Date(day), day, priority: 2 });
  await confirm();
  assert.equal((await read(sid, paper)).status, "ok");
  assert.deepEqual(await inspect(), current);
});

test("an old date, an initial import or a missing electronic date cannot promote a queued issue", async () => {
  const old = await fixture();
  await old.confirm("2000-01-02");
  const imported = await fixture(true);
  assert.equal((await imported.inspect()).backfill_reason, "first-import");
  await imported.confirm();
  const weak = await fixture();
  await weak.confirm(weak.day, null);
  for (const row of [old, imported, weak]) {
    const current = await row.inspect();
    assert.equal(current.published_at, null);
    assert.equal(current.priority, -2);
    assert.equal(await row.workload(), "background");
  }
  await weak.confirm();
  assert.equal(await weak.workload(), "recent");
});

test("editorial overrides and historical discoveries prevent automatic promotion", async () => {
  const edited = await fixture();
  await sql`INSERT INTO editorial_overrides (article_id, fields, reason, version, updated_by)
    VALUES (${edited.id},'{"title":"Reviewed"}','test',1,'fixture')`;
  const archived = await fixture();
  await sql`UPDATE articles SET discovered_at = now() - interval '7 days' WHERE id=${archived.id}`;
  for (const row of [edited, archived]) {
    await row.confirm();
    assert.equal((await row.inspect()).published_at, null);
    assert.equal(await row.workload(), "background");
  }
});

test("replaying a conflicting recent day cannot promote a previously dated old issue", async () => {
  const row = await fixture();
  const past = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
  await row.confirm(past);
  const old = await row.inspect();
  assert.equal(old.day, past);
  let inspected = false;
  await enrichResearchMaterial(row.id, async (url) => {
    inspected = true;
    const conflict = { ...row.paper, firstPublicationDate: row.day, electronicPublicationDate: row.day,
      journalInfo: { journal: { title: "Updated journal" } } };
    const text = () => JSON.stringify({ resultList: { result: [conflict] } });
    return { status: 200, url, headers: new Headers(), body: Buffer.from(text()), text };
  });
  assert.ok(inspected);
  const [saved] = await sql`SELECT bibliography->>'journal' AS journal FROM articles WHERE id=${row.id}`;
  assert.equal(saved!.journal, "Updated journal");
  assert.deepEqual(await row.inspect(), old);
  await row.confirm();
  await row.confirm();
  assert.deepEqual(await row.inspect(), old);
  assert.equal(await row.workload(), "background");
});
