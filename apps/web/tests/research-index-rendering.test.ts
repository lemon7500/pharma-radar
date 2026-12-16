import assert from "node:assert/strict";
import { after, test } from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { transformSync } from "rolldown/utils";
import type { ItemSummary, SiteItemDetail } from "@aihot/contracts/site";
import type { ResearchProfile } from "@aihot/contracts/research";
import { INDEX_CONTENT_SUMMARY } from "@aihot/contracts/site";

// Use the real TSX components in Node's renderer, without a browser, server or network calls.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
      const url = new URL(specifier, context.parentURL);
      if (!extname(url.pathname)) {
        for (const suffix of [".ts", ".tsx"]) {
          const candidate = new URL(url.href + suffix);
          if (existsSync(candidate)) return nextResolve(candidate.href, context);
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("file:") && url.endsWith(".tsx")) {
      const result = transformSync(fileURLToPath(url), readFileSync(new URL(url), "utf8"), { jsx: { runtime: "automatic" }, tsconfig: false });
      if (result.errors.length) throw new AggregateError(result.errors, "Could not render the TSX component");
      return { format: "module", source: result.code, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
after(() => hooks.deregister());

const { ResearchRecord, ResearchList } = await import("../app/features/research/ResearchRecord.tsx");
const { ResearchTimeline, timelineScope, updateDay } = await import("../app/features/research/ResearchTimeline.tsx");
const { ResearchDetail } = await import("../app/features/research/ResearchDetail.tsx");
const { FeedItem } = await import("../app/features/feed/FeedItem.tsx");

const days = { closed: new Set<string>(), toggle() {}, reveal() {} };
const research: ResearchProfile = {
  version: 1,
  bibliography: { doi: "10.1234/source-record", pmid: "12345678", authors: ["Source Author"], journal: "Source Journal", publishedDate: "2026-09-30", publicationTypes: ["Journal Article"], isPreprint: false },
  areas: ["translation"], foci: [], documentType: "original-research", evidenceStages: ["clinical"], clinicalPhase: "III", origin: "primary",
  basis: "fulltext", materialKind: "fulltext", status: "ready",
  claims: { object: "Old study object", question: "Old study question", methods: "Old study methods", results: "Old study results", limitations: "Old study limitations" },
};
const item: ItemSummary = {
  id: "source-index", revision: 1, contentStage: "index", title: "旧译标题", originalTitle: "Original source title",
  summary: "Old model summary", reason: "Old recommendation", research,
  source: { id: "source", name: "Source collection", kind: "rss", firstParty: true, iconUrl: null },
  links: { aihot: "https://example.org/items/source-index", original: "https://publisher.example/article" },
  publishedAt: null, discoveredAt: "2026-10-06T08:30:00Z", timelineAt: "2026-09-30T00:00:00Z",
  category: null, tags: [], score: 99, selected: true, channel: "news", story: null, x: null,
};
const detail: SiteItemDetail = {
  ...item, readingMode: "full", author: null, language: "en",
  body: { zh: "<p>Old translated body</p>", original: "<p>Old source body</p>", zhKind: "translation", complete: true },
  outline: [], relatedStories: [], indexable: true, markdownAvailable: true, group: null,
  hasTranslation: true, bodyLanguage: "zh",
};
const render = (element: ReactElement) => renderToStaticMarkup(createElement(MemoryRouter, null, element));

test("index records consistently show source metadata and the pending note across library, timeline and feed", () => {
  const views = [
    createElement(ResearchRecord, { item, variant: "editorial" }),
    createElement(ResearchList, { items: [item] }),
    createElement(ResearchTimeline, { days, items: [item], editorial: true }),
    createElement(FeedItem, { item, showTags: true }),
  ];
  for (const view of views) {
    const html = render(view);
    assert.ok(html.includes("Original source title"));
    assert.ok(html.includes("Source Journal"));
    assert.ok(html.includes("2026-09-30"));
    assert.ok(html.includes("导读整理中"));
    assert.ok(html.includes(INDEX_CONTENT_SUMMARY));
    assert.ok(html.includes('href="https://publisher.example/article"'));
    for (const stale of ["旧译标题", "Old model summary", "Old recommendation", "Old study", "精选", "临床", "基于已获取原文"]) {
      assert.ok(!html.includes(stale), `index view must omit ${stale}`);
    }
    assert.ok(!html.includes("08:30"), "arrival time is not rendered as the publication clock");
  }
});

test("index detail preserves bibliography even in summary-only mode and does not render an unfinished study note", () => {
  for (const readingMode of ["full", "summary-only"] as const) {
    const html = render(createElement(ResearchDetail, { item: { ...detail, readingMode } }));
    for (const value of ["Original source title", "Source Journal", "Source Author", "10.1234/source-record", "12345678", "2026-09-30", "导读整理中", INDEX_CONTENT_SUMMARY]) {
      assert.ok(html.includes(value), `index detail must preserve ${value}`);
    }
    assert.ok(html.includes('href="https://publisher.example/article"'));
    for (const unfinished of ["旧译标题", "Old study", "Old model summary", "Old recommendation", "Old translated body", "Old source body", "待核对的信息", "本篇导读的材料范围", "为什么值得读", "导出笔记", "临床 III", "基于已获取原文"]) {
      assert.ok(!html.includes(unfinished), `index detail must omit ${unfinished}`);
    }
  }
});

test("processed pending and insufficient research keep their own material scope, and older cards need no new fields", () => {
  for (const status of ["pending", "insufficient"] as const) {
    const profile: ResearchProfile = { ...research, status, basis: status === "insufficient" ? "title" : "abstract", materialKind: status === "insufficient" ? "title" : "paper-abstract", claims: { object: null, question: null, methods: null, results: null, limitations: null } };
    const html = render(createElement(ResearchDetail, { item: { ...detail, contentStage: "processed", research: profile, body: null } }));
    assert.ok(!html.includes("资料索引</h2>"));
    assert.ok(!html.includes(INDEX_CONTENT_SUMMARY));
    assert.ok(html.includes("本篇导读的材料范围"));
    assert.ok(html.includes(status === "insufficient" ? "暂不生成深入导读" : "导读尚未满足基本完整度"));
  }
  const { contentStage: _stage, originalTitle: _originalTitle, links: _links, ...oldCard } = item;
  const html = render(createElement(ResearchRecord, { item: { ...oldCard, title: "Saved older title", research: null } }));
  assert.ok(html.includes("Saved older title"));
  assert.ok(html.includes("研究结构待整理"));
  assert.ok(!html.includes(INDEX_CONTENT_SUMMARY));
});

function renderOverview(summary: string, overrides: Partial<ResearchProfile> = {}) {
  return render(createElement(ResearchDetail, { item: {
    ...detail, contentStage: "processed", summary, body: null, research: { ...research, ...overrides },
  } }));
}

test("a repeated overview stays accessible without hiding findings, limitations or navigation", () => {
  const summary = "Old study results\n   Old study limitations";
  const html = renderOverview(summary);
  assert.match(html, /<details class="research-abstract [^"]*"><summary[^>]*>阅读概要<\/summary>/);
  assert.ok(html.includes(`<p>${summary}</p></details>`));
  const outside = html.replace(/<details class="research-abstract [\s\S]*?<\/details>/, "");
  for (const key of ["results", "limitations"] as const) {
    assert.ok(outside.includes(`id="research-${key}"`));
    assert.ok(outside.includes(`href="#research-${key}"`));
    assert.ok(outside.includes(`<p>${research.claims[key]}</p>`));
  }
  assert.ok(outside.includes("Old recommendation"));
  assert.ok(outside.includes("导出笔记"));
});

test("a review can repeat its findings alone when limitations are absent", () => {
  const claims = { ...research.claims, limitations: null };
  const html = renderOverview("Old study results", { documentType: "review", clinicalPhase: null, claims });
  assert.match(html, /<details class="research-abstract /);
  assert.ok(html.includes('href="#research-results">综述要点</a>'));
  assert.ok(html.includes('id="research-missing"'));
  assert.ok(!html.includes('href="#research-limitations"'));
});

test("even small differences and separate editorial context keep the overview visible", () => {
  const claims = { ...research.claims, results: "结果 10%", limitations: "尚待确认" };
  for (const summary of ["结果 10%", "结果 11% 尚待确认", "结果 10% 尚待确认。", "结果 10% 已确认", "结果 10% 尚待确认 另有说明"]) {
    const html = renderOverview(summary, { claims });
    assert.ok(html.includes(`<section class="research-abstract"><h2>阅读概要</h2><p>${summary}</p>`));
  }
});

test("unfinished and empty overviews never create a disclosure", () => {
  for (const status of ["pending", "insufficient"] as const) {
    assert.ok(!renderOverview("Old study results Old study limitations", { status }).includes("阅读概要"));
  }
  assert.ok(!renderOverview("").includes("阅读概要"));
  assert.ok(renderOverview("Old study limitations", { claims: { ...research.claims, results: null } })
    .includes('<section class="research-abstract">'));
});

test("review results use the same label in the note, the reading navigation and missing information", () => {
  for (const results of ["Review findings", null]) {
    const profile: ResearchProfile = { ...research, documentType: "review", clinicalPhase: null, claims: { ...research.claims, results } };
    const html = render(createElement(ResearchDetail, { item: { ...detail, contentStage: "processed", research: profile, body: null } }));
    if (results) {
      assert.match(html, /<h2>综述要点<\/h2>/);
      assert.match(html, /href="#research-results">综述要点<\/a>/);
    } else {
      assert.match(html, /class="claim-missing">综述要点/);
      assert.ok(!html.includes('href="#research-results"'));
    }
  }
});

test("day disclosure follows the committed result page, not an in-page anchor", () => {
  const key = (path: string) => timelineScope(new URL(path, "https://reader.example"));
  for (const [from, to] of [
    ["/", "/?focus=ai-pharma"],
    ["/?from=2026-10-01", "/?from=2026-10-01&page=2"],
    ["/topics/ai-pharma", "/topics/ai-pharma/page/2"],
    ["/topics/ai-pharma", "/topics/ai-pharma?area=mechanisms"],
    ["/topics/ai-pharma", "/topics/tcm-natural-products"],
  ] as const) {
    assert.notEqual(key(from), key(to));
    assert.equal(key(to + "#day-2026-10-01"), key(to + "#day-unknown"));
  }
});

test("a date link reveals only its target, even if the reader collapsed the same day again", () => {
  const first = "2026-10-01", other = "unknown";
  const initial = { scope: "/", closed: new Set<string>() };
  const both = updateDay(updateDay(initial, first, "toggle"), other, "toggle");
  const visited = updateDay(both, first, "reveal");
  assert.deepEqual([...visited.closed], [other]);
  assert.equal(updateDay(visited, first, "reveal"), visited);
  assert.deepEqual(updateDay(updateDay(visited, first, "toggle"), first, "reveal"), visited);
  assert.deepEqual(updateDay(visited, other, "reveal"), initial);
  assert.deepEqual([...both.closed], [first, other]);
  assert.equal(initial.closed.size, 0);
});

test("dated and undated groups expose distinct focus targets and labelled disclosure buttons", () => {
  const html = render(createElement(ResearchTimeline, { days, items: [
    { ...item, publicationTime: { date: "2026-10-01", time: null, precision: "day" } },
    { ...item, id: "undated", publicationTime: { date: null, time: null, precision: "unknown" } },
  ] }));
  for (const [date, label] of [["2026-10-01", "2026年10月01日"], ["unknown", "发表时间待确认"]] as const) {
    const target = html.match(new RegExp('<section[^>]*id="day-' + date + '"[^>]*>'))?.[0] ?? "";
    assert.match(target, /tabindex="-1"/i);
    const toggle = html.match(new RegExp('<button[^>]*aria-controls="entries-' + date + '"[^>]*>'))?.[0] ?? "";
    assert.ok(toggle.includes('aria-label="收起' + label + '的资料"'));
    assert.match(toggle, /aria-expanded="true"/);
    assert.ok(html.includes('<div id="entries-' + date + '">'));
  }
});

test("validated publication clocks render on their own line while date-only and unknown entries never use arrival clocks", () => {
  const cases=[
    {date:"2026-10-01",time:"09:35",precision:"time" as const},
    {date:"2026-10-01",time:null,precision:"day" as const},
    {date:null,time:null,precision:"unknown" as const},
  ];
  for(const time of cases) {
    const html=render(createElement(ResearchTimeline,{days,items:[{...item,publicationTime:time}]}));
    if(time.time) assert.ok(html.includes('<small>09:35</small><small>发表</small>'));
    else assert.ok(!html.includes("09:35"));
    assert.ok(!html.includes("08:30"),"discovery clock must not enter publication display");
    if(time.date) assert.match(html,/[dD]ate[tT]ime="2026-10-01"[^>]*>10\/01<\/time>/);
    else assert.ok(html.includes("发表时间待确认"));
  }
});

test("stable reference links appear next to the source, prefer DOI, and keep PubMed available in citations", () => {
  const html = render(createElement(ResearchDetail, { item: detail }));
  const actions = html.match(/class="reading-actions reading-primary-actions">([\s\S]*?)<\/div>/)?.[1];
  assert.ok(actions);
  assert.ok(actions.includes('href="https://publisher.example/article"'));
  assert.ok(actions.includes('href="https://doi.org/10.1234/source-record" target="_blank" rel="noopener noreferrer"'));
  assert.ok(!actions.includes("PubMed"));
  assert.ok(html.includes('href="https://pubmed.ncbi.nlm.nih.gov/12345678/" target="_blank" rel="noopener noreferrer"'));
});

test("source alternatives handle missing identifiers, reserved DOI characters and duplicate originals", () => {
  function actions(doi: string | null, pmid: string | null, original = detail.links.original) {
    const profile = { ...research, bibliography: { ...research.bibliography, doi, pmid } };
    const html = render(createElement(ResearchDetail, { item: { ...detail, links: { ...detail.links, original }, research: profile } }));
    const block = html.match(/class="reading-actions reading-primary-actions">([\s\S]*?)<\/div>/)?.[1];
    assert.ok(block);
    return block;
  }
  assert.ok(actions(null, "12345678").includes("PubMed 记录"));
  assert.ok(actions("10.1234/abc?x#y", null).includes("https://doi.org/10.1234/abc%3Fx%23y"));
  assert.ok(actions("10.1234/abc", "12345678", "https://doi.org/10.1234/abc").includes("PubMed 记录"));
  for (const invalid of [null, "bad", "10.1234/../escape"]) {
    const block = actions(invalid, "not-a-pmid");
    assert.ok(!block.includes("pubmed.ncbi") && !block.includes("doi.org"));
  }
});

const { ReportPaper } = await import("../app/features/report/ReportPaper.tsx");
type Citation = import("@aihot/contracts/site").ReportCitation;
type Issue = import("@aihot/contracts/site").ReportDetail;
const citation: Citation = {
  itemId: "first", sourceId: null, title: "Study one", sourceName: "Journal", sourceIconUrl: null,
  sourceUrl: "https://journal.example/first", summary: "Summary", firstParty: true, publishedAt: null,
  role: null, storyPublicId: null, available: true,
};
const withdrawn: Citation = { ...citation, itemId: "withdrawn", sourceUrl: "", summary: null, title: "Old study", available: false };
function issue(overrides: Partial<Issue> = {}, index: import("@aihot/contracts/site").ReportNavigationEntry[] = []) {
  const report: Issue = {
    kind: "daily", key: "2026-12-12", title: "Test", revision: 1, generatedAt: "2026-12-12T00:00:00Z",
    windowStart: "2026-12-11T00:00:00Z", windowEnd: "2026-12-12T00:00:00Z",
    highlights: [], sections: [], flashes: [], stories: [], metrics: {}, readingMinutes: 1,
    lead: null, overview: null, cover: null, prev: null, next: null, ...overrides,
  };
  return render(createElement(ReportPaper, { report, index }));
}

test("empty issues link back to the library without promising nonexistent citations or history", () => {
  for (const html of [issue(), issue({kind: "weekly", key: "2026-W50"}), issue({kind: "monthly", key: "2026-12"})]) {
    assert.match(html, /本期没有入选内容/);
    assert.match(html, /href="\/all"/);
    assert.doesNotMatch(html, /href="#report-history"|每条均附原文/);
  }
});

test("the daily lead and its highlights skip withdrawn records while preserving their notice", () => {
  const html = issue({highlights: [withdrawn, citation], sections: [{ label: "Studies", summary: null, items: [withdrawn, citation] }]});
  assert.doesNotMatch(html, /href="(?:\/items\/withdrawn|#r-withdrawn|)"/);
  assert.match(html, /下架/);
  assert.match(html, /<h2[^>]*><a[^>]*href="\/items\/first"/);
  assert.equal(html.split('href="https://journal.example/first"').length - 1, 1);
});

test("flash links expose a verifiable source and never route readers to withdrawn items", () => {
  const html = issue({flashes: [citation, withdrawn]});
  assert.match(html, /href="https:\/\/journal\.example\/first"[^>]*rel="noopener noreferrer"/);
  assert.match(html, /href="\/items\/first"/);
  assert.doesNotMatch(html, /href="\/items\/withdrawn"/);
  assert.match(html, /下架/);
});

test("legacy citations without a usable source never point back to the issue itself", () => {
  for (const sourceUrl of ["", "/daily", "file:///missing", "https://", "  "]) {
    const flash = { ...citation, sourceUrl, itemId: null };
    const html = issue({ flashes: [flash], highlights: [flash], sections: [{label:"Legacy", summary:null, items:[flash]}] });
    assert.doesNotMatch(html, /href="(?:|file:[^"]*|\/daily|https:\/\/|\s+)"/);
    assert.match(html, /原文链接待核对/);
  }
});


test("a withdrawn-only issue links out without calling a withdrawn record the lead", () => {
  const html = issue({ highlights: [withdrawn], sections: [{ label: "Studies", summary: null, items: [withdrawn] }] });
  assert.match(html, /下架/);
  assert.match(html, /href="\/all"/);
  assert.doesNotMatch(html, /href="#r-withdrawn"|href="\/items\/withdrawn"|aria-label="头版"/);
});

test("standalone highlights and editorial summaries stay readable in older issues", () => {
  const html = issue({ kind: "weekly", key: "2026-W50", highlights: [citation] });
  assert.match(html, /href="\/items\/first"/);
  assert.match(html, /href="https:\/\/journal\.example\/first"/);
  assert.doesNotMatch(html, /没有入选内容|0 条研究进展/);
  const text = issue({ kind: "monthly", key: "2026-12", lead: { title: "Editor notes", leadParagraph: "Short overview" } });
  assert.match(text, /Short overview/);
  assert.match(text, /href="\/all"/);
  assert.doesNotMatch(text, /0 条研究进展/);
});

test("ambiguous URLs and credentials never become article or highlight destinations", () => {
  for (const sourceUrl of ["https:relative", "https://user@example.invalid/paper", "http:/paper"]) {
    const c = { ...citation, itemId: null, sourceUrl };
    const html = issue({ kind: "weekly", key: "2026-W50", highlights: [c], sections: [{label: "References", summary: null, items: [c]}] });
    assert.equal(html.includes(sourceUrl), false);
    assert.match(html, /原文链接待核对/);
  }
});

test("legacy same-title citations keep distinct originals while collapsing true repeats", () => {
  const first = { ...citation, itemId: null };
  const second = { ...first, sourceUrl: "https://other.example/same-title" };
  const html = issue({ sections: [{ label: "Notes", summary: null, items: [first, second, first] }] });
  for (const c of [first, second]) assert.equal(html.split('href="' + c.sourceUrl + '"').length - 1, 1);
});

test("empty briefs offer an earlier issue with a public item, keeping the requested edition", () => {
  for (const [kind, key, newer, withdrawn, prior, old] of [
    ["daily", "2026-12-12", "2026-12-13", "2026-12-11", "2026-11-30", "2026-10-30"],
    ["weekly", "2026-W50", "2026-W51", "2026-W49", "2026-W46", "2026-W45"],
    ["monthly", "2026-12", "2027-01", "2026-11", "2025-12", "2025-10"],
  ] as const) {
    const index = [
      { key: newer, hasPublicItems: true }, { key, hasPublicItems: true },
      { key: withdrawn, count: 9, title: "Essay", hasPublicItems: false },
      { key: prior, hasPublicItems: true }, { key: old, hasPublicItems: true },
    ];
    const html = issue({ kind, key, prev: withdrawn }, index);
    assert.match(html, /药学研究 · /);
    assert.match(html, /编制于 /);
    assert.match(html, /按[日周月]汇编/);
    assert.doesNotMatch(html, /人工智能 ·|每天 08:00|周一出刊|1 日出刊/);
    assert.match(html, /本期没有入选内容/);
    assert.match(html, /href="\/all"/);
    assert.ok(html.includes('href="/' + kind + '/' + withdrawn + '"'));
    assert.ok(html.includes('href="/' + kind + '/' + prior + '"') && html.includes("查看往期"));
    assert.match(html, new RegExp('href="/' + kind + '/' + prior + '"[^>]*>查看往期'));
    assert.doesNotMatch(issue({ kind, key }, index.slice(0, 3)), /查看往期/);
    assert.doesNotMatch(issue({ kind, key }, [{ key: prior, title: "Legacy", count: 1 }]), /查看往期/);
    assert.doesNotMatch(issue({ kind, key, flashes: [citation] }, index), /查看往期/);
  }
});
