import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { sql, closeDb } from "@aihot/backend/db";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { publishArticle } from "@aihot/backend/publication/publish";
import { loadPool } from "@aihot/backend/publication/pool";
import { publicationTime } from "@aihot/contracts/publication-time";

const T = tag(), S = `pub-clock-${T}`, now = new Date("2026-10-01T12:00:00Z");
before(async () => { await sql`INSERT INTO sources(id,name,kind,tier,participation_mode) VALUES(${S},${S},'rss','T1','editorial')`; });
after(closeDb);
const base = {channel:"all" as const, category:null, tag:null, q:T, now};
async function record(index:number, date:string|null, publishedAt:Date|null, arrived:Date) {
  const {articleId} = await upsertMaterial({sourceId:S,url:`https://example.org/${T}/${index}`,title:`Pharmacy ${T} ${index}`,bodyText:"A bibliographic research record with sufficient source material for indexing.",publishedAt,discoveredAt:arrived,via:"fetch",bibliography:{doi:null,pmid:null,authors:[],journal:null,publishedDate:date,publicationTypes:[],isPreprint:false}});
  await sql`INSERT INTO analyses(article_id,input_revision,origin,relevance,title_zh,summary_zh,score,selected,category) VALUES(${articleId},1,'rule','pass',${`药学 ${T} ${index}`},'文献索引',70,false,'paper')`;
  await publishArticle(articleId);
  return articleId;
}
test("bibliographic day wins over arrival and timestamp; timezone boundaries, invalid and future dates remain truthful", () => {
  assert.deepEqual(publicationTime({publishedAt:"2026-09-30T23:35:00Z",sourcePrecision:"time"},now),{date:"2026-10-01",time:"07:35",precision:"time"});
  assert.equal(publicationTime({publishedAt:"2026-09-30T23:35:00Z"},now).time,null,"legacy normalized timestamps alone do not prove source clock precision");
  assert.deepEqual(publicationTime({publishedAt:"2026-09-30T23:35:00Z",research:{bibliography:{publishedDate:"2020-01-02"}}},now),{date:"2020-01-02",time:null,precision:"day"});
  assert.equal(publicationTime({publishedAt:"2026-09-30T00:00:00Z"},now).time,null);
  assert.equal(publicationTime({publishedAt:"2026-09-30T16:00:00Z"},now).time,null);
  for(const date of ["2026-02-30","2026-12-01",null]) assert.deepEqual(publicationTime({publishedAt:null,research:{bibliography:{publishedDate:date}}},now),{date:null,time:null,precision:"unknown"});
  assert.equal(publicationTime({publishedAt:"2027-01-01T12:34:00Z"},now).date,null);
});
test("reader publication ordering, ranges and relevance ties keep late-collected old papers old; legacy timeline stays intact", async () => {
  const old = await record(1,"2010-03-04",null,new Date("2026-10-01T10:00:00Z"));
  const recent = await record(2,"2026-09-30",null,new Date("2026-09-30T10:00:00Z"));
  const exact = await record(3,null,new Date("2026-10-01T01:35:00Z"),new Date("2026-10-01T01:36:00Z"));
  const unknown = await record(4,null,null,new Date("2026-10-01T11:00:00Z"));
  const reader = await loadPool({...base,timeBasis:"publication"});
  assert.deepEqual(reader.items.map(i=>i.id),[exact,recent,old,unknown]);
  assert.equal(reader.items.find(i=>i.id===old)!.publicationTime!.date,"2010-03-04");
  assert.deepEqual((await loadPool({...base,timeBasis:"publication",sort:"oldest"})).items.map(i=>i.id),[old,recent,exact,unknown]);
  assert.deepEqual((await loadPool({...base,timeBasis:"publication",from:"2026-10-01",to:"2026-10-01"})).items.map(i=>i.id),[exact]);
  assert.deepEqual((await loadPool({...base,timeBasis:"publication",tab:"relevance"})).items.map(i=>i.id),[exact,recent,old,unknown]);
  assert.equal((await loadPool(base)).items[0]!.id,unknown);
  assert.notEqual(reader.items.find(i=>i.id===old)!.timelineAt,reader.items.find(i=>i.id===old)!.publicationTime!.date);
  // A malformed legacy metadata date must not make PostgreSQL cast abort the whole page.
  await sql`UPDATE publications SET research=jsonb_set(research,'{bibliography,publishedDate}','"2026-99-99"'::jsonb) WHERE article_id=${old}`;
  assert.equal((await loadPool({...base,timeBasis:"publication"})).total,4);
});
test("publication ordering happens before paging, not within an arrival-ordered page", async () => {
  const ids:string[]=[];
  for(let i=0;i<42;i++) ids.push(await record(100+i,`2025-${String(1+Math.floor(i/28)).padStart(2,"0")}-${String(1+i%28).padStart(2,"0")}`,null,new Date(now.getTime()-i*60000)));
  const query={...base,q:`${T}`,timeBasis:"publication" as const,from:"2025-01-01",to:"2025-12-31"};
  const first=await loadPool(query),second=await loadPool({...query,page:2});
  assert.equal(first.total,42); assert.equal(first.pageCount,2);
  assert.deepEqual([...first.items,...second.items].map(i=>i.id),ids.reverse());
  assert.equal(new Set([...first.items,...second.items].map(i=>i.id)).size,42);
});

test("publication date filters keep rows, totals and pages together immediately after an edit", async () => {
  // No q or fixed now: exercise the same pool path as a reader reopening a bookmarked range.
  const oldDay = "2018-12-01", newDay = "2018-11-29";
  const ids: string[] = [];
  for (let i = 0; i < 41; i++) {
    ids.push(await record(300 + i, oldDay, new Date(oldDay), new Date(oldDay)));
  }
  await sql`UPDATE publications SET tags=ARRAY[${S}]::text[] WHERE article_id IN ${sql(ids)}`;
  const range = {channel:"all" as const, category:null, tag:S, timeBasis:"publication" as const};
  const old = { ...range, from:oldDay, to:oldDay };
  const revised = { ...range, from:newDay, to:newDay };
  const corrected = ids[0]!;
  const move = async (day: string) => {
    await sql`UPDATE publications SET research=jsonb_set(research,'{bibliography,publishedDate}',to_jsonb(${day}::text))
      WHERE article_id=${corrected}`;
  };
  const counts = async (oldTotal: number, newTotal: number) => {
    for (const sort of ["newest", "oldest"] as const) {
      const a = await loadPool({ ...old, sort });
      const b = await loadPool({ ...old, sort, page:2 });
      const c = await loadPool({ ...revised, sort });
      assert.equal(a.total,oldTotal);
      assert.equal(a.pageCount,oldTotal > 40 ? 2 : 1);
      assert.equal(b.total,oldTotal);
      assert.equal(b.pageCount,a.pageCount);
      assert.equal(b.items.length,oldTotal-40);
      assert.equal(new Set([...a.items,...b.items].map(item => item.id)).size,oldTotal);
      assert.equal(c.total,newTotal);
      assert.deepEqual(c.items.map(item => item.id),newTotal ? [corrected] : []);
      if (newTotal) assert.equal(c.items[0]!.publicationTime!.date,newDay);
    }
    assert.equal((await loadPool({ ...range, from:oldDay })).total,oldTotal);
    assert.equal((await loadPool({ ...range, to:newDay })).total,newTotal);
  };
  await counts(41,0);
  await move(newDay);
  await counts(40,1);
  await sql`UPDATE publications SET eligible=false WHERE article_id=${corrected}`;
  await counts(40,0);
  await sql`UPDATE publications SET eligible=true WHERE article_id=${corrected}`;
  await move(oldDay);
  await counts(41,0);
});

test("publication browsing keeps totals, today and an empty page current after visibility changes", async () => {
  const token = "pool-browse-" + T;
  const query = { channel: "all" as const, category: null, tag: token, timeBasis: "publication" as const };
  const dated = await record(510, "2026-10-01", null, now);
  const undated = await record(511, null, null, now);
  await sql`UPDATE publications SET tags=ARRAY[${token}]::text[] WHERE article_id IN (${dated}, ${undated})`;
  const first = await loadPool(query);
  assert.equal(first.total, 2);
  const empty = await loadPool({ ...query, now, page: 2 });
  assert.deepEqual([empty.total, empty.todayCount, empty.items.length, empty.pageCount], [2, 1, 0, 1]);
  assert.equal(empty.freshness, first.freshness);
  await sql`UPDATE publications SET visibility='withdrawn' WHERE article_id=${dated}`;
  const next = await loadPool(query);
  assert.deepEqual(next.items.map(item => item.id), [undated]);
  assert.equal(next.total, 1);
  const hidden = await loadPool({ ...query, now });
  assert.deepEqual([hidden.total, hidden.todayCount], [1, 0]);
  await sql`UPDATE publications SET eligible=false WHERE article_id=${undated}`;
  const none = await loadPool(query);
  assert.deepEqual([none.total, none.todayCount, none.pageCount, none.items.length], [0, 0, 1, 0]);
});

test("bounded date scans cap after sorting, keeping both ends reachable in their own direction", async () => {
  const prefix = `pool-cap-${T}-`;
  const range = {channel:"all" as const, category:null, tag:prefix, timeBasis:"publication" as const,
    from:"2017-01-01", to:"2017-01-31"};
  try {
    // Tied dates force the stable article-id tie-breaker across the 50-page boundary.
    await sql`INSERT INTO articles(id,source_id,identity_key,url,title,discovered_at,timeline_at,published_at)
      SELECT id,${S},id,'https://example.org/' || id,id,ts,ts,ts
      FROM (SELECT ${prefix}::text || lpad(i::text,4,'0') AS id, '2017-01-07 10:00+08'::timestamptz AS ts
        FROM generate_series(1,2001) AS i) x`;
    await sql`INSERT INTO publications(article_id,source_id,url,title,channel,eligible,tags,discovered_at,timeline_at,sort_at,published_at)
      SELECT id,source_id,url,title,'news',true,ARRAY[${prefix}]::text[],discovered_at,timeline_at,timeline_at,published_at
      FROM articles WHERE source_id=${S} AND starts_with(id,${prefix})`;
    for (const sort of ["newest","oldest"] as const) {
      const first = await loadPool({...range, sort});
      const last = await loadPool({...range, sort, page:51});
      assert.equal(first.total,2000);
      assert.equal(last.total,2000);
      assert.equal(last.pageCount,50);
      assert.equal(last.page,50);
      assert.equal(last.items.length,40);
      assert.equal(first.items[0]!.id, prefix + (sort === "newest" ? "2001" : "0001"));
      assert.equal(last.items.at(-1)!.id, prefix + (sort === "newest" ? "0002" : "2000"));
      const unbounded = await loadPool({ channel: "all", tag: prefix, category: null, timeBasis: "publication",
        sort, page: 50, now: new Date("2017-01-07T18:00:00+08:00") });
      assert.equal(unbounded.total, 2000);
      assert.equal(unbounded.todayCount, 2001);
      assert.deepEqual(unbounded.items.map(item => item.id), last.items.map(item => item.id));
    }
  } finally {
    await sql`DELETE FROM articles WHERE source_id=${S} AND starts_with(id,${prefix})`;
  }
});
