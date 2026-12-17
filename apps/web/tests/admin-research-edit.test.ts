import { test } from "node:test";
import assert from "node:assert/strict";
import { researchChanges, type ResearchDraft } from "../app/features/admin/research-edit.ts";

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
