// Reports through the public read layer: website DTOs and the v1 shapes. Only real reports are
// listed; a missing date is a 404, never another day. Withdrawn citations are marked, not shown.
import type { ReportCitation, ReportDetail, ReportIndexEntry, ReportNavigationEntry, ReportKind } from "@aihot/contracts/site";
import { sql } from "../db.ts";
import { proxiedImage, proxiedImageSet } from "../media/imgproxy.ts";
import { dailyUrl, itemUrl, siteUrl } from "./links.ts";
import { SITE, withSubject } from "@aihot/industry/site";
import { RESEARCH_AREAS } from "@aihot/contracts/research";

export type { ReportKind };

interface ReportRow {
  kind: ReportKind;
  key: string;
  window_start: Date;
  window_end: Date;
  content: Record<string, any>;
  generated_at: Date;
  revision: number;
  origin: string;
}

interface Availability {
  available: boolean;
  firstParty: boolean;
  sourceId: string | null;
  sourceIcon: string | null;
  storyPublicId: string | null;
  publishedAt: Date | null;
  researchArea: string | null;
  category: string | null;
}

async function availability(r: ReportRow): Promise<Map<string, Availability>> {
  const out = new Map<string, Availability>();
  const ids = issueIds(r.content);
  if (ids.length === 0) return out;
  // Only generated reports copy the public title, summary and URL verbatim.
  // Compare each reference independently, including mixed legacy sections.
  // Editorial rewrites and imported history keep their own wording.
  const rows = await sql<{ id: string; title: string; summary: string | null; url: string; visibility: string; eligible: boolean; first_party: boolean; source_id: string; source_mode: string | null; icon_url: string | null; story_public_id: string | null; at: Date | null; research_area:string|null; category:string|null }[]>`
    SELECT p.article_id AS id, p.title, p.summary, p.url, p.visibility, p.eligible, p.first_party, p.source_id, s.participation_mode AS source_mode, s.icon_url, st.public_id::text AS story_public_id,
      coalesce(p.published_at, p.discovered_at) AS at, p.research->'areas'->>0 AS research_area, p.category
    FROM publications p LEFT JOIN sources s ON s.id = p.source_id LEFT JOIN stories st ON st.id = p.story_id
    WHERE p.article_id IN ${sql(ids)}`;
  for (const r of rows) {
    out.set(r.id, {
      available: r.visibility === "public" && r.eligible && r.source_mode === "editorial",
      firstParty: r.first_party,
      sourceId: r.source_id,
      sourceIcon: r.icon_url,
      storyPublicId: r.story_public_id,
      publishedAt: r.at,
      researchArea:r.research_area,category:r.category,
    });
  }
  if (r.origin === "model") {
    const current = new Map(rows.map(row => [row.id, row]));
    const check = (entry: Record<string, any>) => {
      const a = out.get(entry.itemId), p = current.get(entry.itemId);
      const original = entry.sourceUrl ?? entry.links?.original;
      if (a && p && ((entry.title != null && entry.title !== p.title) ||
        (entry.summary != null && entry.summary !== (p.summary ?? "")) ||
        (original != null && original !== p.url))) a.available = false;
    };
    for (const [group, refs] of [["sections", "items"], ["themes", "storyRefs"]] as const) {
      for (const section of reportEntries(r.content[group])) reportEntries(section[refs]).forEach(check);
    }
    reportEntries(r.content.flashes).forEach(check);
  }
  return out;
}

// Leads, headlines and overviews can paraphrase *any* citation, including a flash.
// Stored issues have no sentence-level provenance. Suppress the synthesis as a unit
// on a known restriction, keeping independent notes and legacy imports intact.
function publicIssue(content: Record<string, any>, restricted: boolean): Record<string, any> {
  return restricted ? { ...content, lead: null, headline: null, title: null, overview: null } : content;
}

// PostgreSQL's lax JSON paths also accept a singleton object in place of
// an array. Apply the same rule before checking and rendering old citations.
export function reportEntries(value: unknown): Record<string, any>[] {
  const entries = Array.isArray(value) ? value : [value];
  return entries.filter(entry => entry && typeof entry === "object" && !Array.isArray(entry));
}

// Historical issues can retain article IDs after an editor removes the entry.
// These IDs can suppress a synthesis, but never add a visible item or title.
function issueIds(content: Record<string, any>): string[] {
  const ids = new Set<string>();
  const add = (entry: Record<string, any>) => {
    if (typeof entry?.itemId === "string" && entry.itemId) ids.add(entry.itemId);
  };
  // Older issues can mix daily and periodic groups. Check both even when
  // only one is rendered. Keep this in sync with reportIndexRows.
  for (const [group, refs] of [["sections", "items"], ["themes", "storyRefs"]] as const) {
    for (const section of reportEntries(content[group])) reportEntries(section[refs]).forEach(add);
  }
  reportEntries(content.flashes).forEach(add);
  for (const list of [content.highlights, content.storyOrder]) {
    if (Array.isArray(list)) for (const id of list) if (typeof id === "string" && id) ids.add(id);
  }
  return [...ids];
}

/** The maintenance script must drop the synthesis before removing its last
 * evidence of a restricted item. Keep this pure so tests need no deletion. */
export function pruneReport(content: Record<string, any>, gone: Set<string>): Record<string, any> {
  let touched = false;
  const next = { ...content };
  const pruneEntries = (entries: unknown[], idsOnly = false) => entries.filter(entry => {
    const id = idsOnly ? entry : (entry as { itemId?: unknown } | null)?.itemId;
    if (typeof id !== "string" || !gone.has(id)) return true;
    touched = true;
    return false;
  });
  // Only these arrays hold raw article IDs. Ordinary text or other identifiers
  // can have exactly the same value and are not evidence of a citation.
  for (const field of ["highlights", "storyOrder"]) {
    if (Array.isArray(content[field])) next[field] = pruneEntries(content[field], true);
  }
  // Match the reader's singleton compatibility. Preserve the original shape
  // for unaffected entries, including non-citation metadata.
  const pruneRefs = (value: unknown) => {
    if (Array.isArray(value)) {
      const kept = pruneEntries(value);
      return kept.length === value.length ? value : kept;
    }
    return pruneEntries([value]).length ? value : [];
  };
  if ("flashes" in content) next.flashes = pruneRefs(content.flashes);
  for (const [group, entries] of [["sections", "items"], ["themes", "storyRefs"]] as const) {
    let changed = false;
    const pruneGroup = (section: Record<string, unknown>) => {
      const refs = section?.[entries];
      const kept = pruneRefs(refs);
      if (kept === refs) return section;
      changed = true;
      return { ...section, [entries]: kept, summary: null };
    };
    const groups = content[group];
    if (Array.isArray(groups)) next[group] = groups.map(pruneGroup);
    else if (groups && typeof groups === "object") next[group] = pruneGroup(groups);
    if (changed && next.metrics && typeof next.metrics === "object" && !Array.isArray(next.metrics)) {
      // Counts for the full candidate pool or incomplete legacy metadata
      // cannot be reconstructed from the remaining citations.
      const metrics = { ...next.metrics };
      const citations = reportEntries(next[group]).flatMap(g => reportEntries(g[entries]));
      const count = new Set(citations.map(ref => ref.itemId || ref)).size;
      if (group === "sections") {
        if ("totalEvents" in metrics) metrics.totalEvents = count;
        delete metrics.sourcesCount;
        delete metrics.modelsReleased;
        delete metrics.firstPartyEvents;
      } else {
        if ("totalStories" in metrics) metrics.totalStories = count;
        delete metrics.selectedCount;
      }
      next.metrics = metrics;
    }
  }
  return touched ? publicIssue(next, true) : content;
}

/** Only return each issue's display fields. A restricted flash can invalidate the
 * lead, but never counts as a section item or supplies the fallback headline.
 * An older imported reference with no publication can still supply its title. */
export async function reportIndexRows(kind: ReportKind, limit: number) {
  const rows = await sql<{
    key: string; generated_at: Date; has_public_items: boolean; item_count: number;
    lead: { title?: string; leadParagraph?: string } | null; headline: string | null;
    title: string | null; fallback_title: string | null;
  }[]>`
    WITH issues AS (
      SELECT kind, key, generated_at, content, origin FROM reports WHERE kind = ${kind} ORDER BY key DESC LIMIT ${limit}
    )
    SELECT key, generated_at, access.has_public_items, access.item_count, access.fallback_title,
      CASE WHEN NOT access.restricted THEN content->'lead' END AS lead,
      CASE WHEN NOT access.restricted THEN content->'headline' END AS headline,
      CASE WHEN NOT access.restricted THEN content->'title' END AS title
    FROM issues
    CROSS JOIN LATERAL (SELECT jsonb_path_query_array(content,
      CASE WHEN kind = 'daily' THEN '$.sections[*].items[*]'::jsonpath ELSE '$.themes[*].storyRefs[*]'::jsonpath END
    ) AS items,
      jsonb_path_query_array(content, '$.flashes[*]') AS flashes,
      (CASE WHEN jsonb_typeof(content->'highlights') = 'array' THEN content->'highlights' ELSE '[]'::jsonb END ||
       CASE WHEN jsonb_typeof(content->'storyOrder') = 'array' THEN content->'storyOrder' ELSE '[]'::jsonb END) AS extra_ids,
       CASE
         WHEN kind = 'daily' AND content ? 'themes' THEN jsonb_path_query_array(content, '$.themes[*].storyRefs[*]')
         WHEN kind <> 'daily' AND content ? 'sections' THEN jsonb_path_query_array(content, '$.sections[*].items[*]')
         ELSE '[]'::jsonb
       END AS extra_refs
      -- Keep this lateral projection per issue. Inlining repeats the JSON path for each citation.
      OFFSET 0
    ) refs
    CROSS JOIN LATERAL (
      SELECT coalesce(bool_or(in_citation AND readable), false) AS has_public_items,
        coalesce(bool_or(known AND readable IS NOT TRUE), false) AS restricted,
        -- Public index counts section slots. The detail and its metrics count unique stories.
        count(*)
          FILTER (WHERE in_section AND jsonb_typeof(item) = 'object')::int AS item_count,
        (array_agg(item->'title' ORDER BY ord) FILTER (WHERE in_section AND (NOT known OR readable)))[1] AS fallback_title
      FROM (
        SELECT ref.item, ord, ord <= jsonb_array_length(refs.items) AS in_section,
          ord <= jsonb_array_length(refs.items) + jsonb_array_length(refs.flashes) AS in_citation,
          p.article_id IS NOT NULL AS known,
          bool_and((p.visibility = 'public' AND p.eligible AND s.participation_mode = 'editorial'
            AND (issues.origin <> 'model' OR (
              (ref.item->>'title' IS NULL OR ref.item->>'title' = p.title)
              AND (ref.item->>'summary' IS NULL OR ref.item->>'summary' = coalesce(p.summary, ''))
              AND (coalesce(ref.item->>'sourceUrl', ref.item#>>'{links,original}') IS NULL
                OR coalesce(ref.item->>'sourceUrl', ref.item#>>'{links,original}') = p.url)
            ))) IS TRUE) OVER (PARTITION BY p.article_id) AS readable
        FROM jsonb_array_elements(refs.items || refs.flashes || refs.extra_refs || refs.extra_ids) WITH ORDINALITY AS ref(item, ord)
        LEFT JOIN publications p ON p.article_id = CASE
          WHEN ord <= jsonb_array_length(refs.items) + jsonb_array_length(refs.flashes) + jsonb_array_length(refs.extra_refs) THEN ref.item->>'itemId'
          WHEN jsonb_typeof(ref.item) = 'string' THEN nullif(ref.item #>> '{}', '')
        END
        LEFT JOIN sources s ON s.id = p.source_id
      ) citations
    ) access
    ORDER BY key DESC`;
  return rows.map(row => ({
    key: row.key,
    generatedAt: row.generated_at.toISOString(),
    count: row.item_count,
    hasPublicItems: row.has_public_items,
    title: (kind === "daily" ? (row.lead?.title ? String(row.lead.title) : null) : periodicHeadline(row)) ?? row.fallback_title,
    leadParagraph: row.lead?.leadParagraph ?? null,
  }));
}

/** A weekly or monthly's own headline; the composer's "<site> 周报 · 2026-W38" names the issue, not its news. */
function periodicHeadline(content: Record<string, any>): string | null {
  const text = String(content.headline ?? content.title ?? "");
  return text && !/^.+ [周月]报 · \d{4}-/.test(text) ? text : null;
}

function citationFrom(raw: Record<string, any>, avail: Map<string, Availability>): ReportCitation {
  const id = raw.itemId ?? null;
  const a = id ? avail.get(id) : undefined;
  // Items absent from this database (older than the imported window) stay cited as they were published.
  const available = id ? (a ? a.available : true) : true;
  if (!available) {
    // Keep the removal notice and citation position without the withdrawn text.
    return {
      itemId: id, title: "此条资料暂不可用", summary: null, sourceName: "", sourceUrl: "", sourceId: null, sourceIconUrl: null,
      firstParty: false, role: raw.role ?? null, storyPublicId: null, publishedAt: null, available: false,
    };
  }
  return {
    itemId: id,
    title: String(raw.title ?? ""),
    summary: raw.summary ?? null,
    sourceName: String(raw.sourceName ?? raw.source?.name ?? ""),
    sourceUrl: String(raw.sourceUrl ?? raw.links?.original ?? ""),
    sourceId: raw.sourceId ?? a?.sourceId ?? null,
    sourceIconUrl: a?.sourceIcon ? proxiedImage(a.sourceIcon, "avatar") : null,
    ...(a?.sourceIcon && proxiedImageSet(a.sourceIcon, "avatar") ? { sourceIconSrcSet: proxiedImageSet(a.sourceIcon, "avatar")! } : {}),
    firstParty: raw.firstParty ?? a?.firstParty ?? false,
    role: raw.role ?? null,
    storyPublicId: raw.storyPublicId ?? a?.storyPublicId ?? null,
    publishedAt: a?.publishedAt?.toISOString() ?? null,
    available,
  };
}

const bigrams = (text: string) => {
  const chars = [...text.toLowerCase().replace(/[\s\p{P}]/gu, "")];
  return new Set(chars.slice(1).map((ch, i) => chars[i] + ch));
};

/**
 * The item a daily's front page leads with. Without an editors' lead it is the first highlight (else
 * the first story), as the page sets it. The editors' lead is written about one of the items, so it is
 * the item whose title shares most of the lead's character pairs, if most of them are shared; a lead
 * that matches no item clearly has none.
 */
export function leadItemOf(leadTitle: string | undefined, highlights: ReportCitation[], all: ReportCitation[]): ReportCitation | undefined {
  if (!leadTitle) return highlights[0] ?? all[0];
  const want = bigrams(leadTitle);
  if (want.size === 0) return undefined;
  let best: { c: ReportCitation; share: number } | undefined;
  for (const c of all) {
    const have = bigrams(c.title);
    const share = [...want].filter((b) => have.has(b)).length / want.size;
    if (!best || share > best.share) best = { c, share };
  }
  return best && best.share >= 0.5 ? best.c : undefined;
}

/**
 * A picture for the front page's lead item: its own first sizeable image, else one from another public
 * report of the same event (first-hand first). Items shown as summaries only lend no pictures.
 */
async function leadCover(itemId: string): Promise<{ url: string; srcSet?: string; width: number | null; height: number | null } | null> {
  const [row] = await sql<{ m: { url: string; width?: number; height?: number } }[]>`
    SELECT img.m
    FROM publications p JOIN articles a ON a.id = p.article_id
    JOIN sources current_source ON current_source.id=p.source_id AND current_source.participation_mode='editorial' AND current_source.site_fulltext
    CROSS JOIN LATERAL (
      SELECT m FROM jsonb_array_elements(coalesce(a.media, '[]'::jsonb)) m
      WHERE m->>'kind' = 'image' AND coalesce((m->>'width')::numeric, 800) >= 480 LIMIT 1
    ) img
    WHERE (p.article_id = ${itemId} OR p.story_id = (SELECT story_id FROM publications WHERE article_id = ${itemId}))
      AND p.visibility = 'public' AND p.eligible AND p.body_mode <> 'summary'
    ORDER BY (p.article_id = ${itemId}) DESC, p.first_party DESC, coalesce(p.score, 0) DESC, p.article_id
    LIMIT 1`;
  if (!row) return null;
  const url = proxiedImage(row.m.url, "full");
  if (!url) return null;
  return { url, ...(proxiedImageSet(row.m.url, "hero") ? { srcSet: proxiedImageSet(row.m.url, "hero")! } : {}), width: typeof row.m.width === "number" ? row.m.width : null, height: typeof row.m.height === "number" ? row.m.height : null };
}

function readingMinutes(text: string): number {
  return Math.max(1, Math.round([...text].length / 450));
}

async function neighbors(kind: ReportKind, key: string): Promise<{ prev: string | null; next: string | null }> {
  const [row] = await sql<{ prev: string | null; next: string | null }[]>`
    SELECT (SELECT key FROM reports WHERE kind = ${kind} AND key < ${key} ORDER BY key DESC LIMIT 1) AS prev,
      (SELECT key FROM reports WHERE kind = ${kind} AND key > ${key} ORDER BY key ASC LIMIT 1) AS next`;
  return { prev: row?.prev ?? null, next: row?.next ?? null };
}

export async function loadReport(kind: ReportKind, key: string): Promise<ReportDetail | null> {
  const [r] = await sql<ReportRow[]>`SELECT kind, key, window_start, window_end, content, generated_at, revision, origin FROM reports WHERE kind = ${kind} AND key = ${key}`;
  if (!r) return null;
  const stored = r.content;
  const avail = await availability(r);
  const c = publicIssue(stored, [...avail.values()].some(a => !a.available));
  const cite = (raw: Record<string, any>) => citationFrom(raw, avail);

  const originalSections = kind === "daily"
    ? reportEntries(c.sections).map((s: any) => ({ label: String(s.label), summary: null, items: reportEntries(s.items).map(cite) }))
    : reportEntries(c.themes).map((t: any) => ({ label: String(t.heading), summary: t.summary ?? null, items: reportEntries(t.storyRefs).map(cite) }));
  const grouped = new Map<string,ReportCitation[]>();
  for (const section of originalSections) for (const item of section.items) {
    const a = item.itemId ? avail.get(item.itemId) : undefined;
    const label = RESEARCH_AREAS.find(v => v.key === a?.researchArea)?.label ?? (["regulation","industry"].includes(a?.category || "") ? "监管与产业资讯" : "研究环节待确认");
    const list = grouped.get(label) || [];
    if (!item.itemId || !list.some(v => v.itemId === item.itemId)) list.push(item);
    grouped.set(label,list);
  }
  const sections = [...RESEARCH_AREAS.map(v => v.label),"监管与产业资讯","研究环节待确认"].filter(label => grouped.has(label)).map(label => ({label,summary:null,items:grouped.get(label)!}));
  const labelled: Array<ReportCitation & { label: string }> = sections.flatMap((s: { label: string; items: ReportCitation[] }) => s.items.map((i) => ({ ...i, label: s.label })));
  // Weekly and monthly reports carry the editor's reading order across themes.
  const order: string[] = Array.isArray(c.storyOrder) ? c.storyOrder : [];
  const rank = new Map(order.map((id, i) => [id, i]));
  const stories = order.length
    ? [...labelled].sort((a, b) => (rank.get(a.itemId ?? "") ?? order.length) - (rank.get(b.itemId ?? "") ?? order.length))
    : labelled;
  const all: ReportCitation[] = labelled;
  const highlightIds: string[] = Array.isArray(c.highlights) ? c.highlights : [];
  const highlights = highlightIds.length
    ? highlightIds.map((id) => all.find((x: ReportCitation) => x.itemId === id)).filter((x): x is ReportCitation => !!x)
    : all.slice(0, 3);
  const text = [c.lead?.leadParagraph ?? "", c.overview ?? "", ...all.map((i: ReportCitation) => `${i.title}${i.summary ?? ""}`)].join("");
  // A weekly or monthly's picture comes from its first highlight and is captioned with that story.
  const leadItem = kind === "daily" ? leadItemOf(c.lead?.title, highlights, all) : (highlights[0] ?? all[0]);
  const [{ prev, next }, picture] = await Promise.all([neighbors(kind, key), leadItem?.itemId && leadItem.available ? leadCover(leadItem.itemId) : null]);
  const cover = picture && leadItem ? { ...picture, caption: kind === "daily" ? null : leadItem.title } : null;
  const headline = kind === "daily" ? null : periodicHeadline(c);
  const title = kind === "daily" ? `${withSubject("日报")} · ${key}` : String(c.title ?? (kind === "weekly" ? `${SITE.name} 周报 · ${key}` : `${SITE.name} 月报 · ${key}`));
  return {
    kind,
    key,
    title,
    windowStart: r.window_start.toISOString(),
    windowEnd: r.window_end.toISOString(),
    generatedAt: r.generated_at.toISOString(),
    revision: r.revision,
    lead: c.lead ?? (headline ? { title: headline, leadParagraph: String(c.overview ?? "") } : null),
    overview: c.overview ?? null,
    highlights,
    sections,
    stories,
    flashes: reportEntries(c.flashes).map(cite),
    cover,
    metrics: c.metrics ?? {},
    readingMinutes: readingMinutes(text),
    prev,
    next,
  };
}

// Recheck the projection on every request. A non-selected item can change
// eligibility without advancing the selected ledger or resetting local caches.
const INDEX_LIMIT = 400;

export async function listReports(kind: ReportKind, limit = INDEX_LIMIT): Promise<ReportIndexEntry[]> {
  const rows = await reportIndexRows(kind, Math.min(limit, INDEX_LIMIT));
  return rows.map(({ key, title, generatedAt, count, hasPublicItems }) => ({
    key, title, generatedAt, count,
    ...(hasPublicItems ? { hasPublicItems: true } : {}),
  }));
}

// ---------------------------------------------------------------------------
// v1
// ---------------------------------------------------------------------------

const attribution = (url: string) => ({ name: SITE.name, url });

export async function v1Dailies(limit: number) {
  const rows = await reportIndexRows("daily", Math.min(limit, INDEX_LIMIT));
  const items = rows.map((r) => {
    const url = dailyUrl(r.key);
    return {
      date: r.key,
      generatedAt: r.generatedAt,
      leadTitle: r.title,
      leadParagraph: r.leadParagraph,
      links: { aihot: url },
      attribution: attribution(url),
    };
  });
  return { schemaVersion: 1 as const, count: items.length, items };
}

export async function v1Daily(date: string | "latest") {
  const [r] = date === "latest"
    ? await sql<ReportRow[]>`SELECT kind, key, window_start, window_end, content, generated_at, revision, origin FROM reports WHERE kind = 'daily' ORDER BY key DESC LIMIT 1`
    : await sql<ReportRow[]>`SELECT kind, key, window_start, window_end, content, generated_at, revision, origin FROM reports WHERE kind = 'daily' AND key = ${date}`;
  if (!r) return null;
  const avail = await availability(r);
  const c = publicIssue(r.content, [...avail.values()].some(a => !a.available));
  const ok = (i: any) => !i.itemId || (avail.get(i.itemId)?.available ?? true);
  const links = (i: any) => ({ aihot: i.itemId ? itemUrl(i.itemId) : null, original: String(i.sourceUrl ?? i.links?.original ?? "") });
  const url = dailyUrl(r.key);
  return {
    schemaVersion: 1 as const,
    report: {
      date: r.key,
      generatedAt: r.generated_at.toISOString(),
      windowStart: r.window_start.toISOString(),
      windowEnd: r.window_end.toISOString(),
      links: { aihot: url },
      attribution: attribution(url),
      lead: c.lead ? { title: String(c.lead.title), leadParagraph: String(c.lead.leadParagraph) } : null,
      sections: reportEntries(c.sections).map((s: any) => ({
        label: String(s.label),
        items: reportEntries(s.items).filter(ok).map((i: any) => ({
          title: String(i.title),
          summary: String(i.summary ?? ""),
          source: { name: String(i.sourceName ?? "") },
          links: links(i),
          attribution: attribution(i.itemId ? itemUrl(i.itemId) : url),
        })),
      })),
      flashes: reportEntries(c.flashes).filter(ok).map((i: any) => ({
        title: String(i.title),
        source: { name: String(i.sourceName ?? "") },
        links: links(i),
        publishedAt: new Date(i.publishedAt ?? r.generated_at).toISOString(),
        attribution: attribution(i.itemId ? itemUrl(i.itemId) : url),
      })),
    },
  };
}

export { siteUrl };

export function reportNavigation(kind: ReportKind, index: ReportIndexEntry[], key: string): ReportNavigationEntry[] {
  const at = index.findIndex((e) => e.key === key);
  // An older deep link outside the index opens the most recent group by default.
  const openMonth = (at < 0 ? index[0]?.key : key)?.slice(0, 7);
  return index.map((entry, n) => ({ key: entry.key,
    ...(entry.hasPublicItems ? { hasPublicItems: true } : {}),
    ...(kind !== "daily" || entry.key.slice(0, 7) === openMonth || n < 3 || Math.abs(n - at) <= 1 ? { title: entry.title } : {}),
  }));
}

export async function loadReportNavigation(kind: ReportKind, key: string) {
  return reportNavigation(kind, await listReports(kind), key);
}

export async function loadReportMonth(kind: ReportKind, month: string) {
  return (await listReports(kind)).filter((e) => e.key.startsWith(month))
    .map(({ key, title, count, hasPublicItems }) => ({ key, title, count, hasPublicItems }));
}
