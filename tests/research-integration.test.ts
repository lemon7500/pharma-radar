import {tag,stub} from './setup.ts';
import assert from 'node:assert/strict';
import {before,after,test} from 'node:test';
import {sql,closeDb} from '@aihot/backend/db';
import {upsertMaterial} from '@aihot/backend/content/materials';
import {normalizeBibliography,validateResearchExtraction} from '@aihot/backend/research/profile';
import {publishArticle} from '@aihot/backend/publication/publish';
import {loadPool} from '@aihot/backend/publication/pool';
import {loadItemDetail,siteItemDetail,exportMarkdown} from '@aihot/backend/publication/detail';
import {loadItemShare} from '@aihot/backend/publication/og';
import {overrideFields,rerun,setVisibility} from '@aihot/backend/admin/content';
import {reconcileResearchDoi} from '@aihot/backend/research/enrich';
import {claimResearchBackfill,backfillResearch} from '@aihot/backend/research/backfill';
import {stopBoss} from '@aihot/backend/jobs/queue';
import {RESEARCH_PROCESSING_VERSION,researchMaterialFingerprint} from '@aihot/backend/research/material';
import {loadAnalyzeInput} from '@aihot/backend/editorial/input';
import {collectSource} from '@aihot/backend/sources/collect';
const T=tag(),S=`research-${T}`,S2=`research-other-${T}`;
const body='We used machine learning and virtual screening for natural products. We tested compounds in vitro with cultured cells. Our results showed activity reduced by 25 percent. Further animal and clinical studies are required.';
const bib=normalizeBibliography({doi:`10.1234/${T}`,authors:['A Author'],journal:'Test Journal',publishedDate:'2026-09-20',publicationTypes:['Journal Article']});
before(async()=>{for(const source of [S,S2]) await sql`INSERT INTO sources(id,name,kind,tier,participation_mode) VALUES(${source},${source},'rss','T1','editorial')`;});
after(async()=>{await sql`UPDATE articles SET research_backfill_attempted_at=NULL WHERE source_id IN (${S},${S2})`;await stopBoss();await closeDb();});
async function record(n:number,doi:string|null=null) {
 const bibliography={...bib,doi:doi||`10.1234/${T}-${n}`};
 const {articleId}=await upsertMaterial({sourceId:S,url:`https://example.org/${T}/${n}`,title:`Machine learning for natural product drug discovery ${n}`,bodyText:body,bibliography,bodyStatus:'ok',via:'fetch',discoveredAt:new Date(Date.now()-n*60000)});
 await sql`INSERT INTO analyses(article_id,input_revision,origin,relevance,title_zh,summary_zh,score,selected,category) VALUES(${articleId},1,'rule','pass',${`药学研究样本 ${T} ${n}`},'研究摘要',70,false,'paper')`;
 const {profile,support}=validateResearchExtraction({foci:[{value:'ai-pharma',quote:'We used machine learning and virtual screening'},{value:'tcm-natural-products',quote:'We used machine learning and virtual screening for natural products.'}],evidenceStages:[{value:'computational',quote:'We used machine learning and virtual screening'},{value:'in-vitro',quote:'We tested compounds in vitro with cultured cells'}],claims:{object:{text:'研究天然产物。',quote:'We used machine learning and virtual screening for natural products.'},methods:{text:'采用机器学习及体外实验。',quote:'We tested compounds in vitro with cultured cells.'},results:{text:'活性降低25%。',quote:'activity reduced by 25 percent'}}},{title:'Machine learning for natural product drug discovery',bodyText:body,bibliography});
 await sql`UPDATE articles SET research_profile=${sql.json(profile as never)},research_support=${sql.json(support)},research_revision=revision,processing_state='analyzed' WHERE id=${articleId}`;
 await publishArticle(articleId);return articleId;
}
test('combined filters, search metadata and sort include crossing papers without exposing support quotes',async()=>{
 const first=await record(1),second=await record(2);
 const filters={channel:'all' as const,category:null,tag:null,q:T,area:['discovery'] as const,focus:['ai-pharma','tcm-natural-products'] as const,evidence:['in-vitro'] as const};
 const result=await loadPool({...filters,area:[...filters.area],focus:[...filters.focus],evidence:[...filters.evidence],sort:'oldest'});
 assert.equal(result.total,2);assert.deepEqual(result.items.map(i=>i.id),[second,first]);assert.deepEqual(result.filters.evidence,['in-vitro']);
 assert.ok(result.items.every(i=>i.research?.foci.length===2));assert.ok(!JSON.stringify(result).includes('quote'));
 const empty=await loadPool({...filters,area:[...filters.area],focus:[...filters.focus],evidence:['clinical']});assert.equal(empty.total,0);
 const byAuthor=await loadPool({channel:'all',category:null,tag:null,q:`A Author ${T}`});assert.equal(byAuthor.total,2);
 const detail=await loadItemDetail(first);assert.equal(detail.kind,'found');if(detail.kind==='found') assert.equal(detail.detail.research?.bibliography.journal,'Test Journal');
});
test('own DOI deduplicates across sources and keeps discoveries; existing aliases keep their detail URL',async()=>{
 const original=await record(3,`10.1234/${T}-dedup`);
 const discovered=await upsertMaterial({sourceId:S2,url:`https://other.example.org/${T}`,title:'Second source',bibliography:{...bib,doi:`10.1234/${T}-dedup`},via:'fetch'});
 assert.equal(discovered.articleId,original);assert.equal(discovered.created,false);
 const indexed=await loadPool({channel:'all',category:null,tag:null,q:T,timeBasis:'publication'});assert.equal(indexed.items.find(i=>i.id===original)!.additionalSourceCount,1);
 const sources=await sql`SELECT source_url FROM article_discoveries WHERE article_id=${original}`;assert.equal(sources.length,2);
 const alias=await record(4);await sql`UPDATE articles SET bibliography=${sql.json({...bib,doi:`10.1234/${T}-dedup`} as never)} WHERE id=${alias}`;
 const affected=await reconcileResearchDoi(alias);assert.equal(affected.length,2);for(const id of affected) await publishArticle(id);
 const duplicates=await sql`SELECT count(*)::int AS n FROM publications WHERE article_id=ANY(${affected}) AND eligible`;assert.equal(duplicates[0]!.n,1);
 assert.equal((await loadItemDetail(original)).kind,'found');assert.equal((await loadItemDetail(alias)).kind,'found');
 const [representative]=await sql`SELECT article_id FROM publications WHERE article_id=ANY(${affected}) AND eligible`;
 await setVisibility(representative!.article_id,{visibility:'withdrawn',version:0,reason:'撤回来源测试'},'test-editor');
 const [remaining]=await sql`SELECT article_id FROM publications WHERE article_id=ANY(${affected}) AND eligible AND visibility='public'`;
 assert.ok(remaining);assert.notEqual(remaining!.article_id,representative!.article_id);
});
test('old DOI links distinguish corrected publication dates without copying the main record',async()=>{
 const doi=`10.1234/${T}-dates`;
 const first=await record(121,doi),other=await record(122);
 await sql`UPDATE articles SET bibliography=${sql.json({...bib,doi} as never)} WHERE id=${other}`;
 for (const id of await reconcileResearchDoi(other)) await publishArticle(id);
 const [pair]=await sql`SELECT id,canonical_article_id AS parent FROM articles WHERE id IN (${first},${other}) AND canonical_article_id IS NOT NULL`;
 const {id,parent}=pair!;
 const beforeDay=await loadItemDetail(id,new Date('2026-09-19T15:59:59Z'));
 assert.equal(beforeDay.kind,'found');
 assert.equal(beforeDay.detail.publicationTime?.date,null);
 assert.equal(beforeDay.detail.canonicalPublicationDate,null);
 const read=async()=>{
  const page=await loadItemDetail(id);
  assert.equal(page.kind,'found');
  const note=await exportMarkdown(id);
  assert.ok(note);
  return {detail:page.detail,note:note.body};
 };
 const same=await read();
 assert.equal(same.detail.canonicalId,parent);
 assert.equal(same.detail.canonicalPublicationDate,'2026-09-20');
 assert.ok(same.note.includes(`/items/${parent}`));
 assert.doesNotMatch(same.note,/日期不同/);
 await overrideFields(parent,{fields:{researchBibliography:{...bib,doi,publishedDate:'2026-08-15'}},version:0,reason:'核对主记录发表日期'},'test-editor');
 const corrected=await read();
 for(const original of [false,true]){
  const site=siteItemDetail(corrected.detail,original);
  assert.equal(site.id,id);assert.equal(site.canonicalId,parent);
  assert.equal(site.publicationTime?.date,'2026-09-20');assert.equal(site.canonicalPublicationDate,'2026-08-15');
 }
 assert.equal(corrected.detail.id,id);
 assert.equal(corrected.detail.publicationTime?.date,'2026-09-20');
 assert.equal(corrected.detail.canonicalPublicationDate,'2026-08-15');
 assert.match(corrected.note,/旧入口记录的发表时间：2026-09-20/);
 assert.match(corrected.note,/日期不同.*2026-08-15/);
 assert.ok(corrected.note.includes(`/items/${parent}`));
 const primary=await exportMarkdown(parent);
 assert.ok(primary);assert.match(primary.body,/发表时间：2026-08-15/);
 assert.doesNotMatch(primary.body,/旧入口|2026-09-20/);
 await overrideFields(parent,{fields:{},clear:['researchBibliography'],version:1,reason:'撤销测试更正'},'test-editor');
 assert.equal((await read()).detail.canonicalPublicationDate,'2026-09-20');
 // Simulate an unavailable day in the public projection, never infer one from discovery time.
 await sql`UPDATE publications SET published_at=NULL,research=jsonb_set(research,'{bibliography,publishedDate}','null') WHERE article_id=${parent}`;
 const missing=await read();
 assert.equal(missing.detail.canonicalId,parent);
 assert.equal(missing.detail.canonicalPublicationDate,null);
 assert.match(missing.note,/主记录的发表日期待确认/);
 assert.doesNotMatch(missing.note,/日期不同/);
 await publishArticle(parent);
 await sql`UPDATE publications SET published_at=NULL,research=jsonb_set(research,'{bibliography,publishedDate}','null') WHERE article_id=${id}`;
 const oldUnknown=await read();
 assert.equal(oldUnknown.detail.publicationTime?.date,null);
 assert.equal(oldUnknown.detail.canonicalPublicationDate,'2026-09-20');
 assert.match(oldUnknown.note,/主记录的发表日期为 2026-09-20/);
 assert.doesNotMatch(oldUnknown.note,/日期不同/);
});
test('an outdated DOI pointer cannot supply a restricted main link, date or source',async()=>{
 const id=await record(123),parent=await record(124);
 await sql`UPDATE articles SET canonical_article_id=${parent} WHERE id=${id}`;
 const restricted=async()=>{
  const page=await loadItemDetail(id);
  assert.equal(page.kind,'found');
  assert.equal(page.detail.canonicalId,null);
  assert.equal(page.detail.canonicalPublicationDate,undefined);
  assert.ok(!page.detail.researchSources?.some(s=>s.url.endsWith('/124')));
  const note=await exportMarkdown(id);
  assert.ok(note);assert.ok(!note.body.includes(parent));assert.doesNotMatch(note.body,/查看主记录/);
 };
 await restricted(); // different DOI
 await sql`UPDATE publications SET research=jsonb_set(research,'{bibliography,doi}',to_jsonb(${`10.1234/${T}-123`}::text)),visibility='summary-only' WHERE article_id=${parent}`;
 await restricted();
 await sql`UPDATE publications SET visibility='withdrawn' WHERE article_id=${parent}`;
 await restricted();
 await sql`UPDATE publications SET visibility='public',source_id=${S2} WHERE article_id=${parent}`;
 const valid=await loadItemDetail(id);assert.equal(valid.kind,'found');
 assert.equal(valid.detail.canonicalId,parent);assert.equal(valid.detail.canonicalPublicationDate,'2026-09-20');
 const ancestor=await record(125);
 await sql`UPDATE articles SET canonical_article_id=${ancestor} WHERE id=${parent}`;
 await restricted();
 await sql`UPDATE articles SET canonical_article_id=NULL WHERE id=${parent}`;
 await sql`UPDATE sources SET participation_mode='hot_signal' WHERE id=${S2}`;
 try {await restricted()} finally {await sql`UPDATE sources SET participation_mode='editorial' WHERE id=${S2}`}
});
test('share images and exported reading notes hide unverified legacy claims and retain supported research',async()=>{
 const id=await record(7);
 const note=await exportMarkdown(id);assert.ok(note);assert.match(note.body,/核心结果[\s\S]*活性降低25%/);assert.match(note.body,/DOI：10\.1234/);assert.match(note.body,/研究局限[\s\S]*尚未形成有来源支持的导读内容/);
 assert.ok(!note.body.includes('quote'));
 const share=await loadItemShare(id);assert.equal(share!.summary,'活性降低25%。');assert.equal(share!.researchKicker,'原始研究');
 await sql`UPDATE articles SET body_text='References: 10.1234/a 10.1234/b 10.1234/c',revision=revision+1 WHERE id=${id}`;
 // This checks filtering a current analysis against insufficient material.
 // Earlier-revision analysis suppression is covered by preliminary-publication.
 await sql`UPDATE analyses SET input_revision=(SELECT revision FROM articles WHERE id=${id}),summary_zh='未经证实的临床疗效',category='clinical',tags=ARRAY['临床试验','药理机制'] WHERE article_id=${id}`;
 await publishArticle(id);
 const pendingShare=await loadItemShare(id);assert.match(pendingShare!.summary!,/待确认/);assert.ok(!pendingShare!.summary!.includes('临床疗效'));assert.equal(pendingShare!.researchKicker,'原始研究');
 const detail=await loadItemDetail(id);assert.equal(detail.kind,'found');if(detail.kind==='found'){assert.ok(!detail.detail.tags.includes('临床试验'));assert.ok(detail.detail.tags.includes('药理机制'));assert.equal(detail.detail.category,'clinical');}
 const pendingNote=await exportMarkdown(id);assert.ok(pendingNote);assert.match(pendingNote.body,/暂不生成深入导读/);assert.doesNotMatch(pendingNote.body,/临床分期：/);assert.ok(!pendingNote.body.includes('活性降低25')&&!pendingNote.body.includes('未经证实的临床疗效'));
 const quote='We enrolled patients in a randomized phase II clinical trial.';
 const clinicalBody=quote+' Our study compared the trial groups using prespecified clinical endpoints and reported the trial design.';
 const supported=validateResearchExtraction({evidenceStages:[{value:'clinical',quote}],clinicalPhase:{value:'II',quote},claims:{question:{text:'开展随机II期临床试验。',quote}}},{title:'Clinical trial',bodyText:clinicalBody,bibliography:bib});
 await sql`UPDATE articles SET body_text=${clinicalBody},revision=revision+1,research_profile=${sql.json(supported.profile as never)},research_support=${sql.json(supported.support)},research_revision=revision+1 WHERE id=${id}`;
 await sql`UPDATE analyses SET input_revision=(SELECT revision FROM articles WHERE id=${id}) WHERE article_id=${id}`;
 await publishArticle(id);const verified=await loadItemDetail(id);assert.equal(verified.kind,'found');if(verified.kind==='found'){assert.ok(verified.detail.tags.includes('临床试验'));assert.equal(verified.detail.research?.clinicalPhase,'II');}
 const clinicalNote=await exportMarkdown(id);assert.ok(clinicalNote?.body.includes('- 临床分期：II 期'));
});
test('admin rejects unsupported research, audits verified corrections and preserves them on republish',async()=>{
 const id=await record(5);
 await assert.rejects(overrideFields(id,{fields:{research:{evidenceStages:[{value:'clinical',quote:body}]}},version:0,reason:'核对来源'},'test-editor'),/来源依据不足/);
 await overrideFields(id,{fields:{research:{claims:{results:{text:'活性降低25%。',quote:'activity reduced by 25 percent'}}},researchBibliography:{...bib,doi:`10.1234/${T}-corrected`}},version:0,reason:'原文核对文献字段与结果'},'test-editor');
 await publishArticle(id);const [p]=await sql`SELECT research FROM publications WHERE article_id=${id}`;assert.equal(p!.research.bibliography.doi,`10.1234/${T}-corrected`);assert.equal(p!.research.claims.results,'活性降低25%。');
 await assert.rejects(overrideFields(id,{fields:{summary:'并发修改'},version:0,reason:'测试'},'test-editor'),/刷新/);
 const [log]=await sql`SELECT action FROM audit_log WHERE subject=${`content:${id}`} ORDER BY id DESC LIMIT 1`;assert.equal(log!.action,'content.override');
 await rerun(id,'research',`research-${T}`,'test-editor');const [a]=await sql`SELECT research_retry_at,research_enriched_at FROM articles WHERE id=${id}`;assert.equal(a!.research_enriched_at,null);
 await sql`UPDATE articles SET body_text='This updated source describes a different study without the old measured results.',revision=revision+1 WHERE id=${id}`;
 await publishArticle(id);const [updated]=await sql`SELECT research FROM publications WHERE article_id=${id}`;
 assert.equal(updated!.research.claims.results,null);assert.notEqual(updated!.research.status,'ready');
});
test('backfill valves and malformed model output keep reading available and schedule a retry',async()=>{
 const id=await record(6);
 await sql`UPDATE articles SET discovered_at=now()+interval '1 day' WHERE id=${id}`;
 const previous={enabled:process.env.RESEARCH_BACKFILL_ENABLED,model:process.env.MODEL_CALLS_ENABLED,structure:process.env.STRUCTURE_MODEL,url:process.env.LLM_BASE_URL,key:process.env.LLM_API_KEY};
 const provider=await stub(()=>({choices:[{message:{content:JSON.stringify({research:{}})}}],usage:{prompt_tokens:1,completion_tokens:1}}));
 try {
  process.env.RESEARCH_BACKFILL_ENABLED='true';process.env.MODEL_CALLS_ENABLED='false';
  assert.equal((await backfillResearch({limit:1})).disabled,true);assert.equal(provider.hits(),0);
  process.env.MODEL_CALLS_ENABLED='true';process.env.STRUCTURE_MODEL='default';process.env.LLM_BASE_URL=provider.url;process.env.LLM_API_KEY='local-test-only';process.env.LLM_MODEL='test-model';
  const result=await backfillResearch({limit:1,articleIds:[id],enrichMaterial:async()=>{}});assert.equal(result.failed,1);assert.ok(provider.hits()>0);
  const [a]=await sql`SELECT research_retry_at FROM articles WHERE id=${id}`;assert.ok(a!.research_retry_at>new Date());
  assert.equal((await loadItemDetail(id)).kind,'found');
  await sql`UPDATE articles SET research_backfill_attempted_at=NULL WHERE id=${id}`;
 } finally {
  for(const [key,value] of Object.entries({RESEARCH_BACKFILL_ENABLED:previous.enabled,MODEL_CALLS_ENABLED:previous.model,STRUCTURE_MODEL:previous.structure,LLM_BASE_URL:previous.url,LLM_API_KEY:previous.key})) value===undefined?delete process.env[key]:process.env[key]=value;
  await provider.close();
 }
});
test('preprints are never automatically selected; audited manual approval and clearing propagate centrally',async()=>{
 const id=await record(8);await sql`UPDATE articles SET bibliography=jsonb_set(bibliography,'{isPreprint}','true'),research_enriched_at=NULL WHERE id=${id}`;
 await sql`UPDATE analyses SET selected=true WHERE article_id=${id}`;
 await publishArticle(id);let [p]=await sql`SELECT selected FROM publications WHERE article_id=${id}`;assert.equal(p!.selected,false);
 await overrideFields(id,{fields:{selected:true},version:0,reason:'人工核对预印本研究与学习价值'},'test-editor');[p]=await sql`SELECT selected FROM publications WHERE article_id=${id}`;assert.equal(p!.selected,true);
 await overrideFields(id,{fields:{},clear:['selected'],version:1,reason:'取消人工精选'},'test-editor');[p]=await sql`SELECT selected FROM publications WHERE article_id=${id}`;assert.equal(p!.selected,false);
});
test('a source preprint flag blocks automated selection even after an older author correction',async()=>{
 const id=await record(18);
 await sql`UPDATE analyses SET selected=true WHERE article_id=${id}`;
 await overrideFields(id,{fields:{researchBibliography:{...bib,doi:`10.1234/${T}-18`,authors:['Corrected Author'],isPreprint:false}},version:0,reason:'核对拼写'},'test-editor');
 const selection=async()=> {
  const [p]=await sql`SELECT selected, research FROM publications WHERE article_id=${id}`;
  assert.deepEqual(p!.research.bibliography.authors,['Corrected Author']);
  return [p!.selected,p!.research.bibliography.isPreprint];
 };
 assert.deepEqual(await selection(),[true,false]);
 await sql`UPDATE articles SET bibliography=jsonb_set(bibliography,'{isPreprint}','true') WHERE id=${id}`;
 await publishArticle(id);
 assert.deepEqual(await selection(),[false,true]);
 await overrideFields(id,{fields:{selected:true},version:1,reason:'已复核预印本'},'test-editor');
 assert.deepEqual(await selection(),[true,true]);
});
test('Europe PMC cursor is committed after storage, including duplicate replay after a partial insert failure',async()=>{
 const sid=`pmc-${T}`,fn=`reject_pmc_${T}`,trigger=`reject_pmc_${T}`;
 const cursor={initializedAt:'2026-10-01',lastOkAt:'2026-10-01'};
 const config={url:'https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=drug%20AND%20FIRST_PDATE:[NOW-7DAYS%20TO%20NOW]',itemsPath:'resultList.result',titlePaths:['title'],urlTemplate:'https://europepmc.org/article/MED/{id}',summaryPaths:['abstractText'],summaryIsBody:true,publishedAtPath:'firstPublicationDate'};
 await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,config,cursor) VALUES(${sid},${sid},'json_list','T1_5','editorial',${sql.json(config)},${sql.json(cursor)})`;
 const data={hitCount:2,nextCursorMark:'tail',resultList:{result:[{id:'101',title:'Drug first',doi:`10.1234/${T}-pmc1`,abstractText:body,firstPublicationDate:'2026-10-02'},{id:'102',title:'Drug second',doi:`10.1234/${T}-pmc2`,abstractText:body,firstPublicationDate:'2026-10-01'}]}};
 const read=async(url:string)=>new URL(url).searchParams.get('cursorMark')==='*'?data:{hitCount:2,nextCursorMark:null,resultList:{result:[]}};
 // A throwaway DB-only trigger models a failed insertion after one article has committed.
 await sql.unsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.source_id='${sid}' AND NEW.title='Drug second' THEN RAISE EXCEPTION 'storage failure fixture'; END IF; RETURN NEW; END $$`);
 await sql.unsafe(`CREATE TRIGGER ${trigger} BEFORE INSERT ON articles FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
 try {
  const failed=await collectSource(sid,{europePmcRead:read});assert.equal(failed.status,'failed');
  assert.equal(failed.created,1);
  assert.equal((await sql`SELECT new_count FROM fetch_runs WHERE source_id=${sid}`)[0]!.new_count,1);
  assert.equal(failed.error,'Europe PMC · 入库与排队失败');
  const [unchanged]=await sql`SELECT cursor FROM sources WHERE id=${sid}`;assert.deepEqual(unchanged!.cursor,cursor);
  const [partial]=await sql`SELECT count(*)::int AS n FROM articles WHERE source_id=${sid}`;assert.equal(partial!.n,1);
 } finally {await sql.unsafe(`DROP TRIGGER ${trigger} ON articles`);await sql.unsafe(`DROP FUNCTION ${fn}()`);}
 const retry=await collectSource(sid,{europePmcRead:read});assert.equal(retry.status,'ok');assert.equal(retry.created,1);
 const [finished]=await sql`SELECT cursor FROM sources WHERE id=${sid}`;assert.deepEqual(finished!.cursor.europePmc.windows,[]);
 const [stored]=await sql`SELECT count(*)::int AS n FROM articles WHERE source_id=${sid}`;assert.equal(stored!.n,2);
 const [originalDate]=await sql`SELECT published_at FROM articles WHERE source_id=${sid} AND title='Drug second'`;assert.equal(originalDate!.published_at.toISOString().slice(0,10),'2026-10-01');
});
test('unchanged refreshed material reuses stored extraction; a changed abstract is arranged for extraction',async()=>{
 const id=await record(9),input=(await loadAnalyzeInput(id))!,fingerprint=researchMaterialFingerprint(input);
 await sql`UPDATE articles SET research_processing_version=${RESEARCH_PROCESSING_VERSION},research_material_fingerprint=${fingerprint},research_enriched_at=NULL WHERE id=${id}`;
 const previous={enabled:process.env.RESEARCH_BACKFILL_ENABLED,model:process.env.MODEL_CALLS_ENABLED};
 try {process.env.RESEARCH_BACKFILL_ENABLED='true';process.env.MODEL_CALLS_ENABLED='true';
 const before=(await sql`SELECT count(*)::int AS n FROM receipts`)[0]!.n;
 const usedBefore=(await sql`SELECT count(*)::int AS n FROM articles WHERE research_backfill_attempted_at >= now()-interval '24 hours'`)[0]!.n;
 const done=await backfillResearch({limit:1,articleIds:[id],enrichMaterial:async()=>{}});assert.equal(done.processed,1);assert.equal(done.remainingDailyCapacity,19-usedBefore);
 assert.equal((await sql`SELECT count(*)::int AS n FROM receipts`)[0]!.n,before);
 await sql`UPDATE articles SET research_abstract=${body+' Updated result: 30 percent.'},research_enriched_at=NULL,research_backfill_attempted_at=NULL WHERE id=${id}`;
 assert.notEqual(researchMaterialFingerprint((await loadAnalyzeInput(id))!),fingerprint);
 } finally {for(const [key,value] of Object.entries({RESEARCH_BACKFILL_ENABLED:previous.enabled,MODEL_CALLS_ENABLED:previous.model}))value===undefined?delete process.env[key]:process.env[key]=value;await sql`UPDATE articles SET research_backfill_attempted_at=NULL WHERE id=${id}`;}
});
test('concurrent legacy enrichment claims enforce the rolling daily cap',async()=>{
 const ids=[];for(let n=20;n<43;n++) ids.push(await record(n));
 const results=await Promise.all(ids.map(id=>claimResearchBackfill(id)));assert.equal(results.filter(Boolean).length,20);assert.equal(await claimResearchBackfill(ids[0]!),false);
});
