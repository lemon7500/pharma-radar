import assert from "node:assert/strict";
import { test } from "node:test";
import { parseOverrideInput } from "@aihot/backend/admin/override-input";
import { normalizeBibliography, validateAdminResearch, validateResearchExtraction, validateStoredResearch } from "@aihot/backend/research/profile";
import { RESEARCH_CLAIMS } from "@aihot/contracts/research";

const quoted = { text: "Editorial note", quote: "An independently reviewed source." };
const stage = { value: "clinical", quote: "An independently reviewed source." };
const source = { label: "Publisher", url: "https://example.org/paper" };
const material = { kind: "fulltext", sources: [source], text: "Verified source material. ".repeat(6).trim() };
const bibliography = {
  doi: null, pmid: null, authors: ["A", "A"], journal: "Journal", publishedDate: "2026-11-24",
  publicationTypes: [], isPreprint: false,
};
const blank = { areas: [], foci: [], evidenceStages: [], documentType: null, origin: null,
  clinicalPhase: null, claims: Object.fromEntries(RESEARCH_CLAIMS.map(c => [c.key, null])) };
const bad = (fields: unknown, clear?: unknown) => assert.throws(
  () => parseOverrideInput(fields, clear),
  (e: Error & {statusCode?: number}) => e.statusCode === 400 && !e.message.includes("PRIVATE_MARKER"),
);

test("empty submissions require at least one explicit field or removal", () => {
  for (const fields of [undefined, null, [], {}, "", false, { title: undefined }]) bad(fields, []);
  for (const clear of ["", "title", [42], ["unknown"], ["researchSupport"], [""], {}]) bad({ title: "OK" }, clear);
  bad(null, null);
  assert.deepEqual(parseOverrideInput(null, ["title"]), {});
  assert.deepEqual(parseOverrideInput({ title: "OK" }, null), { title: "OK" });
  for (const clear of [["research"], ["researchMaterial"], ["researchBibliography"], ["selected", "title"]]) {
    assert.deepEqual(parseOverrideInput({}, clear), {});
    assert.deepEqual(parseOverrideInput(undefined, clear), {});
  }
  assert.deepEqual(parseOverrideInput({selected: false}, ["summary"]), {selected: false});
});

test("partial updates, false values, explicit clears and material rechecks keep their meaning", () => {
  const cases = [
    { selected: false, silent: false }, { tags: [] }, { title: "Edited" }, { relevance: "pass" },
    { researchBibliography: bibliography }, { researchMaterial: material }, { researchMaterial: null },
    { research: { claims: { results: quoted } } }, { research: { claims: { results: null } } },
    { research: { evidenceStages: [stage] } }, { research: { origin: null } },
    { research: { foci: [], claims: {} } }, { research: { areas: [] } },
    { research: { evidenceStages: [stage], claims: { methods: quoted, object: quoted } } },
    { research: blank, researchMaterial: material }, { research: blank, researchMaterial: null },
  ];
  for (const fields of cases) assert.deepEqual(parseOverrideInput(fields, undefined), fields);
});

test("research must be an intentional structured correction", () => {
  for (const research of [
    {}, null, [], false, "PRIVATE_MARKER", { clamis: { results: quoted } }, { claims: {} },
    { claims: null }, { claims: "PRIVATE_MARKER" }, { claims: [] }, { claims: { PRIVATE_MARKER: quoted } },
    { claims: { results: { text: "PRIVATE_MARKER" } } }, { claims: { object: { ...quoted, text: "   " } } },
    { claims: { object: { ...quoted, quote: 1 } } }, { claims: { question: { ...quoted, extra: "PRIVATE_MARKER" } } },
    { claims: { limitations: stage } }, { areas: null }, { evidenceStages: "clinical" },
    { foci: [null] }, { documentType: "review" }, { origin: { value: "primary" } },
    { clinicalPhase: { ...stage, quote: " " } }, { foci: [quoted] }, { areas: [{...stage, extra:true}] },
    { ...blank, bad: true }, { ...blank, claims: { ...blank.claims, unexpected: quoted } },
  ]) bad({ title: "Correction", research }, ["summary"]);
});

test("other field validation stays strict and never echoes private data", () => {
  bad({ title: "  " });
  bad({ PRIVATE_MARKER: true });
  bad({ researchSupport: { title: "PRIVATE_MARKER" } });
  bad({ researchMaterial: { ...material, sources: [{ ...source, url: "PRIVATE_MARKER" }] } });
  bad({ researchBibliography: { ...bibliography, authors: "PRIVATE_MARKER" } });
  bad({ selected: "false" });
  bad({}, ["PRIVATE_MARKER"]);
});

test("validation issues retain the field group without echoing a private key", () => {
  for (const group of ["fields", "clear"]) {
    assert.throws(() => group === "fields" ? parseOverrideInput({ PRIVATE_MARKER: 1 }, []) : parseOverrideInput({}, ["PRIVATE_MARKER"]),
      (e: Error & { issues: {path: string[]}[] }) => {
        assert.deepEqual(e.issues.map(issue => issue.path), [[group]]);
        return !JSON.stringify(e).includes("PRIVATE_MARKER");
      });
  }
});

test("each label can carry only one quotation and the extraction limit is explicit", () => {
  for (const key of ["areas", "foci", "evidenceStages"]) {
    bad({ research: { [key]: [stage, { ...stage, quote: "Another source excerpt" }] } });
    bad({ research: { [key]: Array.from({length: 9}, (_, i) => ({ ...stage, value: String(i) })) } });
  }
});

test("automatic metadata cannot substitute for a rejected editorial quotation", () => {
  const quote = "We report an original research article.";
  const paper = { title: "An example paper", bodyText: quote + " A description of the dataset and study design is provided here for context.",
    bibliography: normalizeBibliography({ ...bibliography, pmid: "12345", publicationTypes: ["Journal Article"] }) };
  const automatic = validateResearchExtraction(undefined, paper);
  const stored = validateStoredResearch(automatic.profile, {}, paper);
  for (const [key, value] of [["documentType", "original-research"], ["origin", "primary"]] as const) {
    assert.equal(automatic.profile[key], value);
    assert.equal(stored.profile[key], value);
    assert.equal(validateAdminResearch({ [key]: null }, paper).profile[key], value);
    assert.equal(validateAdminResearch({ [key]: { value, quote } }, paper).support[key], quote);
    for (const invalid of ["We report", "Not found in the source.", quote.repeat(15)]) {
      assert.throws(() => validateAdminResearch({ [key]: { value, quote: invalid } }, paper), { statusCode: 400 });
    }
    assert.throws(() => validateAdminResearch({ [key]: { value, quote } }, { ...paper, bodyText: null }), { statusCode: 400 });
  }
});
