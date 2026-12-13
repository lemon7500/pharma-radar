import './setup.ts';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {scientificText,researchMaterialFingerprint} from '@aihot/backend/research/material';
import {normalizeBibliography,validateResearchExtraction,baselineResearch,outsidePharmacy} from '@aihot/backend/research/profile';
import {fetchEuropePmc} from '@aihot/backend/sources/europe-pmc';
import type {SourceRow} from '@aihot/backend/sources/types';
const bibliography=normalizeBibliography({doi:'10.1234/own',journal:'Test Journal',publicationTypes:['Journal Article']});
const body='We investigated a natural plant extract for drug discovery. We treated mice in vivo and cultured RAW264.7 cells in vitro. Results showed reduced inflammation (P < 0.001) and Ca²⁺ efflux (P > 0.05). The small sample limits generalization.';
const material={title:'Natural plant extract for drug discovery',bodyText:body,bibliography};
const claims={object:{text:'研究植物提取物。',quote:'We investigated a natural plant extract for drug discovery.'},methods:{text:'开展小鼠和体外细胞实验。',quote:'We treated mice in vivo and cultured RAW264.7 cells in vitro.'},results:{text:'炎症下降（P < 0.001）。',quote:'Results showed reduced inflammation (P < 0.001) and Ca²⁺ efflux (P > 0.05).'}};
test('scientific HTML retains literal comparisons, entities, sub/superscripts and following paragraphs; normalisation is idempotent',()=>{
 const html='<h4>Results</h4><p>P < 0.001; P &gt; 0.05; IL-1β; Ca<sup>2+</sup> efflux and CO<sub>2</sub>.</p><h4>Limitations</h4><p>A small sample limits generalization.</p><h4>Conclusion</h4><p>Further studies are required.</p>';
 const text=scientificText(html);
 for(const part of ['P < 0.001','P > 0.05','Ca²⁺','CO₂','small sample','Conclusion','Further studies']) assert.ok(text.includes(part),part);
 assert.equal(scientificText(text),text);
 assert.equal(scientificText('P &lt; 0.001 and &lt;i&gt;in vitro&lt;/i&gt;.'),'P < 0.001 and in vitro.');
 assert.equal(scientificText('<sup>abc</sup> <sub>x</sub>'), '^{abc} _{x}');
});
test('long quotes are rejected intact and diagnosed; short complete result quotes retain supported decimals',()=>{
 const long='We tested a drug. '.repeat(35)+'Pearson r = 0.98.';
 const rejected=validateResearchExtraction({claims:{results:{text:'相关系数为0.98。',quote:long}}},{title:'Drug test',bodyText:long,bibliography});
 assert.equal(rejected.profile.claims.results,null);assert.equal(rejected.support['claims.results'],undefined);assert.equal(rejected.rejections['claims.results'],'quote-too-long');
 const ok=validateResearchExtraction({claims:{results:{text:'相关系数为0.98。',quote:'Pearson r = 0.98.'}}},{title:'Drug test',bodyText:long,bibliography});assert.equal(ok.profile.claims.results,'相关系数为0.98。');
});
test('identical digits cannot justify a changed statistical comparison or turn bibliometrics into efficacy',()=>{
 const result=validateResearchExtraction({claims:{results:{text:'炎症下降（P > 0.001）。',quote:'Results showed reduced inflammation (P < 0.001)'}}},material);
 assert.equal(result.profile.claims.results,null);assert.equal(result.rejections['claims.results'],'comparison-not-in-quote');
 const text='We performed a bibliometric analysis of drug publications in kidney disease. Publication trends and citation hotspots concerned mitophagy and inflammatory mechanisms.';
 const indexed=validateResearchExtraction({claims:{results:{text:'证实了线粒体自噬相关药物的药效。',quote:'Publication trends and citation hotspots concerned mitophagy and inflammatory mechanisms.'}}},{title:'Drug bibliometrics',bodyText:text,bibliography});assert.equal(indexed.profile.claims.results,null);assert.equal(indexed.rejections['claims.results'],'bibliometric-is-not-efficacy');
});
test('original and method research require object, methods and results; review readiness requires object and takeaways',()=>{
 assert.equal(validateResearchExtraction({claims:{object:claims.object}},material).profile.status,'pending');
 assert.equal(validateResearchExtraction({claims:{object:claims.object,methods:claims.methods}},material).profile.status,'pending');
 assert.equal(validateResearchExtraction({claims},material).profile.status,'ready');
 const review={...material,bibliography:{...bibliography,publicationTypes:['Review']}};
 assert.equal(validateResearchExtraction({claims:{object:claims.object,results:claims.results}},review).profile.status,'ready');
 assert.equal(validateResearchExtraction({claims:{methods:claims.methods}},review).profile.status,'pending');
});
test('an absence in acquired material is a site scope statement, not a sourced study limitation',()=>{
 const result=validateResearchExtraction({claims:{limitations:{text:'摘要未报告研究局限。',quote:'Results showed reduced inflammation (P < 0.001) and Ca²⁺ efflux (P > 0.05).'}}},material);
 assert.equal(result.profile.claims.limitations,null);assert.equal(result.rejections['claims.limitations'],'material-scope-is-not-study-limitation');
 const valid=validateResearchExtraction({claims:{limitations:{text:'样本较小，推广范围有限。',quote:'The small sample limits generalization.'}}},material);assert.ok(valid.profile.claims.limitations);
});
test('AI outlook, ordinary docking, and agricultural-only natural products do not acquire the focus',()=>{
 const outlook='This review examines triazole drug candidates and molecular docking. Future artificial intelligence may improve optimization of candidate compounds.';
 const result=validateResearchExtraction({foci:[{value:'ai-pharma',quote:'Future artificial intelligence may improve optimization of candidate compounds.'}]},{title:'Triazole drug review',bodyText:outlook,bibliography});assert.deepEqual(result.profile.foci,[]);assert.equal(result.rejections['foci.ai-pharma'],'outside-topic-boundary');
 const agro='We isolated natural products from plants for agrochemical herbicides and tested plant toxicity against weeds. The crop analysis informs agricultural applications.';
 assert.equal(outsidePharmacy(agro),true);
 assert.deepEqual(validateResearchExtraction({foci:[{value:'tcm-natural-products',quote:'We isolated natural products from plants for agrochemical herbicides'}]},{title:'Plant herbicide',bodyText:agro,bibliography}).profile.foci,[]);
 const heterocycle='We review heterocyclic quinoline derivatives for anticancer drug discovery and describe synthesis and structure activity relationships without natural product origins.';
 assert.deepEqual(validateResearchExtraction({foci:[{value:'tcm-natural-products',quote:'heterocyclic quinoline derivatives for anticancer drug discovery'}]},{title:'Quinoline review',bodyText:heterocycle,bibliography}).profile.foci,[]);
 const ai='We developed a deep learning model for drug screening and evaluated prediction accuracy. Natural plant extracts were tested for pharmacological effects in cultured cells.';
 const cross=validateResearchExtraction({foci:[{value:'ai-pharma',quote:'We developed a deep learning model for drug screening'},{value:'tcm-natural-products',quote:'Natural plant extracts were tested for pharmacological effects'}],evidenceStages:[{value:'computational',quote:'We developed a deep learning model for drug screening'}]},{title:'Drug screening tool',bodyText:ai,bibliography});assert.equal(cross.profile.foci.length,2);assert.deepEqual(cross.profile.evidenceStages,['computational']);
});
test('cells from mice and patient datasets do not imply animal experiments or clinical trials',()=>{
 const text='We used mouse-derived cells in vitro and analyzed patient data using a deep learning model. No clinical trial was performed and future clinical studies are needed.';
 const result=validateResearchExtraction({evidenceStages:[{value:'animal',quote:'We used mouse-derived cells in vitro'},{value:'in-vitro',quote:'We used mouse-derived cells in vitro'},{value:'clinical',quote:'No clinical trial was performed and future clinical studies are needed.'},{value:'computational',quote:'analyzed patient data using a deep learning model'}]},{title:'Drug prediction',bodyText:text,bibliography});assert.deepEqual(result.profile.evidenceStages,['in-vitro','computational']);
 const actual=validateResearchExtraction({evidenceStages:[{value:'animal',quote:'We treated mice in vivo and cultured RAW264.7 cells in vitro.'}]},material);assert.deepEqual(actual.profile.evidenceStages,['animal']);
});
test('completed surface plasmon resonance binding measurements support in-vitro evidence without inferring animal or clinical stages',()=>{
 const quote='AnewDesign identifies binders with single-digit-nanomolar affinities measured by surface plasmon resonance (SPR) in a representative nanobody discovery campaign.';
 const result=validateResearchExtraction({evidenceStages:[{value:'in-vitro',quote},{value:'animal',quote},{value:'clinical',quote}],clinicalPhase:{value:'II',quote}},{title:'Nanobody drug discovery',bodyText:quote,bibliography});
 assert.deepEqual(result.profile.evidenceStages,['in-vitro']);assert.equal(result.support['evidenceStages.in-vitro'],quote);assert.equal(result.profile.clinicalPhase,null);
 assert.equal(result.rejections['evidenceStages.animal'],'stage-not-supported');assert.equal(result.rejections['evidenceStages.clinical'],'stage-not-supported');
 const confirmed='Surface plasmon resonance confirmed nanomolar binding between the designed nanobody and target protein in a representative discovery campaign.';
 const positive=validateResearchExtraction({evidenceStages:[{value:'in-vitro',quote:confirmed}]},{title:'Nanobody drug discovery',bodyText:confirmed,bibliography});
 assert.deepEqual(positive.profile.evidenceStages,['in-vitro']);assert.equal(positive.support['evidenceStages.in-vitro'],confirmed);
});
test('planned, future-only, unperformed and abbreviation-only SPR do not add an experimental evidence stage',()=>{
 for(const quote of [
  'In future studies, binding affinities will be measured by surface plasmon resonance in a nanobody discovery campaign.',
  'We proposed that binding affinities be measured by surface plasmon resonance in a later validation campaign.',
  'Binding affinities were not measured by surface plasmon resonance; validation remains pending.',
  'Binding affinities have not yet been confirmed by surface plasmon resonance in a representative nanobody discovery campaign.',
  'Binding affinity remains to be confirmed by surface plasmon resonance in a representative nanobody discovery campaign.',
  'Binding affinity is awaiting validation and is to be determined by surface plasmon resonance in a representative discovery campaign.',
  'Binding affinities have not yet been assessed by surface plasmon resonance in a representative nanobody discovery campaign.',
  'Binding affinities have never been validated by surface plasmon resonance in a representative nanobody discovery campaign.',
  'The surface plasmon resonance assay has not yet been performed to evaluate nanobody binding in the representative discovery campaign.',
  'We measured binding affinities using SPR in a representative nanobody discovery campaign.',
 ]){
  const result=validateResearchExtraction({evidenceStages:[{value:'in-vitro',quote}]},{title:'Nanobody drug discovery',bodyText:'We developed an agentic engine for candidate discovery. '+quote,bibliography});
  assert.deepEqual(result.profile.evidenceStages,[],quote);assert.equal(result.support['evidenceStages.in-vitro'],undefined);assert.equal(result.rejections['evidenceStages.in-vitro'],'stage-not-supported');
 }
});
test('hyphenated deep-learning and rodent models retain genuine labels; medicinal quality-control has pharmacy relevance',()=>{
 const text='We developed a deep-learning-based algorithm to quantify spontaneous pain behaviours in mice. Rodent models of spontaneous pain reveal paw licking and flinching.';
 const q='We developed a deep-learning-based algorithm to quantify spontaneous pain behaviours in mice.';
 const result=validateResearchExtraction({foci:[{value:'ai-pharma',quote:q}],evidenceStages:[{value:'computational',quote:q},{value:'animal',quote:'Rodent models of spontaneous pain reveal paw licking and flinching.'}]},{title:'Pain measurement',bodyText:text,bibliography});assert.deepEqual(result.profile.foci,['ai-pharma']);assert.deepEqual(result.profile.evidenceStages,['computational','animal']);
 const herbal='Callicarpa nudiflora, a traditional Chinese medicine, was examined for phytochemical quality control. We compared the composition and metabolic profiles of different extracts.';
 const natural=validateResearchExtraction({foci:[{value:'tcm-natural-products',quote:'Callicarpa nudiflora, a traditional Chinese medicine'}]},{title:'Herbal quality control',bodyText:herbal,bibliography});assert.deepEqual(natural.profile.foci,['tcm-natural-products']);
});
test('implemented protein language models retain computational evidence without inferring it from a pLM abbreviation',()=>{
 const quote='We developed ESpma using protein language models and point-cloud features to distinguish biological interfaces from non-biological contacts.';
 const result=validateResearchExtraction({evidenceStages:[{value:'computational',quote}]},{title:'Protein interface identification',bodyText:quote,bibliography});
 assert.deepEqual(result.profile.evidenceStages,['computational']);assert.equal(result.support['evidenceStages.computational'],quote);
 const abbreviation='We developed an interface predictor using pLM features to distinguish biological from non-biological contacts.';
 const unknown=validateResearchExtraction({evidenceStages:[{value:'computational',quote:abbreviation}]},{title:'Protein interface identification',bodyText:abbreviation,bibliography});
 assert.deepEqual(unknown.profile.evidenceStages,[]);assert.equal(unknown.rejections['evidenceStages.computational'],'stage-not-supported');
});
test('review clinical evidence and publisher news preserve their own roles and cannot claim a clinical phase',()=>{
 const text='This review covers randomized phase II clinical trials and their limitations. It discusses drug development and evidence from multiple published studies.';
 const review=validateResearchExtraction({evidenceStages:[{value:'clinical',quote:'This review covers randomized phase II clinical trials'}],clinicalPhase:{value:'II',quote:'This review covers randomized phase II clinical trials'}},{title:'Clinical review',bodyText:text,bibliography:{...bibliography,publicationTypes:['Review']}});
 assert.deepEqual(review.profile.evidenceStages,['clinical']);assert.equal(review.profile.clinicalPhase,null);
 const news=baselineResearch({...material,bibliography:{...bibliography,publicationTypes:['News']}});assert.equal(news.origin,'secondary');assert.equal(news.materialKind,'publisher-summary');assert.equal(news.bibliography.doi,'10.1234/own');assert.equal(news.documentType,'news-policy');
 const brief=validateResearchExtraction({clinicalPhase:{value:'II',quote:'randomized phase II clinical trials'}},{title:'Publisher brief',bodyText:text,bibliography:{...bibliography,doi:'10.1234/brief-own',publicationTypes:['News In Brief']}});
 assert.equal(brief.profile.origin,'secondary');assert.equal(brief.profile.documentType,'news-policy');assert.equal(brief.profile.materialKind,'publisher-summary');assert.equal(brief.profile.bibliography.doi,'10.1234/brief-own');assert.equal(brief.profile.clinicalPhase,null);
 const trialInput={evidenceStages:[{value:'clinical',quote:'randomized phase II clinical trials'}],clinicalPhase:{value:'II',quote:'randomized phase II clinical trials'}};
 const background=validateResearchExtraction(trialInput,{title:'Clinical trial',bodyText:text,bibliography});
 assert.deepEqual(background.profile.evidenceStages,[]);assert.equal(background.profile.clinicalPhase,null);
 const clinical=validateResearchExtraction(trialInput,{title:'Clinical trial',bodyText:'We conducted randomized phase II clinical trials and assessed participant outcomes. We report efficacy and safety across all treatment groups.',bibliography});
 assert.equal(clinical.profile.clinicalPhase,'II');
});
test('reviewed completed trials support covered clinical evidence but neither future trials nor an original-study background do',()=>{
 const quote='However, confidence in the clinical evidence remains low because most studies were small, single-center trials with heterogeneous interventions and comparators.';
 const reviewMaterial={title:'Herbal treatment evidence review',bodyText:quote,bibliography:{...bibliography,publicationTypes:['Review']}};
 const review=validateResearchExtraction({evidenceStages:[{value:'clinical',quote}],clinicalPhase:{value:'II',quote}},reviewMaterial);
 assert.deepEqual(review.profile.evidenceStages,['clinical']);assert.equal(review.support['evidenceStages.clinical'],quote);assert.equal(review.profile.clinicalPhase,null);
 const background=validateResearchExtraction({evidenceStages:[{value:'clinical',quote}]},{...reviewMaterial,bibliography});
 assert.deepEqual(background.profile.evidenceStages,[]);assert.equal(background.rejections['evidenceStages.clinical'],'stage-not-supported');
 const future='Rigorous multicenter trials, standardized interventions, quantitative pharmacology, pharmacokinetic validation, and mechanism-linked clinical studies are required.';
 const pending=validateResearchExtraction({evidenceStages:[{value:'clinical',quote:future}]},{...reviewMaterial,bodyText:future});
 assert.deepEqual(pending.profile.evidenceStages,[]);assert.equal(pending.rejections['evidenceStages.clinical'],'stage-not-supported');
 for(const absent of [
  'The clinical evidence was absent because all studies were in animals, not trials, and no patient studies were available.',
  'The clinical evidence was unavailable because most studies were experiments in animals rather than trials in people.',
  'The clinical evidence was lacking because all studies were not trials and no patient studies were available.',
 ]){
  const unsupported=validateResearchExtraction({evidenceStages:[{value:'clinical',quote:absent}]},{...reviewMaterial,bodyText:absent});
  assert.deepEqual(unsupported.profile.evidenceStages,[],absent);assert.equal(unsupported.rejections['evidenceStages.clinical'],'stage-not-supported');
 }
});
test('a supported review type is established before covered evidence while publisher metadata keeps priority',()=>{
 const docQuote='This review summarizes completed studies of herbal interventions and their methodological limitations.';
 const quote='Confidence in the clinical evidence remains low because most studies were small, single-center trials with heterogeneous interventions.';
 const input={documentType:{value:'review',quote:docQuote},origin:{value:'primary',quote:docQuote},evidenceStages:[{value:'clinical',quote}],clinicalPhase:{value:'II',quote}};
 const review=validateResearchExtraction(input,{title:'Herbal intervention evidence',bodyText:docQuote+' '+quote,bibliography});
 assert.equal(review.profile.documentType,'review');assert.equal(review.profile.origin,'primary');assert.deepEqual(review.profile.evidenceStages,['clinical']);assert.equal(review.profile.clinicalPhase,null);
 const news=validateResearchExtraction(input,{title:'Publisher report about a review',bodyText:docQuote+' '+quote,bibliography:{...bibliography,publicationTypes:['Research Highlight']}});
 assert.equal(news.profile.documentType,'news-policy');assert.equal(news.profile.origin,'secondary');assert.deepEqual(news.profile.evidenceStages,[]);assert.equal(news.profile.clinicalPhase,null);assert.equal(news.rejections.documentType,'conflicts-with-source-metadata');
});
test('material fingerprints change with corrected abstracts or own metadata, without dependence on collection time',()=>{
 assert.equal(researchMaterialFingerprint(material),researchMaterialFingerprint({...material}));assert.notEqual(researchMaterialFingerprint(material),researchMaterialFingerprint({...material,bodyText:body+' Corrected result.'}));assert.notEqual(researchMaterialFingerprint(material),researchMaterialFingerprint({...material,bibliography:{...bibliography,doi:'10.1234/new'}}));
});
const source:SourceRow={id:'pmc-test',name:'PMC',kind:'json_list',tier:'T1_5',participation_mode:'editorial',first_party:false,interval_minutes:180,enabled:true,cursor:null,fail_count:0,config:{url:'https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=drug%20AND%20FIRST_PDATE%3A%5BNOW-7DAYS%20TO%20NOW%5D&sort_date=y',itemsPath:'resultList.result',titlePaths:['title'],urlTemplate:'https://europepmc.org/article/MED/{id}',summaryPaths:['abstractText'],summaryIsBody:true,publishedAtPath:'firstPublicationDate'}};
const page=(start:number,count=15,next:string|null='next',hitCount=100)=>({hitCount,nextCursorMark:next,resultList:{result:Array.from({length:count},(_,n)=>({id:String(start+n),title:`Drug ${start+n}`,abstractText:body,doi:`10.1234/${start+n}`,firstPublicationDate:'2026-10-02'}))}});
test('Europe PMC caps at three pages, moves sorting into the query and continues a fixed date window',async()=>{
 const original=structuredClone(source),requests:URL[]=[];
 const first=await fetchEuropePmc(original,{now:Date.parse('2026-10-02T12:00:00Z'),read:async url=>{const u=new URL(url);requests.push(u);return page(requests.length*15,15,'cursor'+requests.length);}});
 assert.equal(requests.length,3);assert.equal(first.candidates.length,45);assert.equal(original.cursor,null);assert.equal(first.cursor.windows[0]!.cursor,'cursor3');
 assert.ok(requests.every(u=>u.searchParams.get('query')!.includes('sort_date:y')&&!u.searchParams.has('sort_date')&&u.searchParams.get('pageSize')==='15'));
 const secondRequests:URL[]=[];
 const saved={...source,cursor:{initializedAt:'date',europePmc:first.cursor}};
 const second=await fetchEuropePmc(saved,{now:Date.parse('2026-10-03T12:00:00Z'),read:async url=>{const u=new URL(url);secondRequests.push(u);return page(secondRequests.length*15,15,'continued'+secondRequests.length);}});
 assert.equal(secondRequests[0]!.searchParams.get('cursorMark'),'*');assert.equal(secondRequests[1]!.searchParams.get('cursorMark'),'cursor3');assert.match(secondRequests[1]!.searchParams.get('query')!,/2026-09-25 TO 2026-10-02/);assert.equal(second.cursor.windows.length,2);assert.equal(saved.cursor.europePmc.windows[0]!.cursor,'cursor3');
});
test('Europe PMC rejects a multi-run cursor cycle without mistaking the newest page for the saved window',async()=>{
 const now=Date.parse('2026-10-02T12:00:00Z');
 let n=0;
 const first=await fetchEuropePmc(source,{now,read:async()=>page(++n*15,15,'private-token-'+n)});
 const saved={...source,cursor:{europePmc:first.cursor}};
 const before=JSON.stringify(saved.cursor);
 assert.ok(!before.includes('private-token-1'));
 const resumed=async(next:string)=>{
  let count=0;
  return fetchEuropePmc(saved,{now:now+86400000,read:async()=>{
   count++;
   if(count===1)return page(1,15,'private-token-1');
   return page(count*15,15,count===2?next:'private-token-5');
  }});
 };
 await assert.rejects(resumed('private-token-1'),/missing continuation cursor/);
 assert.equal(JSON.stringify(saved.cursor),before);
 const retry=await resumed('private-token-4');
 assert.equal(retry.cursor.windows[0]!.cursor,'private-token-5');
 assert.equal(retry.cursor.windows[0]!.read,75);
 assert.equal(retry.cursor.windows[1]!.read,0);
 assert.equal(JSON.stringify(saved.cursor),before);
});
test('pagination duplicates, empty tail, failures and source-query changes keep a safe resume position',async()=>{
 let count=0;
 const duplicate=await fetchEuropePmc(source,{now:Date.parse('2026-10-02'),read:async()=>{count++;return count<3?page(1,15,'cursor'+count,30):page(1,0,null,30);}});
 assert.equal(duplicate.candidates.length,15);assert.equal(duplicate.cursor.windows.length,0);assert.equal(duplicate.detail.duplicates,15);
 const pending=await fetchEuropePmc(source,{now:Date.parse('2026-10-02'),read:async()=>page(1,15,'cursor'+(++count))});
 const saved={...source,cursor:{europePmc:pending.cursor}},before=JSON.stringify(saved.cursor);count=0;
 await assert.rejects(fetchEuropePmc(saved,{now:Date.parse('2026-10-03'),read:async()=>{if(++count===2)throw new Error('temporary failure');return page(1,15,'latest');}}),/temporary failure/);assert.equal(JSON.stringify(saved.cursor),before);
 const changed={...saved,config:{...source.config,url:source.config.url.replace('query=drug','query=cancer')}};
 const urls:string[]=[];await fetchEuropePmc(changed,{now:Date.parse('2026-10-03'),read:async url=>{urls.push(url);return page(1,0,null,0);}});assert.equal(new URL(urls[0]!).searchParams.get('cursorMark'),'*');assert.ok(urls.every(u=>new URL(u).searchParams.get('query')!.startsWith('cancer')));
});

test('completed plural animal models and molecular dynamics simulations retain explicitly supported stages',()=>{
 const cases=[
  {value:'animal',quote:'In animal models, the therapeutic formulation achieved tumour suppression while reducing drug toxicity compared with the untreated controls.'},
  {value:'animal',quote:'In animal models, the therapeutic formulation achieved tumour suppression and reduced measured toxicity, effects that could inform further drug development.'},
  {value:'computational',quote:'Molecular dynamics simulations indicated stable binding between the drug candidate and its protein target under the evaluated conditions.'},
 ];
 for(const {value,quote} of cases){
  const result=validateResearchExtraction({evidenceStages:[{value,quote}]},{title:'Drug development study',bodyText:quote,bibliography});
  assert.deepEqual(result.profile.evidenceStages,[value]);assert.equal(result.support[`evidenceStages.${value}`],quote);
  assert.equal(result.rejections[`evidenceStages.${value}`],undefined);
 }
});
test('prospective, negated and unperformed plural stage phrases cannot turn plans or cultured cells into completed evidence',()=>{
 const cases=[
  {value:'animal',quote:'In future studies, animal models will be used to assess whether the therapeutic formulation reduces tumour growth.'},
  {value:'animal',quote:'No animal models were tested to assess whether the therapeutic formulation reduces tumour growth under the evaluated conditions.'},
  {value:'animal',quote:'Animal models have not yet been evaluated to assess the pharmacological effects of the therapeutic formulation.'},
  {value:'animal',quote:'Mouse-derived cells were tested in culture to inform future animal models of therapeutic response and drug toxicity.'},
  {value:'computational',quote:'Molecular dynamics simulations are planned to assess the stability of the drug candidate and its protein target.'},
  {value:'computational',quote:'Molecular dynamics simulations were not performed to assess the drug candidate and its binding to the target protein.'},
  {value:'computational',quote:'Molecular dynamics simulations remain to be performed to assess the drug candidate and its binding to the target protein.'},
  {value:'computational',quote:'Molecular dynamics simulations may indicate stable binding between the drug candidate and its protein target in future work.'},
 ];
 for(const {value,quote} of cases){
  const result=validateResearchExtraction({evidenceStages:[{value,quote}]},{title:'Drug development study',bodyText:quote,bibliography});
  assert.deepEqual(result.profile.evidenceStages,[],quote);assert.equal(result.support[`evidenceStages.${value}`],undefined);
  assert.equal(result.rejections[`evidenceStages.${value}`],'stage-not-supported');
 }
});
