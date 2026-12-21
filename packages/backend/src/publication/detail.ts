import { visibleStoryTitle } from "./story-scope.ts";
// Item detail and Markdown export, both behind the same visibility and licence rules.
import type { ItemDetail, SiteItemDetail, OutlineEntry, StoryRef } from "@aihot/contracts/site";
import TurndownService from "turndown";
import { sql } from "../db.ts";
import { proxyBodyImages } from "../media/imgproxy.ts";
import { textToHtml } from "../content/sanitize.ts";
import { ITEM_COLUMNS, ITEM_FROM, editorialSourceCondition, publicResearchScope, selectedCondition, toItemSummary, xView, type ItemRow } from "./items.ts";
import { itemUrl } from "./links.ts";
import { hasItemPage } from "./rules.ts";
import { SITE } from "@aihot/industry/site";
import { publicationLabel, mergedPublicationNotice } from "@aihot/contracts/publication-time";
import { publicPublicationTime } from "./time.ts";
import { researchBasisLabel, RESEARCH_CLAIMS, RESEARCH_AREAS, RESEARCH_FOCI, DOCUMENT_TYPES, EVIDENCE_STAGES, SOURCE_ORIGINS } from "@aihot/contracts/research";

interface DetailRow extends ItemRow {
  canonical_article_id: string | null;
  canonical_publication_date: string | null;
  body_html: string | null;
  body_text: string | null;
  body_status: string;
  tr_html: string | null;
  tr_complete: boolean | null;
}

export type DetailResult =
  | { kind: "found"; detail: ItemDetail; row: DetailRow }
  | { kind: "not_found" };

/** Adds stable ids to h2–h4 and returns the outline. */
function withOutline(html: string): { html: string; outline: OutlineEntry[] } {
  const outline: OutlineEntry[] = [];
  let n = 0;
  const out = html.replace(/<h([2-4])(?: id="sec-\d+")?>([\s\S]*?)<\/h\1>/gi, (_m, level: string, inner: string) => {
    n += 1;
    const id = `sec-${n}`;
    const text = inner.replace(/<[^>]+>/g, "").trim();
    if (text) outline.push({ id, text: text.slice(0, 80), level: Number(level) });
    return `<h${level} id="${id}">${inner}</h${level}>`;
  });
  return { html: out, outline };
}

async function loadRow(id: string, now = new Date()): Promise<DetailRow | null> {
  type Joined = Omit<DetailRow, "canonical_publication_date"> & {
    main_published_at: Date | null;
    main_day: string | null;
    main_source_time: unknown;
  };
  // A stored DOI pointer can outlive a correction, withdrawal or source change.
  // Only compare the two reader-visible records. Never use the main date as the old date.
  const [row] = await sql<Joined[]>`
    SELECT ${ITEM_COLUMNS}, main.article_id AS canonical_article_id, main.published_at AS main_published_at,
      main.day AS main_day, main.source_time AS main_source_time,
      a.body_html, a.body_text, a.body_status, tr.body_html AS tr_html, tr.complete AS tr_complete
    ${ITEM_FROM}
    LEFT JOIN LATERAL (
      SELECT cp.article_id, cp.published_at, cp.research->'bibliography'->>'publishedDate' AS day,
        ca.raw->'publicationTime' AS source_time
      FROM publications cp JOIN articles ca ON ca.id = cp.article_id
      JOIN sources cs ON cs.id = cp.source_id AND cs.participation_mode = 'editorial'
      WHERE cp.article_id = a.canonical_article_id AND ca.canonical_article_id IS NULL
        AND p.visibility = 'public' AND cp.visibility = 'public'
        AND nullif(p.research->'bibliography'->>'doi', '') = cp.research->'bibliography'->>'doi'
    ) main ON true
    WHERE p.article_id = ${id}`;
  if (!row) return null;
  const { main_published_at, main_day, main_source_time, ...detail } = row;
  const date = detail.canonical_article_id ? publicPublicationTime({
    published_at: main_published_at, publication_date: main_day, source_publication_time: main_source_time,
  }, now).date : null;
  return { ...detail, canonical_publication_date: date };
}

/**
 * Public detail (rules.hasItemPage): items the lists leave out (low relevance, merged duplicates, no
 * Chinese summary yet) keep a noindex page; withdrawn and hot_signal items are a 404.
 */
export async function loadItemDetail(id: string, now = new Date()): Promise<DetailResult> {
  const row = await loadRow(id, now);
  if (!row || !hasItemPage({ visibility: row.visibility, sourceMode: row.source_mode })) return { kind: "not_found" };

  const summary = toItemSummary(row, now);
  if (row.channel === "x") summary.x = xView(row, false, true);
  if (row.visibility === "summary-only") {
    const detail: ItemDetail = {
      ...summary,
      reason: null,
      research: null,
      tags: [],
      x: null,
      readingMode: "summary-only",
      author: null,
      language: row.language,
      body: null,
      outline: [],
      relatedStories: [],
      indexable: false,
      markdownAvailable: false,
      group: null,
    };
    return { kind: "found", detail, row };
  }

  const related = await sql<StoryRef[]>`
    SELECT DISTINCT st.public_id::text AS "publicId", ${visibleStoryTitle} AS title
    FROM fact_articles fa JOIN facts f ON f.id = fa.fact_id JOIN stories st ON st.id = f.story_id
    WHERE fa.article_id = ${id} AND fa.role <> 'mention' AND st.merged_into IS NULL
    LIMIT 6`;

  let body: ItemDetail["body"] = null;
  let outline: OutlineEntry[] = [];
  if (row.channel === "x" && row.source_site_fulltext !== false) {
    const text = String(row.x_post?.text ?? row.body_text ?? "");
    body = {
      zh: summary.x?.translation ? textToHtml(summary.x.translation) : null,
      original: text ? textToHtml(text) : null,
      zhKind: summary.x?.translation ? "translation" : null,
      complete: true,
    };
  } else if (!row.index_only && row.body_mode === "full" && row.body_html) {
    const isZh = row.language === "zh" || (/[一-鿿]/.test(row.body_text?.slice(0, 400) ?? "") && row.language !== "en");
    const original = proxyBodyImages(row.body_html);
    const zh = isZh ? original : row.tr_html ? proxyBodyImages(row.tr_html) : null;
    const primary = withOutline(zh ?? original);
    outline = primary.outline;
    body = {
      zh: zh ? primary.html : null,
      original: zh && !isZh ? withOutline(original).html : isZh ? null : primary.html,
      zhKind: isZh ? "original" : zh ? "translation" : null,
      complete: isZh ? true : row.tr_complete ?? false,
    };
  }

  let group: ItemDetail["group"] = null;
  if (row.fact_id) {
    const [g] = await sql<{ public_id: string; reports: number; sources: number }[]>`
      SELECT f.public_id, count(p.article_id) AS reports, count(DISTINCT p.source_id) AS sources
      FROM facts f JOIN publications p ON p.fact_id = f.id
      WHERE f.id = ${row.fact_id} AND p.visibility = 'public' AND ${editorialSourceCondition()} AND p.eligible AND (NOT p.selected OR p.visible_after <= ${now})
      GROUP BY f.public_id`;
    const [dev] = await sql<{ n: number }[]>`
      SELECT count(DISTINCT other.id) AS n FROM facts f
      JOIN facts other ON other.story_id = f.story_id AND other.id <> f.id
      JOIN publications p ON p.fact_id = other.id
      WHERE f.id = ${row.fact_id} AND f.story_id IS NOT NULL AND ${selectedCondition(now)}`;
    if (g) {
      group = {
        factId: g.public_id,
        story: summary.story,
        reportCount: Number(g.reports),
        additionalSourceCount: Math.max(0, Number(g.sources) - 1),
        developmentCount: Number(dev?.n ?? 0),
      };
    }
  }

  const detail: ItemDetail = {
    ...summary,
    canonicalId: row.canonical_article_id,
    ...(row.canonical_article_id && { canonicalPublicationDate: row.canonical_publication_date }),
    researchSources:(await sql<{name:string;url:string}[]>`SELECT DISTINCT s.name,coalesce(d.source_url,a.url) AS url
      FROM article_discoveries d JOIN sources s ON s.id=d.source_id JOIN articles a ON a.id=d.article_id
      WHERE d.article_id=${row.canonical_article_id || id} AND s.participation_mode='editorial' ORDER BY s.name`).filter(v=>/^https?:\/\//i.test(v.url)),
    readingMode: "full",
    author: row.author,
    language: row.language,
    body,
    outline,
    relatedStories: related,
    indexable: row.indexable,
    markdownAvailable: markdownAvailable(row),
    group,
  };
  return { kind: "found", detail, row };
}

/**
 * Same predicate for the export button and the export route: a public page with something to export
 * (a summary, the post, or a full-text body).
 */
export function markdownAvailable(row: {
  visibility: string; source_mode: string; summary: string | null; body_mode: string; body_html?: string | null; channel: string; x_post: Record<string, any> | null;
}): boolean {
  if (row.visibility !== "public" || !hasItemPage({ visibility: row.visibility, sourceMode: row.source_mode })) return false;
  return !!row.summary || (row.channel === "x" && !!row.x_post?.text) || (row.body_mode === "full" && !!row.body_html);
}

const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-" });

export async function exportMarkdown(id: string): Promise<{ filename: string; body: string } | null> {
  const now = new Date();
  const row = await loadRow(id, now);
  if (!row || !markdownAvailable(row)) return null;
  const lines: string[] = [];
  lines.push(`# ${row.title}`, "");
  if (row.original_title) lines.push(`> 原标题：${row.original_title}`, "");
  lines.push(`- 来源：${row.source_name}`);
  const time = publicPublicationTime(row, now);
  lines.push(`- ${row.canonical_article_id ? "旧入口记录的发表时间" : "发表时间"}：${publicationLabel(time)}`);
  lines.push(`- 本站收录时间：${row.discovered_at.toISOString()}`);
  lines.push(`- ${SITE.name}：${itemUrl(row.id)}`);
  lines.push(`- 原文：${row.url}`, "");
  if (row.canonical_article_id) {
    const notice = mergedPublicationNotice(time.date, row.canonical_publication_date);
    lines.push(`> ${notice}[查看主记录](${itemUrl(row.canonical_article_id)})`, "");
  }
  const r = publicResearchScope(row);
  if (r && row.channel !== "x") {
    const b = r.bibliography;
    lines.push("## 文献信息", "", `- 作者：${b.authors.join("；") || "待确认"}`, `- 期刊：${b.journal || row.source_name}`,
      `- DOI：${b.doi || "待确认"}`, `- ${row.canonical_article_id ? "旧入口发表日期" : "发表日期"}：${time.date || "待确认"}`,
      `- 同行评议：${b.isPreprint ? "预印本，尚未确认同行评议" : "以来源记录为准"}`,
      `- 文献类型：${DOCUMENT_TYPES.find(v => v.key === r.documentType)?.label || "待确认"}`,
      `- 来源属性：${SOURCE_ORIGINS.find(v => v.key === r.origin)?.label || "待确认"}`,
      `- 研究环节：${RESEARCH_AREAS.filter(v => r.areas.includes(v.key)).map(v => v.label).join("／") || "待确认"}`,
      `- 重点专题：${RESEARCH_FOCI.filter(v => r.foci.includes(v.key)).map(v => v.label).join("／") || "待确认"}`,
      `- ${r.documentType === "review" ? "涵盖的证据" : "证据阶段"}：${EVIDENCE_STAGES.filter(v => r.evidenceStages.includes(v.key)).map(v => v.label).join("／") || "待确认"}`,
      ...(!row.index_only && r.clinicalPhase && r.documentType === "original-research" && r.origin === "primary" && r.evidenceStages.includes("clinical")
        ? [`- 临床分期：${r.clinicalPhase} 期`] : []), "",
      "## 材料范围", "", researchBasisLabel(r), "",
      r.status === "ready" ? "根据已获取材料整理，请核对来源原文。" : "材料不足或研究结构待整理，暂不生成深入导读。", "");
    if (r.materialKind === "abstract-supplement") lines.push("已核对公开摘要与补充材料，尚未核对论文正文。补充材料中的实验信息不能替代完整的方法与结果。", "");
    for (const source of r.materialSources || []) lines.push(`- 已核对材料：[${source.label.replace(/[\\\[\]\r\n]/g, " ")}](<${source.url.replace(/[<>\r\n]/g, c => encodeURIComponent(c))}>)`);
    if (r.materialSources?.length) lines.push("");
    if (r.status === "ready" && row.summary) lines.push("## 阅读概要", "", row.summary, "");
    if (r.status === "ready" && row.reason) lines.push("## 为什么值得读", "", row.reason, "");
    if (row.index_only) lines.push("## 整理状态", "", "文献信息已收录，研究导读整理中。请先阅读来源原文。", "");
    else for (const c of RESEARCH_CLAIMS) lines.push(`## ${r.documentType === "review" && c.key === "results" ? "综述要点" : c.label}`, "", r.claims[c.key] || "此字段尚未形成有来源支持的导读内容，请结合原文核对。", "");
  } else {
    if (row.summary) lines.push("## 摘要", "", row.summary, "");
    if (row.selected && row.reason) lines.push("## 推荐理由", "", row.reason, "");
  }
  if (row.channel === "x" && row.x_post?.text) {
    lines.push("## 正文", "", String(row.x_post.text), "");
    if (row.zh_text) lines.push("## 中文译文", "", row.zh_text, "");
    const q = row.x_post.quoted as { handle?: string; text?: string; url?: string } | null | undefined;
    if (q?.text) lines.push(`## 引用 @${q.handle ?? ""}`, "", ...String(q.text).split("\n").map((l) => `> ${l}`), "", ...(q.url ? [q.url, ""] : []));
    if (q?.text && row.quoted_zh) lines.push("### 引用中文译文", "", ...row.quoted_zh.split("\n").map((l) => `> ${l}`), "");
  } else if (row.body_mode === "full" && row.body_html) {
    const isZh = row.language === "zh";
    if (!isZh && row.tr_html && row.tr_complete) lines.push("## 正文 · 中文译文", "", turndown.turndown(row.tr_html), "");
    lines.push(isZh ? "## 正文" : "## 正文 · 原文", "", turndown.turndown(row.body_html), "");
  }
  return { filename: `${SITE.mcpPrefix}-${row.id}.md`, body: lines.join("\n").replace(/\n{3,}/g, "\n\n") };
}

/** Site reading projection: default text remains SSR, a second language has its own readable URL. */
export function siteItemDetail(detail: ItemDetail, original = false): SiteItemDetail {
  const hasTranslation = !!detail.body?.zh && detail.body.zhKind === "translation" && !!detail.body.original;
  const bodyLanguage = original && detail.body?.original ? "original" : detail.body?.zh ? "zh" : "original";
  const selectedHtml = bodyLanguage === "zh" ? detail.body?.zh : detail.body?.original;
  const { text: _text, translation: _translation, ...x } = detail.x ?? {} as NonNullable<ItemDetail["x"]>;
  return { ...detail, x: detail.x ? x : null, hasTranslation, bodyLanguage,
    body: detail.body ? { ...detail.body, zh: bodyLanguage === "zh" ? detail.body.zh : null, original: bodyLanguage === "original" ? detail.body.original : null } : null,
    outline: selectedHtml ? withOutline(selectedHtml).outline : [],
  };
}
