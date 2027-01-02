import { test } from "node:test";
import assert from "node:assert/strict";
import { needsResearchRefresh, confirmsResearchSave, hasMaterialEdits, researchChanges, researchSubmission, summaryReviewMode, SummaryReviewError, type ResearchDraft } from "../app/features/admin/research-edit.ts";

const metadata = {
  publishedDate: "2026-12-10", doi: null, pmid: null, journal: "Journal",
  authors: ["Li X", "Li X"], publicationTypes: ["Article"], isPreprint: true,
};
const record = { areas: [], foci: [], evidenceStages: [], documentType:null, origin:null, clinicalPhase:null,
  claims: { object: { text: "A", quote: "source" }, question:null, methods:null, results:null, limitations:null } };
const structure = JSON.stringify(record, null, 2);
const material = { kind: "fulltext" as const, text: "private note", sources: JSON.stringify([{label:"Source",url:"https://example.org"}]) };
const initial: ResearchDraft = { metadata, structure, material };

test("author edits trim at submission without changing order, duplicates or the draft", () => {
  const authors = ["  Liu M ", "", "Liu M", "   ", " X Li", "王 明\r", ""];
  const draft = { ...initial, metadata: { ...metadata, authors } };
  const before = structuredClone(draft);
  assert.deepEqual(researchChanges(initial, draft), {
    researchBibliography: { ...metadata, authors: ["Liu M", "Liu M", "X Li", "王 明"] },
  });
  assert.deepEqual(draft, before);
});

test("extra empty lines do not pin a bibliography, but removing all names is an edit", () => {
  const draft = (authors: string[]) => ({ ...initial, metadata: { ...metadata, authors } });
  assert.deepEqual(researchChanges(initial, draft([" Li X", "", "Li X ", "\t"])), {});
  assert.deepEqual(researchChanges(initial, draft(["", " "])), { researchBibliography: draft([]).metadata });
  assert.deepEqual(researchChanges(draft([]), draft([""])), {});
});

test("editing other fields does not rewrite untouched author data", () => {
  const before = { ...initial, metadata: { ...metadata, authors: [" Li X "] } };
  assert.deepEqual(researchChanges(before, structuredClone(before)), {});
  const next = { ...before.metadata, journal: "New Journal" };
  assert.deepEqual(researchChanges(before, { ...before, metadata: next }), { researchBibliography: next });
});

test("correcting one bibliographic field never pins model research or submits private evidence", () => {
  for (const correction of [{publishedDate:"2026-11-24"}, {doi:"10.1234/test"}, {pmid:"123456"}, {authors:["X Li", "X Li"]}, {journal:null}]) {
    for (const draft of [initial, { ...initial, material:null }]) {
      const next = { ...metadata, ...correction };
      const fields = researchChanges(draft, { ...draft, metadata:next });
      assert.deepEqual(fields, { researchBibliography:next });
      assert.ok(!JSON.stringify(fields).includes(material.text));
    }
  }
});

test("restoring values and reformatting JSON do not create overrides", () => {
  assert.deepEqual(researchChanges(initial,structuredClone(initial)), {});
  assert.deepEqual(researchChanges(initial,{...initial,structure:JSON.stringify(JSON.parse(structure)),material:{...material,sources:"  "+material.sources}}), {});
});

test("research-only changes do not pin the bibliography or overwrite material", () => {
  const updated = { ...record, claims: { ...record.claims, object: null } };
  assert.deepEqual(researchChanges(initial,{...initial,structure:JSON.stringify(updated)}),{research:updated});
});

test("changed or removed evidence sends research for quotation checks even if text in the editor is identical", () => {
  for (const next of [null, {...material,kind:"abstract-supplement" as const}, {...material,text:"replacement"}]) {
    assert.deepEqual(researchChanges(initial,{...initial,material:next}),{
      research:JSON.parse(structure),researchMaterial:next && {...next,sources:JSON.parse(next.sources)},
    });
  }
  assert.deepEqual(researchChanges({...initial,material:null},initial),{
    research:JSON.parse(structure),researchMaterial:{...material,sources:JSON.parse(material.sources)},
  });
});

test("link-only updates leave automated research and unrelated fields alone", () => {
  const links = [{label:"New",url:"https://example.org/new"}];
  const next = {...material,sources:JSON.stringify(links)};
  assert.deepEqual(researchChanges(initial,{...initial,material:next}),{researchMaterial:{...material,sources:links}});
});

test("invalid edits cannot fall through to a partial bibliography update", () => {
  const change = {...initial,metadata:{...metadata,pmid:"123"}};
  for (const value of ["{", "[]", "null", "false", '"text"']) {
    assert.throws(()=>researchChanges(initial,{...change,structure:value}));
  }
  assert.throws(()=>researchChanges(initial,{...change,material:{...material,sources:"["}}));
});

test("an intentional combined edit retains all three changes", () => {
  const updated = {...record,areas:[{value:"discovery",quote:"verified"}]};
  const next = {metadata:{...metadata,doi:"10.1234/test"},structure:JSON.stringify(updated),material:null};
  assert.deepEqual(researchChanges(initial,next),{research:updated,researchMaterial:null,researchBibliography:next.metadata});
});

test("incomplete templates, misspelled keys and invalid quotes cannot erase a research record", () => {
  for (const value of [{}, {claims:"bad"}, {clamis:{}}, {...record,unknown:true}, {...record,claims:{}},
    {...record,areas:{}}, {...record,foci:[null]}, {...record,clinicalPhase:"I"}, {...record,origin:{value:"x",quote:" "}},
    {...record,claims:{...record.claims,results:{text:"claim"}}}, {...record,claims:{...record.claims,unknown:null}}]) {
    assert.throws(()=>researchChanges(initial,{...initial,structure:JSON.stringify(value)}));
  }
});

test("JSON key order changes alone cannot turn automated fields into manual edits", () => {
  const reordered = {...record,claims:{...record.claims,object:{quote:"source",text:"A"}}};
  const next = {...initial,structure:JSON.stringify(reordered),material:{...material,sources:'[{"url":"https://example.org","label":"Source"}]'}};
  assert.deepEqual(researchChanges(initial,next),{});
  const existing = {...initial,metadata:{...metadata,authors:["A","B"]}};
  const reorderedAuthors = {...existing.metadata,authors:["B","A"]};
  assert.deepEqual(researchChanges(existing,{...next,metadata:reorderedAuthors}),{researchBibliography:reorderedAuthors});
});

const custom = "原有人工概要";
const replacement = "更正范围后的人工概要";
const corrected = { ...initial, structure:JSON.stringify({ ...record, claims:{ ...record.claims,
  results:{ text:"准确率为60%至70%。", quote:"The review reports accuracy of 60 to 70 percent." } } }) };
const changes = researchChanges(initial,corrected);

test("the research panel requires an explicit decision for an existing independent summary", () => {
  assert.equal(summaryReviewMode(initial,corrected,custom),"review");
  assert.throws(() => researchSubmission(initial,corrected,custom,"",custom), /选择处理方式/);
  assert.deepEqual(researchSubmission(initial,corrected,custom,"keep",custom), {fields:changes});
  assert.deepEqual(researchSubmission(initial,corrected,custom,"derive",custom), {fields:changes,clear:["summary"]});
});

test("send a corrected public summary with the quoted results and no private material", () => {
  const body = researchSubmission(initial,corrected,custom,"replace"," "+replacement+" ");
  assert.deepEqual(body,{fields:{...changes,summary:replacement}});
  assert.ok(!JSON.stringify(body).includes(material.text));
  for (const s of ["", "  ", " "+custom, "x".repeat(2001)]) {
    assert.throws(() => researchSubmission(initial,corrected,custom,"replace",s),SummaryReviewError);
  }
  assert.equal(researchSubmission(initial,corrected,custom,"replace","x".repeat(2000)).fields.summary?.length,2000);
});

test("automatic summaries stay automatic, regardless of a previous dialog choice", () => {
  for (const s of ["", "  "]) {
    assert.equal(summaryReviewMode(initial,corrected,s),"none");
    assert.deepEqual(researchSubmission(initial,corrected,s,"replace",replacement),{fields:changes});
  }
});

test("preserve editorial text on metadata, link-only, formatting and no-op edits", () => {
  for (const draft of [initial,{ ...initial,structure:JSON.stringify(record) },
    { ...initial,metadata:{ ...metadata,journal:"Updated" } },
    { ...initial,material:{ ...material,sources:"[]" } }]) {
    assert.equal(summaryReviewMode(initial,draft,custom),"none");
    for (const choice of ["", "derive", "replace"] as const) {
      assert.deepEqual(researchSubmission(initial,draft,custom,choice,custom), {fields:researchChanges(initial,draft)});
    }
  }
});

test("new, changed and removed private evidence require withdrawal, never carry old conclusions", () => {
  for (const [old,draft] of [[initial,{ ...initial,material:null }],[{ ...initial,material:null },initial],
    [initial,{ ...initial,material:{ ...material,text:"different material" } }],
    [initial,{ ...initial,material:{ ...material,kind:"abstract-supplement" as const } }]] as const) {
    assert.equal(summaryReviewMode(old,draft,custom),"withdraw");
    for (const choice of ["","keep","replace"] as const) {
      assert.throws(() => researchSubmission(old,draft,custom,choice,choice==="replace" ? replacement : custom),/补核材料已改变/);
    }
    assert.deepEqual(researchSubmission(old,draft,custom,"derive",custom),{fields:researchChanges(old,draft),clear:["summary"]});
  }
});

test("an invalid research draft cannot publish a partial summary or clear the earlier one", () => {
  const malformed={...initial,structure:"{"};
  assert.equal(summaryReviewMode(initial,malformed,custom),"none");
  for (const action of ["derive","replace"] as const) {
    assert.throws(()=>researchSubmission(initial,malformed,custom,action,replacement),SyntaxError);
  }
});

test("a partially written summary cannot silently disappear when the structure is reverted or the choice changes", () => {
  const book = { ...initial,metadata:{...metadata,journal:"Revised journal"} };
  for (const choice of ["","derive","keep","replace"] as const) {
    assert.throws(() => researchSubmission(initial,book,custom,choice,replacement),/未提交/);
    assert.throws(() => researchSubmission(initial,initial,custom,choice,""),/未提交/);
    if (choice!=="replace") assert.throws(() => researchSubmission(initial,corrected,custom,choice,replacement),/未提交/);
  }
  assert.throws(() => researchSubmission(initial,{...initial,material:null},custom,"derive",replacement),/未提交/);
  assert.deepEqual(researchSubmission(initial,book,custom,"",custom),{fields:{researchBibliography:book.metadata}});
});

test("reject accidentally pasted private material and quoted source text in a replacement summary", () => {
  for (const copied of [material.text, "公开说明 "+material.text, "The review reports accuracy of 60 to 70 percent."]) {
    assert.throws(() => researchSubmission(initial,corrected,custom,"replace",copied),/材料原文/);
  }
});


test("review old and new facet, document and claim quotes even when the quote is removed", () => {
  const quote="This excerpt is for internal verification only.";
  const item={ value:"example",quote };
  for (const field of ["areas","foci","evidenceStages","origin","documentType","clinicalPhase","claims"]) {
    const pair = field === "claims" ? {...record.claims,object:{text:"A",quote}}
      : ["areas","foci","evidenceStages"].includes(field) ? [item] : item;
    const extra = {...initial,structure:JSON.stringify({...record,[field]:pair})};
    for (const [a,b] of [[extra,corrected],[corrected,extra]]) {
      assert.throws(()=>researchSubmission(a,b,custom,"replace","公开稿 "+quote.replace(" is ","\n is ")),/材料原文/);
      assert.equal(researchSubmission(a,b,custom,"replace",replacement).fields.summary,replacement);
    }
  }
});

test("automatically obtained material is compared locally and never added to a request", () => {
  const source="Original source text unavailable for republication.";
  const a={...initial,material:null},b={...corrected,material:null};
  assert.throws(()=>researchSubmission(a,b,custom,"replace",source,source),/材料原文/);
  assert.deepEqual(researchSubmission(a,b,custom,"replace",replacement,source),{fields:{...changes,summary:replacement}});
});

test("keep meaningful suffixes and apply the API limit to the submitted summary", () => {
  const submit = (text: string) => researchSubmission(initial, corrected, custom, "replace", text);
  for (const size of [1999, 2000]) {
    const text = "研".repeat(size - 4) + "仅限动物";
    assert.equal(submit(" " + text + " ").fields.summary, text);
  }
  assert.throws(() => submit("研".repeat(1997) + "仅限动物"), /概要超过 2000/);
  assert.throws(() => submit("a".repeat(1999) + "🧪"), /概要超过 2000/);
  assert.equal(submit("a".repeat(1998) + "🧪").fields.summary?.length, 2000);
});

test("reject overlong source material even without a manual summary", () => {
  const submit = (text:string) => researchSubmission(initial, { ...initial, material:{ ...material, text } }, "", "", "");
  const text = "a".repeat(249996) + "仅限动物";
  assert.deepEqual(submit(text).fields.researchMaterial, { ...material, text, sources:JSON.parse(material.sources) });
  assert.throws(() => submit(text + " "), /补核材料超过 250000/);
});

test("only a publication receipt for this article confirms an edit", () => {
  const ack = {articleId:"a", changed:true, selected:false, reduced:false, visibility:"public", ledger:null};
  for (const visibility of ["public","summary-only","withdrawn"]) {
    assert.equal(confirmsResearchSave({...ack,visibility},"a"),true);
  }
  for (const value of [null, {}, [], {...ack,error:"invalid"}, {...ack,changed:null}, {...ack,ledger:true},
    {...ack,articleId:"b"}, {...ack,visibility:"pending"}]) assert.equal(confirmsResearchSave(value,"a"),false);
});

test("protect unsaved material and unfinished source lists before hiding a new supplement", () => {
  const empty = { kind:"abstract-supplement" as const, text:"", sources:"[]" };
  assert.equal(hasMaterialEdits(null,empty),false);
  assert.equal(hasMaterialEdits(null,{ ...empty, text:"new text" }),true);
  assert.equal(hasMaterialEdits(null,{ ...empty, sources:"[{" }),true);
  assert.equal(hasMaterialEdits(null,{ ...empty, kind:"publisher-summary" }),true);
});

test("distinguish unchanged saved material from clearing or editing the original", () => {
  assert.equal(hasMaterialEdits(material,{ ...material }),false);
  assert.equal(hasMaterialEdits(material,{ ...material, text:"" }),true);
  assert.equal(hasMaterialEdits(material,{ ...material, text:material.text+" " }),true);
  assert.equal(hasMaterialEdits(material,{ ...material, sources:"[]" }),true);
});

test("a first edit does not require a preexisting override", () => {
  assert.equal(needsResearchRefresh(null, undefined), false);
  assert.equal(needsResearchRefresh(null, 4), false);
});

test("a saved research edit requires a newer override before reopening", () => {
  assert.equal(needsResearchRefresh(0, 0), true);
  assert.equal(needsResearchRefresh(0, 1), false);
  assert.equal(needsResearchRefresh(4, 3), true);
  assert.equal(needsResearchRefresh(4, 4), true);
  assert.equal(needsResearchRefresh(4, 5), false);
  assert.equal(needsResearchRefresh(4, 9), false);
});

test("missing and malformed versions cannot confirm the research refresh", () => {
  for (const value of [undefined, null, "5", true, 4.2, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(needsResearchRefresh(4, value), true);
  }
});
