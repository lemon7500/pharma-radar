import { visibleStoryTitle } from "./story-scope.ts";
// Public read layer, item level. Every exit (site API, v1, RSS, MCP, sitemap) reads
// items through these functions; visibility, release gate and body licences are applied here.
import type { CategoryKey, ChannelKey } from "@aihot/contracts/taxonomy";
import type { FeedItemSummary, ItemSummary, MediaView, SourceKind, XPostView } from "@aihot/contracts/site";
import { sql, type Db } from "../db.ts";
import { proxiedImage, proxiedImageSet } from "../media/imgproxy.ts";
import { displayTags } from "./rules.ts";
import type { ResearchProfile } from "@aihot/contracts/research";
import { publicPublicationTime } from "./time.ts";
import { bibliographyPresent, isPublisherBriefType } from "../research/profile.ts";

export interface ItemRow {
  source_publication_time?: unknown;
  index_only?: boolean;
  additional_source_count?: number;
  research?: ResearchProfile | null;
  id: string;
  revision: number;
  title: string;
  original_title: string | null;
  summary: string | null;
  reason: string | null;
  category: string | null;
  tags: string[];
  score: number | null;
  selected: boolean;
  eligible: boolean;
  channel: "news" | "x";
  url: string;
  published_at: Date | null;
  discovered_at: Date;
  timeline_at: Date;
  /** Reading-group anchor for a selected item (timeline_at otherwise). */
  sort_at: Date;
  first_party: boolean;
  visibility: string;
  body_mode: "full" | "summary";
  syndicate: boolean;
  indexable: boolean;
  visible_after: Date | null;
  backfill: boolean;
  fact_id: number | null;
  story_id: number | null;
  source_id: string;
  source_name: string;
  source_kind: SourceKind;
  /** Participation mode of the source now (editorial, hot_signal, isolated). */
  source_mode: string;
  /** Current source permission, also applied to X text and quoted posts. */
  source_site_fulltext?: boolean;
  source_icon: string | null;
  x_post: Record<string, any> | null;
  author: string | null;
  language: string | null;
  story_public_id: string | null;
  story_title: string | null;
  zh_text: string | null;
  /** Chinese translation of the post an X post quotes. */
  quoted_zh: string | null;
}

/** Columns every item listing selects. Internal judgement details never leave this layer. */
export const ITEM_COLUMNS = sql`
  (SELECT count(DISTINCT d.source_id)::int FROM article_discoveries d JOIN sources ds ON ds.id=d.source_id WHERE d.article_id=p.article_id AND d.source_id <> p.source_id AND ds.participation_mode='editorial') AS additional_source_count,
  p.research, p.index_only, a.raw->'publicationTime' AS source_publication_time,
  p.article_id AS id, p.revision, p.title, p.original_title, p.summary, p.reason, p.category, p.tags, p.score,
  p.selected, p.eligible, p.channel, p.url, p.published_at, p.discovered_at, p.timeline_at, p.sort_at, p.first_party, p.visibility,
  CASE WHEN s.site_fulltext THEN p.body_mode ELSE 'summary' END AS body_mode,
  (p.syndicate AND s.site_fulltext AND s.syndicate_fulltext) AS syndicate, p.indexable, p.visible_after, p.backfill, p.fact_id, p.story_id,
  s.id AS source_id, s.name AS source_name, s.kind AS source_kind, s.participation_mode AS source_mode, s.site_fulltext AS source_site_fulltext, s.icon_url AS source_icon,
  CASE WHEN s.site_fulltext THEN a.x_post END AS x_post, a.author, a.language,
  st.public_id::text AS story_public_id, ${visibleStoryTitle} AS story_title,
  CASE WHEN p.channel = 'x' AND s.site_fulltext THEN tr.body_text END AS zh_text,
  CASE WHEN s.site_fulltext THEN qt.text_zh END AS quoted_zh`;

/** Public API listings never render article bodies, X media or story metadata. */
export type ApiItemRow = Pick<ItemRow, "id" | "title" | "original_title" | "summary" | "source_name" | "url" | "published_at" | "discovered_at" | "category" | "score" | "selected" | "reason" | "source_publication_time"> & { publication_date?: string | null };
export const API_ITEM_COLUMNS = sql`
  p.article_id AS id, p.title, p.original_title, p.summary, s.name AS source_name, p.url,
  p.published_at, p.discovered_at, p.category, p.score, p.selected, p.reason,
  p.research->'bibliography'->>'publishedDate' AS publication_date, a.raw->'publicationTime' AS source_publication_time`;
export const API_ITEM_FROM = sql`FROM publications p JOIN sources s ON s.id = p.source_id LEFT JOIN articles a ON a.id = p.article_id`;

/** A translation of an older revision is left out: the original changed after it (the worker translates it again). */
export const ITEM_FROM = sql`
  FROM publications p
  JOIN sources s ON s.id = p.source_id AND s.participation_mode = 'editorial'
  JOIN articles a ON a.id = p.article_id
  LEFT JOIN stories st ON st.id = p.story_id AND st.merged_into IS NULL
  LEFT JOIN translations tr ON tr.article_id = p.article_id AND tr.lang = 'zh' AND tr.revision >= a.revision
  LEFT JOIN quote_translations qt ON p.channel = 'x' AND qt.tweet_id = substring(a.x_post->'quoted'->>'url' from '/status/([0-9]+)')`;

/** Source reductions take effect before the background projection/ledger republish runs. */
export function editorialSourceCondition() {
  return sql`EXISTS (SELECT 1 FROM sources current_source WHERE current_source.id = p.source_id AND current_source.participation_mode = 'editorial')`;
}

/** Listed items: public, and a selected item only after its release gate. */
export function listedCondition(now: Date) {
  // Promoting an already-public index does not remove it from the library while
  // its new selected release waits for grouping. Selected-only exits keep their gate.
  return sql`p.visibility = 'public' AND ${editorialSourceCondition()} AND (NOT p.selected OR p.visible_after <= ${now} OR p.first_public_at <= ${now})`;
}

/** Selected set as shown on the home timeline, v1 selected mode and RSS. */
export function selectedCondition(now: Date) {
  return sql`p.visibility = 'public' AND ${editorialSourceCondition()} AND p.selected AND p.visible_after <= ${now}`;
}

export function channelCondition(channel: ChannelKey | null | undefined) {
  if (!channel || channel === "all") return sql``;
  if (channel === "firstParty") return sql`AND p.first_party`;
  return sql`AND p.channel = ${channel}`;
}

export function categoryCondition(category: CategoryKey | null | undefined, v1 = false) {
  if (!category) return sql``;
  // v1 and RSS publish opinion as tip.
  if (v1 && category === "tip") return sql`AND p.category IN ('tip', 'opinion')`;
  return sql`AND p.category = ${category}`;
}

export function tagCondition(tag: string | null | undefined) {
  if (!tag) return sql``;
  return sql`AND p.tags @> ${[tag]}::text[]`;
}

export function topicCondition(topicTags: string[] | null | undefined) {
  if (!topicTags || topicTags.length === 0) return sql``;
  return sql`AND p.tags && ${topicTags}::text[]`;
}

function mediaView(m: Record<string, any>, mode: "card" | "thumb" | "full" = "thumb", responsive = false): MediaView | null {
  const url = proxiedImage(m.url, mode);
  if (!url) return null;
  return {
    kind: m.kind === "video" ? "video" : "image",
    url,
    ...(responsive && mode !== "full" ? { fullUrl: proxiedImage(m.url, "full")! } : {}),
    ...(responsive && proxiedImageSet(m.poster ?? m.url, mode === "full" ? "body" : "card") ? { srcSet: proxiedImageSet(m.poster ?? m.url, mode === "full" ? "body" : "card")! } : {}),
    width: typeof m.width === "number" ? m.width : null,
    height: typeof m.height === "number" ? m.height : null,
    alt: m.alt ?? null,
    poster: m.poster ? proxiedImage(m.poster, mode === "card" ? "card" : "thumb") : null,
  };
}

export function xView(row: Pick<ItemRow, "x_post" | "zh_text"> & Partial<Pick<ItemRow, "quoted_zh">>, compact = false, responsive = compact): XPostView | null {
  const x = row.x_post;
  if (!x) return null;
  const quoted = x.quoted && typeof x.quoted === "object"
    ? {
      authorName: String(x.quoted.authorName ?? ""), handle: String(x.quoted.handle ?? ""), text: String(x.quoted.text ?? ""), url: String(x.quoted.url ?? ""),
      translation: row.quoted_zh && row.quoted_zh.trim() !== String(x.quoted.text ?? "").trim() ? row.quoted_zh : null,
    }
    : null;
  const media = ((x.media ?? []) as Array<Record<string, any>>)
    .map((raw) => ({ raw, view: mediaView(raw, compact || !responsive ? "thumb" : "full", responsive) }))
    .filter((entry): entry is { raw: Record<string, any>; view: MediaView } => entry.view !== null);
  return {
    authorName: String(x.authorName ?? x.handle ?? ""),
    handle: String(x.handle ?? ""),
    avatarUrl: proxiedImage(x.avatarUrl, "avatar"),
    ...(responsive && proxiedImageSet(x.avatarUrl, "avatar") ? { avatarSrcSet: proxiedImageSet(x.avatarUrl, "avatar")! } : {}),
    text: String(x.text ?? ""),
    translation: row.zh_text && row.zh_text.trim() !== String(x.text ?? "").trim() ? row.zh_text : null,
    quoted,
    // A multi-image list grid is 112 CSS px wide; one image can be 240 px. Keep 3x pixels for both.
    // Detail retains full media for the lightbox; srcSet bounds the displayed image.
    media: media.map(({ raw, view }) => compact && media.length > 1 ? mediaView(raw, "card", responsive)! : view),
  };
}

/** Old projections defaulted to paper-abstract even for publisher briefs.
 * Preserve reviewed scope and never infer a DOI or the underlying study's contents. */
export function publicResearchScope(row: Pick<ItemRow, "source_id" | "source_kind" | "url" | "channel" | "visibility" | "research">): ResearchProfile | null {
  if (row.visibility !== "public" || !row.research) return null;
  const r = row.research;
  if (row.channel !== "news" || r.origin !== "secondary" || r.documentType !== "news-policy" || r.basis !== "abstract"
    || (r.materialKind != null && r.materialKind !== "paper-abstract") || r.materialSources?.length) return r;
  const b = r.bibliography;
  if (b?.isPreprint || !Array.isArray(b?.publicationTypes) || !Array.isArray(b.authors)) return r;
  // Classifying the origin may use one matching type. Replacing the scope requires unanimous metadata.
  const confirmedBrief = b.publicationTypes.length > 0 && b.publicationTypes.every(t => typeof t === "string" && isPublisherBriefType(t));
  // Some older reports carry the brief’s own DOI and byline but lack publication types.
  // A cited paper’s DOI must never qualify. Do not manufacture any missing bibliography.
  const briefId = !b.publicationTypes.length && row.source_id === "rss-nature-drug-discovery" && row.source_kind === "rss"
    ? /^https:\/\/www\.nature\.com\/articles\/(d41573-\d{3}-\d{5}-[0-9a-z])$/.exec(row.url)?.[1] : null;
  const legacyBrief = briefId && (!bibliographyPresent(b) || (b.doi === "10.1038/" + briefId
    && !b.pmid && (!b.journal || b.journal === "Nature Reviews Drug Discovery")));
  return confirmedBrief || legacyBrief ? { ...r, materialKind: "publisher-summary" } : r;
}

export function toItemSummary(row: ItemRow, now = new Date()): ItemSummary {
  const x = row.channel === "x" ? xView(row, true) : null;
  return {
    id: row.id,
    contentStage: row.index_only ? "index" : "processed",
    additionalSourceCount: Number(row.additional_source_count ?? 0),
    revision: row.revision,
    title: row.title,
    originalTitle: row.original_title,
    summary: row.summary,
    reason: row.selected ? row.reason : null,
    source: {
      id: row.source_id,
      name: row.source_name,
      kind: row.source_kind,
      firstParty: row.first_party,
      iconUrl: proxiedImage(row.source_icon, "avatar"),
      ...(proxiedImageSet(row.source_icon, "avatar") ? { iconSrcSet: proxiedImageSet(row.source_icon, "avatar")! } : {}),
    },
    links: { aihot: `/items/${row.id}`, original: row.url },
    publishedAt: row.published_at?.toISOString() ?? null,
    publicationTime: publicPublicationTime(row, now),
    discoveredAt: row.discovered_at.toISOString(),
    timelineAt: row.timeline_at.toISOString(),
    category: (row.category as CategoryKey | null) ?? null,
    research: publicResearchScope(row),
    tags: displayTags(row.tags),
    score: row.score === null ? null : Math.round(Number(row.score)),
    selected: row.selected,
    channel: row.channel,
    story: row.story_public_id ? { publicId: row.story_public_id, title: row.story_title ?? "" } : null,
    x,
  };
}

/** Project the shared public article into the exact fields a site card renders. */
export function toFeedItemSummary(row: ItemRow, now = new Date()): FeedItemSummary {
  const item = toItemSummary(row);
  const selected = item.selected && !!row.visible_after && row.visible_after <= now;
  return {
    id: item.id, title: item.title, originalTitle: item.originalTitle, links: item.links, contentStage: item.contentStage, summary: item.summary, reason: selected ? item.reason : null,
    source: { name: item.source.name, id: item.source.id, iconUrl: item.source.iconUrl, iconSrcSet: item.source.iconSrcSet }, publishedAt: item.publishedAt, timelineAt: item.timelineAt,
    publicationTime: item.publicationTime, discoveredAt: item.discoveredAt,
    additionalSourceCount: item.additionalSourceCount, story:item.story,
    category: item.category, tags: item.tags, score: item.score, selected, channel: item.channel,
    research: item.research ?? null,
    x: item.x ? {
      authorName: item.x.authorName, handle: item.x.handle, avatarUrl: item.x.avatarUrl,
      ...(item.x.avatarSrcSet ? { avatarSrcSet: item.x.avatarSrcSet } : {}), media: item.x.media,
      quoted: item.x.quoted ? { authorName: item.x.quoted.authorName, handle: item.x.quoted.handle, text: item.x.quoted.text, translation: item.x.quoted.translation } : null,
    } : null,
  };
}

export async function fetchItemsByIds(ids: string[], db: Db = sql): Promise<Map<string, ItemRow>> {
  if (ids.length === 0) return new Map();
  const rows = await db<ItemRow[]>`SELECT ${ITEM_COLUMNS} ${ITEM_FROM} WHERE p.article_id IN ${db(ids)}`;
  return new Map(rows.map((r) => [r.id, r]));
}
