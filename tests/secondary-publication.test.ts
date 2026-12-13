import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { researchBasisLabel, type ResearchProfile } from "@aihot/contracts/research";
import { toFeedItemSummary, toItemSummary, type ItemRow } from "@aihot/backend/publication/items";
import { baselineResearch, normalizeBibliography } from "@aihot/backend/research/profile";

const today = new Date("2026-11-11T00:00:00Z");
const profile: ResearchProfile = {
  version: 1, bibliography: normalizeBibliography({}), origin: "secondary", documentType: "news-policy",
  status: "ready", basis: "abstract", materialKind: "paper-abstract", areas: [], foci: [], evidenceStages: [],
  clinicalPhase: null, claims: { object: "报道对象", question: null, methods: null, results: "报道要点", limitations: null },
};
const row: ItemRow = {
  id: "test-bulletin", revision: 1, title: "简讯", original_title: "News in brief", summary: "报道要点",
  reason: null, category: null, tags: [], score: null, selected: true, eligible: true, channel: "news",
  url: "https://www.nature.com/articles/d41573-026-00123-4", published_at: today, discovered_at: today,
  timeline_at: today, sort_at: today, first_party: false, visibility: "public", body_mode: "summary",
  syndicate: false, indexable: true, visible_after: today, backfill: false, fact_id: null, story_id: null,
  source_id: "rss-nature-drug-discovery", source_name: "Nature Reviews Drug Discovery", source_kind: "rss",
  source_mode: "editorial", source_icon: null, x_post: null, author: null, language: "en", story_public_id: null,
  story_title: null, zh_text: null, quoted_zh: null, research: profile,
};

test("a legacy NRDD bulletin projects the report scope to cards and detail without fabricating metadata", () => {
  for (const materialKind of ["paper-abstract", undefined] as const) {
    const original = { ...profile, materialKind };
    const input = { ...row, research: original };
    const before = structuredClone(input);
    for (const item of [toItemSummary(input), toFeedItemSummary(input)]) {
      assert.deepEqual(item.research, { ...before.research, materialKind: "publisher-summary" });
      assert.equal(researchBasisLabel(item.research!), "基于出版商报道与公开资料");
      assert.equal(item.links?.original, row.url);
      assert.equal(item.selected, true);
    }
    assert.deepEqual(input, before);
  }
});

test("explicit news metadata takes precedence over the default paper kind for secondary reports", () => {
  for (const publicationTypes of [["News"], ["News In Brief"], ["Research Highlight"], ["News and Views"], ["news & views"], ["News", "Research Highlight"]]) {
    const bibliography = normalizeBibliography({ doi: "10.1234/own", publicationTypes });
    const research = { ...profile, bibliography };
    const result = toItemSummary({ ...row, source_id: "other", url: "https://example.org/bulletin", research });
    assert.deepEqual(result.research, { ...research, materialKind: "publisher-summary" });
  }
});

test("mixed metadata never upgrades public material scope or changes the existing origin classifier", () => {
  for (const other of ["Preprint", "Clinical Trial", "Review", "Journal Article", "Unknown"]) {
    for (const publicationTypes of [["News", other], [other, "News In Brief"]]) {
      const bibliography = normalizeBibliography({ publicationTypes });
      const research = { ...profile, bibliography };
      assert.equal(baselineResearch({ title: "Item", bibliography }).origin, "secondary");
      assert.deepEqual(toItemSummary({ ...row, research }).research, research);
      assert.deepEqual(toFeedItemSummary({ ...row, research }).research, research);
    }
  }
});

test("X posts keep their existing scope even with explicit or legacy brief markers", () => {
  for (const publicationTypes of [[], ["News"]]) {
    const research = { ...profile, bibliography: normalizeBibliography({ publicationTypes }) };
    const input = { ...row, channel: "x" as const, research };
    assert.deepEqual(toItemSummary(input).research, research);
    assert.deepEqual(toFeedItemSummary(input).research, research);
  }
});

test("summary-only or withdrawn entries cannot expose research metadata in the public projection", () => {
  for (const visibility of ["summary-only", "withdrawn"]) {
    for (const status of ["ready", "pending", "insufficient"] as const) {
      const input = { ...row, visibility, research: { ...profile, status } };
      assert.equal(toItemSummary(input).research, null);
      assert.equal(toFeedItemSummary(input).research, null);
      assert.equal(toItemSummary(input).summary, row.summary);
    }
  }
});

test("secondary status, a title or a host alone cannot establish the NRDD fallback", () => {
  for (const patch of [
    { source_id: "other" }, { source_kind: "json_list" },
    { url: row.url.replace("d41573", "s41573") }, { url: row.url.replace("d41573", "d12345") },
    { url: row.url.replace("https:", "http:") }, { url: row.url + "?variant=preview" },
    { url: row.url.replace("www.nature.com", "www.nature.com.example.org") },
    { url: "https://example.org/news" }, { url: "https://www.nature.com/" },
  ] satisfies Partial<ItemRow>[]) assert.deepEqual(toItemSummary({ ...row, ...patch }).research, profile);
  for (const fields of [
    { doi: "10.1234/reported-study" }, { pmid: "123" }, { journal: "Other journal" },
    { authors: ["Other author"] }, { publishedDate: "2026-11-10" }, { isPreprint: true },
    { publicationTypes: ["Journal Article"] }, { publicationTypes: ["News Analysis"] },
  ]) {
    const research = { ...profile, bibliography: normalizeBibliography(fields) };
    assert.deepEqual(toItemSummary({ ...row, research }).research, research);
  }
});

test("explicit source scope, missing material and non-report research are preserved", () => {
  for (const patch of [
    { origin: "primary" }, { origin: "unknown" }, { documentType: "review" }, { documentType: "original-research" },
    { basis: "title" }, { basis: "insufficient" }, { basis: "fulltext" },
    { materialKind: "fulltext" }, { materialKind: "abstract-supplement" }, { materialKind: "publisher-summary" },
    { materialSources: [{ label: "编辑核对的材料", url: "https://example.org/checked" }] },
  ] satisfies Partial<ResearchProfile>[]) {
    const research = { ...profile, ...patch };
    assert.deepEqual(toItemSummary({ ...row, research }).research, research);
  }
  assert.equal(toItemSummary({ ...row, research: null }).research, null);
});

const ownDoi = "10.1038/d41573-026-00123-4";
const partialBrief = { ...profile, bibliography: normalizeBibliography({ doi: ownDoi, authors: ["Author"] }) };

test("an untyped NRDD secondary report with its own DOI is still publisher material", () => {
  for (const fields of [
    { doi: ownDoi },
    { doi: ownDoi, authors: ["Author"] },
    { doi: ownDoi, journal: "Nature Reviews Drug Discovery", publishedDate: "2026-11-11" },
  ]) {
    const research = { ...profile, bibliography: normalizeBibliography(fields) };
    const original = structuredClone(research);
    for (const convert of [toItemSummary, toFeedItemSummary]) {
      const result = convert({ ...row, research });
      assert.deepEqual(result.research, { ...original, materialKind: "publisher-summary" });
      assert.equal(researchBasisLabel(result.research!), "基于出版商报道与公开资料");
      assert.equal(result.links?.original, row.url);
    }
    assert.deepEqual(research, original);
  }
});

test("an untyped brief must agree with its exact DOI, journal and canonical source", () => {
  for (const fields of [
    { doi: ownDoi + "x" }, { doi: ownDoi.replace("4", "5") }, { doi: ownDoi.replace("10.1038", "10.1234") },
    { pmid: "123" }, { journal: "Another Journal" }, { isPreprint: true },
    { publicationTypes: ["Journal Article"] }, { publicationTypes: ["News", "Review"] },
  ]) {
    const research = { ...partialBrief, bibliography: normalizeBibliography({ ...partialBrief.bibliography, ...fields }) };
    assert.deepEqual(toItemSummary({ ...row, research }).research, research);
  }
  for (const patch of [
    { source_id: "other" }, { source_kind: "json_list" }, { channel: "x" },
    { url: row.url.replace("123", "124") }, { url: row.url + "?other" },
    { url: row.url.replace("d41573", "s41573") }, { url: row.url.replace("www.nature.com", "www.nature.com.example.org") },
  ] satisfies Partial<ItemRow>[]) {
    assert.deepEqual(toFeedItemSummary({ ...row, ...patch, research: partialBrief }).research, partialBrief);
  }
});

test("matching byline and DOI cannot supersede explicit scope or reading restrictions", () => {
  for (const patch of [
    { origin: "primary" }, { documentType: "review" }, { basis: "title" },
    { materialKind: "abstract-supplement" }, { materialKind: "fulltext" },
    { materialSources: [{ label: "已核对来源", url: "https://example.org/source" }] },
  ] satisfies Partial<ResearchProfile>[]) {
    const research = { ...partialBrief, ...patch };
    assert.deepEqual(toItemSummary({ ...row, research }).research, research);
  }
  for (const visibility of ["summary-only", "withdrawn"]) {
    assert.equal(toItemSummary({ ...row, visibility, research: partialBrief }).research, null);
  }
});
