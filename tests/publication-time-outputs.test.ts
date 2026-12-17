import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import * as cheerio from "cheerio";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { sql, closeDb } from "@aihot/backend/db";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { sourcePublicationTime } from "@aihot/backend/editorial/publication-time";
import { validateResearchExtraction } from "@aihot/backend/research/profile";
import { publicPublicationTime } from "@aihot/backend/publication/time";
import { itemFeed } from "@aihot/backend/publication/feeds";
import { CATEGORY_LABELS, PUBLIC_API_CATEGORY_KEYS } from "@aihot/contracts/taxonomy";
import { publishArticle } from "@aihot/backend/publication/publish";
import { selectedSnapshot, selectedChanges, v1Items } from "@aihot/backend/publication/v1";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { loadPool } from "@aihot/backend/publication/pool";
import { MCP_TOOL_NAMES } from "@aihot/contracts/mcp";
import { beijingDate, beijingTime } from "@aihot/contracts/time";
import { randomUUID } from "node:crypto";
import { buildApp } from "../apps/api/src/app.ts";

const T = tag(), S = `public-time-${T}`, now = new Date();
const app = await buildApp();
let apiAddress:string;
const instant = new Date(now.getTime() - 3600000);
const day = beijingDate(instant);
const exact = sourcePublicationTime(instant.toISOString(), instant)!;
before(async () => {
  // Other files leave pending releases. Clamp to this suite's fixed clock, not SQL now():
  // a later database clock would still block the entire ledger at effectiveWatermark(now).
  await sql`UPDATE selected_ledger SET visible_at=${now} WHERE visible_at>${now}`;
  const [pending]=await sql`SELECT count(*)::int AS n FROM selected_ledger WHERE visible_at>${now}`;
  assert.equal(pending!.n,0,"prior test releases cannot block this suite's fixed snapshot clock");
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,next_fetch_at) VALUES(${S},${S},'rss','T1','editorial','2100-01-01')`;
  apiAddress=await app.listen({host:"127.0.0.1",port:0});
});
after(async () => { await app.close(); await stopBoss(); await closeDb(); });

async function record(key: string, publishedAt: Date | null, publishedDate: string | null, original?: unknown, selected = false, explicitId?:string, clock = now) {
  const bibliography={ doi:null,pmid:null,authors:[],journal:null,publishedDate,publicationTypes:[],isPreprint:false };
  const object="We studied candidate molecules for pharmacological discovery.";
  const methods="We tested the candidates in cultured cells in vitro.";
  const results="Treatment reduced cell viability compared with the control.";
  const body=`${object} ${methods} ${results} ` + "The source abstract provides pharmacological screening data and study methods sufficient for a reading note. ".repeat(2);
  const u = await upsertMaterial({ sourceId:S, url:`https://example.org/${T}/${key}`, title:`药学资料 ${key} ${T}`,
    publishedAt, discoveredAt:clock, via:"fetch", bodyText:body,
    raw:{ publicationTime:original, privateSourceToken:"PRIVATE-SOURCE-TOKEN" },
    bibliography,...(explicitId ? {id:explicitId} : {}) });
  if(selected) {
    const out=validateResearchExtraction({claims:{object:{text:"candidate molecules",quote:object},methods:{text:"cultured cells in vitro",quote:methods},results:{text:"reduced cell viability",quote:results}}},{title:`药学资料 ${key} ${T}`,bodyText:body,bibliography});
    assert.equal(out.profile.status,"ready");
    await sql`UPDATE articles SET research_profile=${sql.json(out.profile as never)},research_support=${sql.json(out.support)},research_revision=revision WHERE id=${u.articleId}`;
  }
  await sql`INSERT INTO analyses(article_id,input_revision,origin,relevance,title_zh,summary_zh,score,selected,category)
    VALUES(${u.articleId},1,'rule','pass',${`药学资料 ${key} ${T}`},'材料范围说明',60,${selected},${selected ? "tip" : null})`;
  await publishArticle(u.articleId,{ now:clock,releasedAt:new Date(clock.getTime()-60000) });
  return u.articleId;
}
const get = async (url:string) => { const r=await app.inject({method:"GET",url}); assert.equal(r.statusCode,200,r.body); return r.body; };
const publicOnly = (value:unknown) => assert.doesNotMatch(JSON.stringify(value),/privateSourceToken|PRIVATE-SOURCE-TOKEN|source_publication_time|"raw"|"value"|"at"/);

test("source-aware public time preserves proved clocks, rejects false precision and never splices a corrected day", () => {
  assert.deepEqual(publicPublicationTime({published_at:instant,publication_date:day,source_publication_time:exact},now),{date:day,time:beijingTime(instant),precision:"time"});
  assert.deepEqual(publicPublicationTime({published_at:instant,publication_date:"2010-03-04",source_publication_time:exact},now),{date:"2010-03-04",time:null,precision:"day"});
  for(const source of [undefined,{...exact,value:"2026-02-30T09:35:00Z"},{...exact,at:new Date(instant.getTime()-1000).toISOString()},{...exact,value:day,precision:"time"}]) {
    assert.equal(publicPublicationTime({published_at:instant,publication_date:day,source_publication_time:source},now).time,null);
  }
  const midnight=new Date("2026-10-01T16:00:00Z");
  assert.deepEqual(publicPublicationTime({published_at:midnight,publication_date:"2026-10-02",source_publication_time:sourcePublicationTime("2026-10-02T00:00:00+08:00",midnight)},now),{date:"2026-10-02",time:"00:00",precision:"time"});
  assert.deepEqual(publicPublicationTime({published_at:null},now),{date:null,time:null,precision:"unknown"});
});

test("site, v1, Markdown, RSS and MCP share source precision without leaking private date evidence", async () => {
  const ids = {
    exact:await record("exact",instant,day,exact,true),
    withoutDay:await record("without-day",instant,null,exact,true),
    date:await record("date",new Date(day),day,sourcePublicationTime(day,new Date(day)),true),
    old:await record("old",null,"2010-03-04",undefined,true),
    unknown:await record("unknown",null,null,undefined,true),
  };
  const expected = {
    exact:{date:day,time:beijingTime(instant),precision:"time"},
    withoutDay:{date:day,time:beijingTime(instant),precision:"time"}, date:{date:day,time:null,precision:"day"},
    old:{date:"2010-03-04",time:null,precision:"day"},unknown:{date:null,time:null,precision:"unknown"},
  };
  const api = JSON.parse(await get(`/api/v1/items?mode=all&window=7d&limit=100&q=${T}`));
  const xml=await get("/feed/category/tip.xml"), $=cheerio.load(xml,{xml:true});
  assert.ok(xml.includes('xmlns:dc="http://purl.org/dc/elements/1.1/"'));
  for(const [kind,id] of Object.entries(ids)) {
    const site=JSON.parse(await get(`/api/site/items/${id}`));
    const v1=api.items.find((item:{id:string})=>item.id===id);
    assert.ok(v1,`${kind} retained by compatible legacy v1 window`);
    assert.deepEqual(site.publicationTime,expected[kind as keyof typeof expected]);
    assert.deepEqual(v1.publicationTime,site.publicationTime);
    publicOnly(site); publicOnly(v1);
    assert.equal(v1.publishedAt,site.publishedAt,"historical publishedAt stays compatible");
    assert.equal(v1.discoveredAt,site.discoveredAt,"historical discoveredAt stays compatible");
    const md=await get(`/items/${id}/markdown`);
    const exactClock=kind==="exact" || kind==="withoutDay";
    const stamp=kind==="unknown" ? "发表时间待确认" : kind==="old" ? "2010-03-04" : exactClock ? `${day} ${beijingTime(instant)} (UTC+08:00)` : day;
    assert.ok(md.includes(`- 发表时间：${stamp}\n`));
    assert.ok(md.includes(`- 发表日期：${site.publicationTime.date ?? "待确认"}\n`));
    assert.ok(md.includes(`- 本站收录时间：${now.toISOString()}`));
    assert.doesNotMatch(md,/PRIVATE-SOURCE-TOKEN|source_publication_time/);
    const entry=$("item").filter((_i,e)=>$(e).find("guid").text()===id);
    assert.equal(entry.length,1,`${kind} retained by compatible legacy RSS window`);
    if(exactClock) assert.equal(entry.find("pubDate").text(),instant.toUTCString());
    else assert.equal(entry.find("pubDate").length,0,"unsupported clocks never enter RFC822 pubDate");
    assert.equal(entry.find("dc\\:date").text(),kind==="unknown" ? "" : kind==="old" ? "2010-03-04" : exactClock ? instant.toISOString() : day);
    assert.ok(entry.find("description").text().includes(stamp));
  }
  const client=new Client({name:"public-time-test",version:"1.0.0"});
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${apiAddress}/api/mcp`)));
    const response=await client.callTool({name:MCP_TOOL_NAMES.search,arguments:{q:T,category:"tip",window:"7d",limit:30}});
    const text=(response.content as {type:string;text?:string}[]).find(v=>v.type==="text")!.text!;
    assert.ok(text.includes("发表时间：2010-03-04"));
    assert.ok(text.includes("发表时间：发表时间待确认"));
    assert.ok(text.includes(`发表时间：${day} ${beijingTime(instant)} (UTC+08:00)`));
    publicOnly(response.structuredContent);
    const structured=response.structuredContent as {items:{id:string;publicationTime:unknown}[]};
    for(const [kind,id] of Object.entries(ids)) assert.deepEqual(structured.items.find(v=>v.id===id)?.publicationTime,expected[kind as keyof typeof expected]);
  } finally { await client.close(); }
});

test("legacy selected snapshots and ordered repeated changes gain safe time while preserving every payload version", async () => {
  const before=await selectedSnapshot({limit:1000,page:null},now);
  const id=await record("legacy-selected",null,"2010-03-04",undefined,true);
  const titles=[`药学资料 legacy-selected ${T}`,`修订一 ${T}`,`修订二 ${T}`];
  for(const title of titles.slice(1)) {
    await sql`UPDATE analyses SET title_zh=${title} WHERE article_id=${id}`;
    await publishArticle(id,{now,releasedAt:new Date(now.getTime()-60000)});
  }
  await sql`UPDATE selected_ledger SET payload=payload-'publicationTime' WHERE article_id=${id} AND op='upsert'`;
  const safe={date:"2010-03-04",time:null,precision:"day"};
  for(const fields of ["default","minimal"] as const) {
    const snapshot=await selectedSnapshot({fields,limit:1000,page:null},now);
    assert.deepEqual(snapshot.items.find(v=>v.id===id)?.publicationTime,safe);
    publicOnly(snapshot);
  }
  const changes=await selectedChanges({cursor:before.cursor,limit:1000},now);
  const versions=changes.changes.filter(v=>v.op==="upsert" && v.item.id===id);
  assert.deepEqual(versions.map(v=>v.op==="upsert" ? v.item.title : null),titles);
  for(const version of versions) if(version.op==="upsert") assert.deepEqual(version.item.publicationTime,safe);
  publicOnly(changes);
});

test("story API and MCP retain legacy chronology while displaying the same supported publication dates", async () => {
  const old=await record("story-old",null,"2010-03-04"),unknown=await record("story-unknown",null,null);
  const publicId=randomUUID();
  const [story]=await sql`INSERT INTO stories(public_id,title,first_report_at,latest_at) VALUES(${publicId},${`时间故事 ${T}`},${now},${now}) RETURNING id`;
  const [fact]=await sql`INSERT INTO facts(public_id,story_id,title) VALUES(${`time-fact-${publicId}`},${story.id},'共同事实') RETURNING id`;
  for(const id of [old,unknown]) await sql`INSERT INTO fact_articles(fact_id,article_id,role) VALUES(${fact.id},${id},'report')`;
  const site=JSON.parse(await get(`/api/site/stories/${publicId}`));
  const v1=JSON.parse(await get(`/api/v1/stories/${publicId}`)).story;
  for(const [id,safe] of [[old,{date:"2010-03-04",time:null,precision:"day"}],[unknown,{date:null,time:null,precision:"unknown"}]] as const) {
    const report=site.timeline.find((r:{id:string})=>r.id===id),apiReport=v1.reports.find((r:{id:string})=>r.id===id);
    assert.equal(report.publishedAt,now.toISOString(),"legacy chronology timestamp is preserved");
    assert.equal(apiReport.publishedAt,report.publishedAt);
    assert.deepEqual(report.publicationTime,safe); assert.deepEqual(apiReport.publicationTime,safe);
  }
  publicOnly(site); publicOnly(v1);
  const client=new Client({name:"story-public-time-test",version:"1.0.0"});
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${apiAddress}/api/mcp`)));
    const result=await client.callTool({name:MCP_TOOL_NAMES.story,arguments:{public_id:publicId}});
    const text=(result.content as {type:string;text?:string}[]).find(v=>v.type==="text")!.text!;
    assert.match(text,/2010-03-04 · 发表/); assert.match(text,/发表时间待确认 · 发表/);
    publicOnly(result.structuredContent);
  } finally { await client.close(); }
});

test("publication sorting uses proved same-day clocks before paging and rejects invalid or extreme raw casts", async () => {
  const date="2026-10-01", early=new Date(`${date}T09:35:00+08:00`), late=new Date(`${date}T10:00:00+08:00`), epoch=new Date(`${date}T10:15:00+08:00`);
  const key=`clock-sort-${T}`;
  const earlyId=await record(`${key}-early`,early,date,sourcePublicationTime(early.toISOString(),early),false,`clock-${T}-z`);
  const lateId=await record(`${key}-late`,late,date,sourcePublicationTime(late.toISOString(),late),false,`clock-${T}-a`);
  const epochId=await record(`${key}-epoch`,epoch,date,sourcePublicationTime(String(epoch.getTime()),epoch,"epoch_ms"));
  const unproved=await record(`${key}-legacy`,new Date(`${date}T23:30:00+08:00`),date);
  const noBibliography=await record(`${key}-legacy-no-bibliography`,new Date(`${date}T23:45:00+08:00`),null);
  const bad=await record(`${key}-invalid`,late,date,{at:late.toISOString(),precision:"time",value:"2026-02-30T10:00:00+08:00"});
  const extreme=await record(`${key}-extreme`,late,date,{at:late.toISOString(),precision:"time",value:"1e99",unit:"epoch_s"});
  const badUnit=await record(`${key}-invalid-unit`,late,date,{at:late.toISOString(),precision:"time",value:late.toISOString(),unit:"yyyymmdd"});
  const claimed=await record(`${key}-false-precision`,new Date(date),date,{at:new Date(date).toISOString(),precision:"time",value:date});
  const conflicting=await record(`${key}-audited-date`,late,"2010-03-04",sourcePublicationTime(late.toISOString(),late));
  const query={channel:"all" as const,category:null,tag:null,q:key,timeBasis:"publication" as const,now};
  const descending=await loadPool(query);
  assert.deepEqual(descending.items.slice(0,3).map(v=>v.id),[epochId,lateId,earlyId],"source clocks take precedence over the deliberately opposite ID order");
  assert.equal(descending.items.at(-1)!.id,conflicting,"audited bibliographic date wins over a later accepted instant");
  for(const id of [unproved,noBibliography,bad,extreme,badUnit,claimed]) assert.equal(descending.items.find(v=>v.id===id)!.publicationTime!.time,null);
  const ascending=await loadPool({...query,sort:"oldest"});
  assert.equal(ascending.items[0]!.id,conflicting);
  assert.deepEqual(ascending.items.slice(-3).map(v=>v.id),[earlyId,lateId,epochId]);
  // Put enough date-only rows on the same day to cross a page boundary. Their IDs must not displace proved clocks.
  for(let i=0;i<42;i++) await record(`${key}-day-${i}`,new Date(date),date,sourcePublicationTime(date,new Date(date)),false,`clock-${T}-zz-${String(i).padStart(2,"0")}`);
  const first=await loadPool(query),second=await loadPool({...query,page:2});
  assert.equal(first.total,52); assert.equal(first.pageCount,2);
  assert.deepEqual(first.items.slice(0,3).map(v=>v.id),[epochId,lateId,earlyId]);
  assert.equal(new Set([...first.items,...second.items].map(v=>v.id)).size,52);
});

test("historical UTC imports without a zone keep their written day in the reader and date filters", async () => {
  const date = "2026-10-01", next = "2026-10-02", key = `unzoned-history-${T}`;
  // Simulate a pre-fix UTC collector. Its stored Beijing day and time precision are not source evidence.
  const value = "2026-10-01T23:35:00", at = new Date(value + "Z");
  const id = await record(key, at, null, { value, at: at.toISOString(), precision: "time", date: next });
  const query = { channel: "all" as const, category: null, tag: null, q: key, timeBasis: "publication" as const, now };
  const original = await loadPool({ ...query, from: date, to: date });
  assert.equal(original.total, 1);
  assert.equal(original.items[0]!.id, id);
  assert.deepEqual(original.items[0]!.publicationTime, { date, precision: "day", time: null });
  assert.equal((await loadPool({ ...query, from: next, to: next })).total, 0);
});

test("date-only evidence sorts behind verified clocks and remains filterable before UTC midnight", async () => {
  const date = "2026-10-01", key = `unzoned-sort-${T}`;
  // todayCount covers the date-bounded catalogue, independent of the search term.
  const beforeDawn = await loadPool({ channel: "all", category: null, tag: null, timeBasis: "publication",
    from: date, to: date, now: new Date(date + "T00:05:00+08:00") });
  const day = new Date(date), clock = date + "T00:02:00+08:00", at = new Date(clock);
  const stamp = new Date(date + "T00:03:00+08:00");
  const zoned = await record(`${key}-zoned`, at, null, sourcePublicationTime(clock, at));
  const epoch = await record(`${key}-epoch`, stamp, null, sourcePublicationTime(stamp.getTime(), stamp, "epoch_ms"));
  const midnight = await record(`${key}-midnight`, day, null, {
    value: date + "T00:00:00", at: day.toISOString(), precision: "time", date,
  });
  const dated = await record(`${key}-day`, day, null, sourcePublicationTime(date, day));
  const query = { channel: "all" as const, category: null, tag: null, q: key, timeBasis: "publication" as const, from: date, to: date };
  const results = await loadPool({ ...query, now });
  assert.deepEqual(results.items.slice(0, 2).map(i => [i.id, i.publicationTime?.time]), [[epoch, "00:03"], [zoned, "00:02"]]);
  for (const id of [midnight, dated]) {
    assert.deepEqual(results.items.find(i => i.id === id)?.publicationTime, { date, precision: "day", time: null });
  }

  // The identical instant is a future clock only for the row whose source explicitly supplied UTC.
  await record(`${key}-utc`, day, null, sourcePublicationTime(day.toISOString(), day));
  const dawn = await loadPool({ ...query, now: new Date(date + "T00:05:00+08:00") });
  assert.equal(dawn.total, 4);
  assert.equal(dawn.todayCount - beforeDawn.todayCount, 4);
  assert.deepEqual(new Set(dawn.items.map(i => i.id)), new Set([zoned, epoch, midnight, dated]));
});

test("date filters agree with named, dotted, US, midnight and legacy fractional source days", async () => {
  const date = "2024-02-29", key = "source-calendars-" + T, at = new Date(date);
  const ids = new Set<string>();
  for (const value of ["2024-02-29Z", "星期四 29 Feb 2024", "Thu, February 29, 2024", "29 Feb  2024",
    "2024.2.29", "02/29/2024", "29-Feb-24", "2024/02/29 23:35", "Thu, February 29, 2024 23:35:00"]) {
    const meta = sourcePublicationTime(value, at);
    assert.equal(meta?.precision, "day", value);
    ids.add(await record(key + "-" + ids.size, at, null, meta));
  }
  const historic = new Date(date + "T23:35:00.123Z");
  for (const value of ["星期四 29 Feb 2024 23:35:00.1239999", "Thu, February 29, 2024 23:35:00.123"]) {
    ids.add(await record(key + "-" + ids.size, historic, null, { value, at: historic.toISOString(), precision: "time", date: "2024-03-01" }));
  }
  const query = { channel: "all" as const, category: null, tag: null, q: key, timeBasis: "publication" as const, from: date, to: date };
  for (const cutoff of [new Date(date + "T00:05:00+08:00"), now]) {
    const page = await loadPool({ ...query, now: cutoff });
    assert.deepEqual(new Set(page.items.map(i => i.id)), ids);
    for (const item of page.items) assert.deepEqual(item.publicationTime, { date, precision: "day", time: null });
  }
});

test("category RSS explains the seven-day window on both routes and keeps general feeds distinct", async () => {
  for (const category of PUBLIC_API_CATEGORY_KEYS) {
    for (const full of [false, true]) {
      const path = '/feed/' + (full ? 'full/' : '') + 'category/' + category + '.xml';
      const $ = cheerio.load(await get(path), { xml: true });
      const description = $("channel > description").text();
      assert.ok(description.includes(CATEGORY_LABELS[category]));
      assert.match(description, /最近 7 天的精选，最多 50 条/);
      assert.match(description, /按发表时间筛选，缺少发表时间时按收录时间筛选。条目显示的书目日期可能更早/);
      assert.match(description, /没有符合条件的精选时，列表暂时为空/);
      assert.equal(description.includes("明确允许再分发"), full);
      assert.equal(description.includes("摘要版"), !full);
      assert.equal(new URL($("channel > atom\\:link").attr("href")!).pathname, path);
      assert.ok($("channel > item").length <= 50);
    }
  }
  for (const path of ["/feed.xml", "/feed/full.xml"]) {
    const $ = cheerio.load(await get(path), { xml: true });
    assert.match($("channel > description").text(), /最新 50 条/);
    assert.doesNotMatch($("channel > description").text(), /7 天/);
  }
  const all = cheerio.load(await get("/feed/all.xml"), { xml: true });
  assert.match(all("channel > description").text(), /最近 7 天的公开动态，最多 50 条.*缺少发表时间时按收录时间筛选/);
  const guide = await get("/llms.txt");
  assert.match(guide, /\[分类 RSS\].*\[分类全文 RSS\].*最近 7 天的精选，最多 50 条.*缺少发表时间时按收录时间筛选/);
  assert.ok(guide.includes(`/feed/full/category/${PUBLIC_API_CATEGORY_KEYS[0]}.xml`));
  assert.match(guide, /\[全部动态 RSS\].*最近 7 天.*最多 50 条.*收录时间/);
});

test("category subscriptions use the publication cutoff and only fall back to discovery when missing", async () => {
  // Keep selections created at the current time out of these 50 feed slots.
  const clock = new Date("2012-04-12T09:35:00Z");
  const boundary = new Date(clock.getTime() - 7 * 86400_000);
  const earlier = new Date(boundary.getTime() - 1000);
  const inside = await record("rss-limit", boundary, beijingDate(boundary), sourcePublicationTime(boundary.toISOString(), boundary), true, undefined, clock);
  const outside = await record("rss-before", earlier, beijingDate(earlier), sourcePublicationTime(earlier.toISOString(), earlier), true, undefined, clock);
  const fallback = await record("rss-fallback", null, null, undefined, true, undefined, clock);
  const older = await record("rss-bibliography", null, "2010-03-04", undefined, true, undefined, clock);
  for (const kind of ["selected", "selected-full"] as const) {
    const $ = cheerio.load(await itemFeed(kind, "tip", clock), { xml: true });
    const guids = $("channel > item > guid").map((_i, el) => $(el).text()).get();
    assert.ok(guids.includes(inside));
    assert.ok(!guids.includes(outside));
    assert.ok(guids.includes(fallback));
    const dated = $("item").filter((_i, el) => $(el).find("guid").text() === older);
    assert.equal(dated.find("dc\\:date").text(), "2010-03-04");
    assert.equal(dated.find("pubDate").length, 0);
    const unknown = $("item").filter((_i, el) => $(el).find("guid").text() === fallback);
    assert.equal(unknown.find("pubDate, dc\\:date").length, 0);
  }
});

test("reading list dates opt in to the detail projection without leaking restricted material", async () => {
  const corrected = await record("saved-corrected", instant, "2010-03-04", exact);
  const timed = await record("saved-timed", instant, day, exact);
  const unknown = await record("saved-unknown", null, null);
  const summary = await record("saved-summary", instant, day, exact);
  const withdrawn = await record("saved-withdrawn", instant, day, exact);
  const hidden = await record("saved-signal", instant, day, exact);
  const signal = S + "-signal";
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,next_fetch_at)
    VALUES(${signal},${signal},'rss','T1','hot_signal','2100-01-01')`;
  await sql`UPDATE publications SET visibility='withdrawn' WHERE article_id=${withdrawn}`;
  await sql`UPDATE publications SET visibility='summary-only' WHERE article_id=${summary}`;
  await sql`UPDATE publications SET source_id=${signal} WHERE article_id=${hidden}`;
  const ids = [corrected, timed, unknown, summary, withdrawn, hidden, "absent", "__proto__", timed];
  const url = "/api/site/items/availability?ids=" + encodeURIComponent(ids.join(","));
  const legacy = {
    [corrected]:"public", [timed]:"public", [unknown]:"public", [summary]:"summary-only",
    [withdrawn]:"unavailable", [hidden]:"unavailable", absent:"unavailable", ["__proto__"]:"unavailable",
  };
  assert.deepEqual(JSON.parse(await get(url)), legacy);
  assert.deepEqual(JSON.parse(await get(url + "&dates=0")), legacy);
  const res = await app.inject({method:"GET", url:url + "&dates=1"});
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["cache-control"], "no-store");
  const checked = res.json();
  publicOnly(checked);
  assert.deepEqual(checked, {
    [corrected]: {status:"public", publicationTime:{date:"2010-03-04",time:null,precision:"day"}},
    [timed]: {status:"public", publicationTime:{date:day,time:beijingTime(instant),precision:"time"}},
    [unknown]: {status:"public", publicationTime:{date:null,time:null,precision:"unknown"}},
    [summary]: {status:"summary-only"}, [withdrawn]: {status:"unavailable"},
    [hidden]: {status:"unavailable"}, absent: {status:"unavailable"}, ["__proto__"]: {status:"unavailable"},
  });
  for (const id of [corrected, timed, unknown]) {
    const detail = JSON.parse(await get("/api/site/items/" + id));
    assert.deepEqual(checked[id].publicationTime, detail.publicationTime);
  }
});

async function rssIds(kind: "all" | "selected" | "selected-full", at: Date) {
  const $ = cheerio.load(await itemFeed(kind, kind === "all" ? null : "tip", at), { xml: true });
  const ids = $("item > guid").map((_i, el) => $(el).text()).get();
  const api = await v1Items({ mode: kind === "all" ? "all" : "selected", by: "published", window: "7d",
    category: kind === "all" ? null : "tip", limit: 50, cursor: null, q: null }, at);
  assert.deepEqual(ids, api.items.map(item => item.id));
  return ids;
}

test("seven-day feeds include the exact lower bound and exclude earlier clocks", async () => {
  const clock = new Date("2013-04-12T09:35:00.000Z");
  const edge = new Date(clock.getTime() - 7 * 86400_000);
  const old = new Date(edge.getTime() - 1);
  const inside = await record("feed-edge", edge, null, sourcePublicationTime(edge.toISOString(), edge), true, undefined, clock);
  const outside = await record("feed-older", old, null, sourcePublicationTime(old.toISOString(), old), true, undefined, clock);
  for (const kind of ["all", "selected", "selected-full"] as const) {
    const ids = await rssIds(kind, clock);
    assert.ok(ids.includes(inside), kind + " must include the v1 lower bound");
    assert.ok(!ids.includes(outside));
  }
});

test("a future source clock enters a category only at that instant", async () => {
  const clock = new Date("2014-04-12T09:35:00Z");
  const at = new Date(clock.getTime() + 30 * 60_000);
  const id = await record("feed-later", at, null, sourcePublicationTime(at.toISOString(), at), true, undefined, clock);
  for (const kind of ["selected", "selected-full", "all"] as const) {
    assert.ok((await rssIds(kind, at)).includes(id));
    assert.ok(!(await rssIds(kind, new Date(+at - 1))).includes(id), kind + " too early");
  }
});

test("a Beijing date is eligible before UTC midnight, but a proved instant with the same storage time waits", async () => {
  const date = "2015-04-12", clock = new Date(date + "T07:45:00+08:00"), stamp = new Date(date);
  const dated = await record("feed-day", stamp, date, sourcePublicationTime(date, stamp), true, undefined, clock);
  const zoned = await record("feed-clock", stamp, date, sourcePublicationTime(stamp.toISOString(), stamp), true, undefined, clock);
  const query = { mode: "selected" as const, by: "published" as const, window: "24h" as const,
    category: "tip" as const, limit: 1, q: null };
  const other = await record("feed-before", new Date(+clock - 1), date, undefined, true, undefined, clock);
  const page = await v1Items({ ...query, cursor: null }, clock);
  assert.equal(page.items[0]?.id, dated);
  assert.equal(page.items[0]?.publicationTime?.precision, "day");
  assert.ok(page.page.nextCursor);
  const next = await v1Items({ ...query, cursor: page.page.nextCursor }, clock);
  assert.equal(next.items[0]?.id, other);
  assert.equal(next.page.hasMore, false);
  for (const kind of ["selected-full", "selected", "all"] as const) {
    const ids = await rssIds(kind, clock);
    assert.ok(ids.includes(dated), kind + " missing current day");
    const $ = cheerio.load(await itemFeed(kind, kind === "all" ? null : "tip", clock), { xml: true });
    const entry = $("item").filter((_i, el) => $(el).find("guid").text() === dated);
    assert.equal(entry.find("dc\\:date").text(), date);
    assert.equal(entry.find("pubDate").length, 0);
    assert.ok(!ids.includes(zoned), kind + " too early for UTC");
    assert.ok((await rssIds(kind, stamp)).includes(zoned));
  }
});

test("the newest 50 in-window releases survive future, pending and withdrawn rows", async () => {
  const clock = new Date("2015-05-12T11:30:00Z");
  const make = (key: string, offset: number) => {
    const stamp = new Date(+clock + offset);
    return record("cap-" + key, stamp, null, sourcePublicationTime(stamp.toISOString(), stamp), true, undefined, clock);
  };
  await make("future", 1);
  const held = await make("unreleased", -1);
  const withdrawn = await make("withdrawn", -2);
  await sql`UPDATE publications SET visible_after=${new Date(+clock + 1)}, first_public_at=null WHERE article_id=${held}`;
  await sql`UPDATE publications SET visibility='withdrawn' WHERE article_id=${withdrawn}`;
  const ids: string[] = [];
  for (let i = 0; i < 51; i++) ids.push(await make(String(i), -10 - i));
  for (const kind of ["selected", "selected-full", "all"] as const) {
    assert.deepEqual(await rssIds(kind, clock), ids.slice(0, 50));
  }
  const query = { mode: "selected" as const, by: "published" as const, window: "7d" as const,
    category: "tip" as const, limit: 50, q: null };
  const first = await v1Items({ ...query, cursor: null }, clock);
  assert.ok(first.page.nextCursor);
  const last = await v1Items({ ...query, cursor: first.page.nextCursor }, clock);
  assert.deepEqual(last.items.map(i => i.id), ids.slice(50));
});

test("category full feeds respect live rights and withdrawal across all public categories", async () => {
  const at = new Date("2016-06-10T11:30:00Z"), stamp = new Date(+at - 1000);
  const ids = new Map<string, string>();
  const marker = "FEED-BODY-" + T;
  try {
    await sql`UPDATE sources SET site_fulltext=true,syndicate_fulltext=true WHERE id=${S}`;
    for (const key of PUBLIC_API_CATEGORY_KEYS) {
      const id = await record("feed-" + key, stamp, null, sourcePublicationTime(stamp.toISOString(), stamp), true, undefined, at);
      await sql`UPDATE analyses SET category=${key} WHERE article_id=${id}`;
      await sql`UPDATE articles SET body_status='ok',body_html=${"<p>" + marker + "</p>"} WHERE id=${id}`;
      await publishArticle(id, { now: at, releasedAt: new Date(+at - 60000) });
      ids.set(key, id);
    }
    for (const key of PUBLIC_API_CATEGORY_KEYS) {
      const api = await v1Items({ mode: "selected", by: "published", window: "7d", category: key, q: null, limit: 50, cursor: null }, at);
      assert.deepEqual(new Set(api.items.map(i => i.id)), new Set(key === "tip" ? [ids.get(key), ids.get("opinion")] : [ids.get(key)]));
      for (const kind of ["selected", "selected-full"] as const) {
        const xml = await itemFeed(kind, key, at);
        publicOnly(xml);
        const $ = cheerio.load(xml, { xml: true });
        assert.deepEqual($("item > guid").map((_i, e) => $(e).text()).get(), api.items.map(i => i.id));
        api.items.forEach((article, i) => {
          const entry = $("item").eq(i);
          assert.equal(entry.find("title").text(), article.title);
          assert.equal(entry.find("link").text(), article.links.aihot);
          assert.equal(cheerio.load(entry.find("description").text())("a").first().attr("href"), article.links.original);
          assert.equal(entry.find("dc\\:date").text(), stamp.toISOString());
          assert.equal(entry.find("pubDate").text(), stamp.toUTCString());
          assert.equal(entry.find("content\\:encoded").text().includes(marker), kind === "selected-full");
        });
        if (kind === "selected") assert.ok(!xml.includes(marker));
      }
    }
    // Source changes take effect even before the worker republishes each article.
    for (const web of [true, false]) {
      await sql`UPDATE sources SET site_fulltext=${web},syndicate_fulltext=${!web} WHERE id=${S}`;
      for (const key of PUBLIC_API_CATEGORY_KEYS) {
        const feed = await itemFeed("selected-full", key, at);
        assert.ok(feed.includes(ids.get(key)!));
        assert.ok(!feed.includes(marker));
      }
    }
    const id = ids.get(PUBLIC_API_CATEGORY_KEYS[0])!;
    await sql`UPDATE publications SET visibility='withdrawn' WHERE article_id=${id}`;
    for (const kind of ["selected", "selected-full"] as const) {
      assert.ok(!(await itemFeed(kind, PUBLIC_API_CATEGORY_KEYS[0], at)).includes(id));
    }
  } finally {
    await sql`UPDATE sources SET site_fulltext=false,syndicate_fulltext=false WHERE id=${S}`;
  }
});
