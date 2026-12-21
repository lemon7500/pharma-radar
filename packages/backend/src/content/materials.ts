// The single entrance for new material from every channel (collectors, external reports, imports).
// It owns identity, revisions and the timeline rule, so no entrance can bypass them.
import { sql, type Db } from "../db.ts";
import { newArticleId, sha256 } from "../lib/ids.ts";
import { identityKeyForUrl } from "../lib/url.ts";
import { collapseWhitespace } from "../lib/text.ts";
import type { Bibliography } from "@aihot/contracts/research";
import { normalizeBibliography, bibliographyPresent } from "../research/profile.ts";
import { beijingDate } from "@aihot/contracts/time";
import { storedSourcePublicationTime } from "../editorial/publication-time.ts";

export interface MediaItem {
  kind: "image" | "video";
  url: string;
  width?: number | null;
  height?: number | null;
  alt?: string | null;
  poster?: string | null;
}

export interface XPostData {
  tweetId: string;
  authorName: string;
  handle: string;
  avatarUrl?: string | null;
  text: string;
  quoted?: { authorName: string; handle: string; text: string; url: string; media?: MediaItem[] } | null;
  media?: MediaItem[];
  lang?: string | null;
  replyTo?: string | null;
}

export interface MaterialInput {
  bibliography?: Bibliography | null;
  /** Transient confirmation from the MED row that owns the date, never from a merged field. */
  confirmedPmcDay?: boolean;
  sourceId: string;
  url: string;
  title: string;
  identityKey?: string;
  author?: string | null;
  language?: string | null;
  publishedAt?: Date | null;
  sourceUpdatedAt?: Date | null;
  excerpt?: string | null;
  bodyHtml?: string | null;
  bodyText?: string | null;
  bodyStatus?: "pending" | "ok" | "unconfirmed" | "none";
  media?: MediaItem[];
  xPost?: XPostData | null;
  raw?: unknown;
  via: "fetch" | "ingest" | "import";
  discoveredAt?: Date;
  /** Explicit backfill: first import of a new source, or a report flagged as backfill. */
  backfill?: string | null;
  /** Keep an existing id when importing history. */
  id?: string;
}

export interface MaterialResult {
  articleId: string;
  created: boolean;
  revised: boolean;
  backfill: boolean;
  /** Refresh the public record even when the text has not changed. */
  bibliographyChanged?: true;
  bibliographyConflict?: true;
}

// Material first discovered more than this long after its source time is archived by source time,
// stays out of "today" and is never pushed. Must not be wider than the 72 h the v1 contract states.
export const STALE_ON_DISCOVERY_MS = 48 * 3600 * 1000;
// Source times more than an hour in the future are not trusted.
export const FUTURE_TOLERANCE_MS = 3600 * 1000;

export interface TimelineDecision {
  publishedAt: Date | null;
  timelineAt: Date;
  backfill: boolean;
  backfillReason: string | null;
}

/** The one timeline rule shared by every entrance. */
export function decideTimeline(claimed: Date | null | undefined, discoveredAt: Date, explicitBackfill?: string | null): TimelineDecision {
  let publishedAt: Date | null = claimed && Number.isFinite(claimed.getTime()) ? claimed : null;
  if (publishedAt && publishedAt.getTime() > discoveredAt.getTime() + FUTURE_TOLERANCE_MS) publishedAt = null;
  let backfillReason: string | null = null;
  if (explicitBackfill) backfillReason = explicitBackfill;
  else if (publishedAt && discoveredAt.getTime() - publishedAt.getTime() > STALE_ON_DISCOVERY_MS) backfillReason = "stale-on-discovery";
  const backfill = backfillReason !== null;
  const timelineAt = backfill && publishedAt ? publishedAt : discoveredAt;
  return { publishedAt, timelineAt, backfill, backfillReason };
}

/**
 * History rather than news: a backfill (a new source's first import, stale on discovery, flagged by
 * a report) whose source time is unknown or was already past the stale threshold when found. It is
 * archived and analysed like anything else, but waits behind live work and founds no event and adds
 * no heat (it stays out of the event graph). A new source's post from this morning is news.
 */
export function isHistorical(a: { backfill: boolean; published_at: Date | null; discovered_at: Date }): boolean {
  return a.backfill && (!a.published_at || a.discovered_at.getTime() - a.published_at.getTime() > STALE_ON_DISCOVERY_MS);
}

/** Identity of stored content: the revision changes exactly when this does. */
export function contentHash(c: { title: string; bodyText?: string | null; excerpt?: string | null }): string {
  return sha256([collapseWhitespace(c.title), collapseWhitespace(c.bodyText ?? ""), collapseWhitespace(c.excerpt ?? "")].join("\u0001"));
}

const LOST = "\uFFFD";

/**
 * Whether two renderings of a text differ only where a character was lost in transit: a U+FFFD (a run
 * of them, from an older decode) on either side stands for any one character. Some feeds garble a
 * few characters at random on every load, so no two loads of its articles are the same text.
 */
function sameBarringLoss(a: string | null | undefined, b: string | null | undefined): boolean {
  const chars = (s: string | null | undefined) => Array.from(collapseWhitespace(s ?? "").replace(/\uFFFD+/g, LOST));
  const x = chars(a);
  const y = chars(b);
  return x.length === y.length && x.every((c, i) => c === y[i] || c === LOST || y[i] === LOST);
}

export function identityKeyFor(m: MaterialInput): string {
  if (m.identityKey) return m.identityKey;
  if (m.xPost?.tweetId) return `x:${m.xPost.tweetId}`;
  const fromUrl = identityKeyForUrl(m.url);
  if (fromUrl) return fromUrl;
  return `src:${m.sourceId}:${sha256(m.url + "\u0001" + m.title).slice(0, 32)}`;
}

/**
 * Stores material. Existing identities get a discovery record, and a new revision only when the
 * stored content really changes. Concurrent reports of the same material are serialised on the row,
 * so every change gets its own revision number. Returns whether processing is needed.
 */
export async function upsertMaterial(m: MaterialInput, db: Db = sql, options: { europePmc?: "complete" | "partial" } = {}): Promise<MaterialResult> {
  const run = (tx: Db) => upsertIn(tx, m, options.europePmc);
  return "begin" in db ? (db as typeof sql).begin(run) : run(db);
}

async function upsertIn(db: Db, m: MaterialInput, pmc?: "complete" | "partial"): Promise<MaterialResult> {
  const insertOnly = pmc === "partial";
  let identityKey = identityKeyFor(m);
  const bibliography = normalizeBibliography(m.bibliography);
  const hasBibliography = bibliographyPresent(bibliography) || bibliography.isPreprint === true || bibliography.publicationTypes.length > 0;
  let conflict = false;
  // An old fixed MED template may have only a link number. Use it to
  // detect contradictions, never as metadata or permission to merge.
  const medLink = pmc ? /^https:\/\/europepmc\.org\/article\/MED\/([1-9]\d{0,11})$/.exec(m.url)?.[1] : undefined;
  const guardPmid = bibliography.pmid ?? medLink;
  // Full listings and timeout recovery share a lock even when both URLs
  // and DOIs differ. Use the same lock order (PMID, URL, DOI) in both paths.
  // Each PMC candidate has its own READ COMMITTED transaction. A separate
  // query after the lock sees the prior writer's commit.
  if (pmc && guardPmid) {
    await db`SELECT pg_advisory_xact_lock(hashtext('research-pmid'), hashtext(${guardPmid}))`;
  }
  // A PMC record initially keyed by DOI can be returned later without it. Match
  // its exact owning URL before considering another DOI or inserting a new row.
  if (m.bibliography && !m.identityKey) {
    await db`SELECT pg_advisory_xact_lock(hashtext(${"research-url:" + m.url}))`;
    const owners = await db<{ identity_key: string }[]>`SELECT identity_key FROM articles
      WHERE url = ${m.url} ORDER BY (source_id = ${m.sourceId}) DESC, discovered_at, id LIMIT 2`;
    if (owners[0]) identityKey = owners[0].identity_key;
    conflict = owners.length > 1;
  }
  if (bibliography.doi) {
    await db`SELECT pg_advisory_xact_lock(hashtext(${'research-doi:' + bibliography.doi}))`;
    const doiKey = `doi:${bibliography.doi}`;
    // An editor can add an identifier to a URL-only index before its MED
    // mirror arrives. Keep raw identifiers as conflict guards as well.
    const matches = await db<{ identity_key: string }[]>`SELECT a.identity_key FROM articles a
      LEFT JOIN editorial_overrides o ON o.article_id = a.id
      WHERE a.identity_key IN (${identityKey}, ${doiKey}) OR a.bibliography->>'doi' = ${bibliography.doi}
        OR o.fields->'researchBibliography'->>'doi' = ${bibliography.doi}
      ORDER BY (a.identity_key = ${identityKey}) DESC, a.discovered_at, a.id LIMIT 2`;
    // Never attach a newly reported DOI to a second article or silently merge
    // old links when the URL and the DOI already identify different records.
    conflict ||= matches.length > 1;
    identityKey = matches[0]?.identity_key ?? doiKey;
  }
  const contradicts = (prior: Bibliography) =>
    conflict || (prior.pmid && guardPmid && prior.pmid !== guardPmid)
      || (prior.doi && bibliography.doi && prior.doi !== bibliography.doi)
      || (bibliography.doi && identityKey.startsWith("doi:") && identityKey !== "doi:" + bibliography.doi);
  // A PMID is a conflict guard, never permission to merge unrelated DOIs.
  // Conflicting legacy rows keep their own IDs and links pending review.
  if (pmc && guardPmid) {
    const owners = await db<{ id: string; backfill: boolean; identity_key: string; bibliography: Bibliography | null; edited: Bibliography | null }[]>
      `SELECT a.id, a.backfill, a.identity_key, a.bibliography, o.fields->'researchBibliography' AS edited
      FROM articles a LEFT JOIN editorial_overrides o ON o.article_id = a.id
      WHERE a.bibliography->>'pmid' = ${guardPmid}
        OR o.fields->'researchBibliography'->>'pmid' = ${guardPmid}
        OR a.url = ${"https://europepmc.org/article/MED/" + guardPmid} LIMIT 2`;
    const owner = owners[0];
    if (owner) {
      const unchanged = { articleId: owner.id, created: false, revised: false, backfill: owner.backfill };
      if (owners.length > 1 || owner.identity_key !== identityKey) return { ...unchanged, bibliographyConflict: true };
      if (insertOnly) {
        // An ordinary replay stays silent, but a contradictory DOI still belongs in the fetch audit.
        return contradicts(normalizeBibliography(owner.bibliography)) || contradicts(normalizeBibliography(owner.edited))
          ? { ...unchanged, bibliographyConflict: true } : unchanged;
      }
    }
  }
  const discoveredAt = m.discoveredAt ?? new Date();
  const title = collapseWhitespace(m.title).slice(0, 1000) || m.url;

  const rawRecord = m.raw && typeof m.raw === "object" ? m.raw as Record<string, unknown> : null;
  // Only the locked replay below may mint an index-date correction.
  let initialRaw = m.raw;
  const trustedMed = pmc === "complete" && m.via === "fetch" && !!medLink && medLink === bibliography.pmid;
  if (rawRecord && (Object.hasOwn(rawRecord, "pmcIndexCorrection") || Object.hasOwn(rawRecord, "pmcDayConflict")
      || Object.hasOwn(rawRecord, "pmcIssueMonth"))) {
    const { pmcIndexCorrection: _untrusted, pmcDayConflict, pmcIssueMonth, ...rest } = rawRecord;
    initialRaw = trustedMed && !m.publishedAt && !bibliography.publishedDate
      ? { ...rest, ...(pmcDayConflict === true ? { pmcDayConflict: true } : {}),
          ...(pmcIssueMonth === true ? { pmcIssueMonth: true } : {}) } : rest;
  }
  // A verified calendar day is stored at UTC midnight, up to eight hours ahead of Beijing dawn.
  // Keep the ordinary future tolerance for clocks and claims without matching day evidence.
  const sourceDay = storedSourcePublicationTime(rawRecord?.publicationTime, m.publishedAt);
  const sameDay = sourceDay?.precision === "day" && sourceDay.date === beijingDate(discoveredAt)
    && sourceDay.at === sourceDay.date + "T00:00:00.000Z";
  const t = decideTimeline(m.publishedAt, discoveredAt, m.backfill);
  if (sameDay && !t.publishedAt) t.publishedAt = m.publishedAt!;
  const newId = m.id ?? newArticleId();
  const hash = contentHash({ title, bodyText: m.bodyText, excerpt: m.excerpt });
  const [inserted] = await db<{ id: string }[]>`
    INSERT INTO articles (id, source_id, identity_key, url, title, author, language, published_at, published_at_claim,
      discovered_at, source_updated_at, timeline_at, backfill, backfill_reason, revision, content_hash, excerpt,
      body_text, body_html, body_status, media, x_post, raw, bibliography)
    VALUES (${newId}, ${m.sourceId}, ${identityKey}, ${m.url}, ${title}, ${m.author ?? null}, ${m.language ?? null},
      ${t.publishedAt}, ${m.publishedAt ?? null}, ${discoveredAt}, ${m.sourceUpdatedAt ?? null}, ${t.timelineAt},
      ${t.backfill}, ${t.backfillReason}, 1, ${hash}, ${m.excerpt ?? null}, ${m.bodyText ?? null}, ${m.bodyHtml ?? null},
      ${m.bodyStatus ?? (m.bodyText ? "ok" : "pending")}, ${db.json((m.media ?? []) as never)},
      ${m.xPost ? db.json(m.xPost as never) : null}, ${initialRaw === undefined ? null : db.json(initialRaw as never)}, ${hasBibliography ? db.json(bibliography as never) : null})
    ON CONFLICT (identity_key) DO NOTHING RETURNING id`;
  if (inserted) {
    await db`INSERT INTO article_revisions (article_id, revision, content_hash, title, body_text)
             VALUES (${newId}, 1, ${hash}, ${title}, ${m.bodyText ?? null})`;
    await db`INSERT INTO article_discoveries (article_id, source_id, via, discovered_at, source_url)
             VALUES (${newId}, ${m.sourceId}, ${m.via}, ${discoveredAt}, ${m.url}) ON CONFLICT DO NOTHING`;
    return { articleId: newId, created: true, revised: false, backfill: t.backfill };
  }

  const [existing] = await db<{ id: string; source_id: string; revision: number; content_hash: string | null; backfill: boolean; backfill_reason: string | null; title: string; body_text: string | null; excerpt: string | null; published_at:Date|null; raw:Record<string,unknown>|null; bibliography: Bibliography | null; url: string }[]>`
    SELECT id, source_id, revision, content_hash, backfill, backfill_reason, title, body_text, excerpt, published_at, raw, bibliography, url FROM articles WHERE identity_key = ${identityKey} FOR UPDATE`;
  const unchanged: MaterialResult = { articleId: existing!.id, created: false, revised: false, backfill: existing!.backfill };
  const prior = normalizeBibliography(existing!.bibliography);
  if (contradicts(prior)) return { ...unchanged, bibliographyConflict: true };
  if (bibliography.doi || guardPmid) {
    // Read the audited record after locking the article. Never write editorial
    // values into the raw source, and never reconcile a disagreement by guessing.
    const [override] = await db<{ edited: Bibliography }[]>`
      SELECT fields->'researchBibliography' AS edited FROM editorial_overrides
      WHERE article_id = ${existing!.id} AND jsonb_typeof(fields->'researchBibliography') = 'object'`;
    const edited = override && normalizeBibliography(override.edited);
    if (edited && contradicts(edited)) return { ...unchanged, bibliographyConflict: true };
    // The editor may have cleared the DOI while the article lock was pending.
    // A different URL needs an identifier still supported by this article.
    if (pmc && existing!.url !== m.url && bibliography.doi) {
      const storedLink = /^https:\/\/europepmc\.org\/article\/MED\/([1-9]\d{0,11})$/.exec(existing!.url)?.[1];
      if (storedLink && guardPmid && storedLink !== guardPmid) return { ...unchanged, bibliographyConflict: true };
      const matches = edited ? edited.doi === bibliography.doi
        : prior.doi === bibliography.doi || identityKey === "doi:" + bibliography.doi;
      if (!matches) return { ...unchanged, bibliographyConflict: true };
    }
  }
  if (insertOnly) return unchanged;
  await db`INSERT INTO article_discoveries (article_id, source_id, via, discovered_at, source_url)
           VALUES (${existing!.id}, ${m.sourceId}, ${m.via}, ${discoveredAt}, ${m.url}) ON CONFLICT (article_id, source_id, via) DO UPDATE SET source_url = coalesce(article_discoveries.source_url, EXCLUDED.source_url)`;
  // Another source listing the same material (an aggregator, a translated mirror, a hot signal) is a
  // discovery only: its title and summary are its own rendering, and taking them made the article flip
  // between the two sources' versions on every fetch. Only the article's own source revises it.
  if (existing!.source_id !== m.sourceId) return unchanged;
  if (m.bibliography && existing!.url !== m.url) return unchanged;
  // On a first import the archive reason takes precedence. Keep the conflict
  // separately so a DOI lookup or an unconfirmed listing cannot pick a side.
  const held = existing!.raw?.pmcIssueMonth === true || existing!.backfill_reason === "pmc-issue-month" || existing!.backfill_reason === "pmc-day-conflict";
  const sameMed = trustedMed && !!prior.pmid && prior.pmid === bibliography.pmid
    && m.url === "https://europepmc.org/article/MED/" + prior.pmid;
  const incomingConflict = sameMed && rawRecord?.pmcDayConflict === true;
  const disputed = existing!.raw?.pmcDayConflict === true;
  const sourceTime = storedSourcePublicationTime(rawRecord?.publicationTime, t.publishedAt);
  const confirmed = sameMed && !incomingConflict && m.confirmedPmcDay === true && !m.backfill && sourceTime?.precision === "day"
    && sourceTime.date === bibliography.publishedDate;
  const conflictingDay = (held && prior.publishedDate && bibliography.publishedDate
    && prior.publishedDate !== bibliography.publishedDate) || (disputed && bibliography.publishedDate && !confirmed);
  if (incomingConflict || conflictingDay) unchanged.bibliographyConflict = true;
  if (incomingConflict && !disputed) {
    await db`UPDATE articles SET raw = jsonb_set(CASE WHEN jsonb_typeof(raw) = 'object' THEN raw ELSE '{}'::jsonb END,
      '{pmcDayConflict}', 'true'::jsonb) WHERE id = ${existing!.id}`;
  } else if (disputed && confirmed && !conflictingDay) {
    await db`UPDATE articles SET raw = raw - 'pmcDayConflict' WHERE id = ${existing!.id}`;
  }
  if (hasBibliography) {
    const merged: Bibliography = {
      doi: bibliography.doi ?? prior.doi,
      pmid: bibliography.pmid ?? prior.pmid,
      authors: bibliography.authors.length ? bibliography.authors : prior.authors,
      journal: bibliography.journal ?? prior.journal,
      // A weak replay must not fill a held day and block later primary evidence.
      publishedDate: conflictingDay || (held && !confirmed) ? prior.publishedDate : bibliography.publishedDate ?? prior.publishedDate,
      publicationTypes: bibliography.publicationTypes.length ? bibliography.publicationTypes : prior.publicationTypes,
      isPreprint: prior.isPreprint === true || (bibliography.isPreprint ?? prior.isPreprint),
    };
    const value = db.json(merged as never);
    const refreshed = await db`UPDATE articles SET bibliography = ${value}, research_enriched_at = NULL
      WHERE id = ${existing!.id} AND bibliography IS DISTINCT FROM ${value}`;
    if (refreshed.count) unchanged.bibliographyChanged = true;
  }
  // Restore only an existing job's clock. Discovery, backfill and receipts stay intact.
  if (confirmed && !conflictingDay && existing!.backfill && !existing!.published_at) {
    const restored = await db`UPDATE articles a SET published_at = ${t.publishedAt}, published_at_claim = ${t.publishedAt}
      WHERE a.id = ${existing!.id} AND a.backfill AND a.backfill_reason IN ('pmc-issue-month', 'pmc-day-conflict')
        AND a.published_at IS NULL AND a.published_at_claim IS NULL AND a.processing_state = 'new'
        AND a.discovered_at >= now() - interval '48 hours'
        AND ${t.publishedAt}::timestamptz >= now() - interval '48 hours'
        AND NOT EXISTS (SELECT 1 FROM analyses WHERE article_id = a.id)
        AND NOT EXISTS (SELECT 1 FROM editorial_overrides WHERE article_id = a.id)`;
    if (restored.count) unchanged.bibliographyChanged = true;
  }
  const existingTime = storedSourcePublicationTime(existing!.raw?.publicationTime, existing!.published_at);
  // A correction can justify the bibliographic index only. Do not move the
  // first source clock, its claim, timeline, job or paid-analysis revision.
  if (existing!.revision === 1 && confirmed && !incomingConflict && !conflictingDay && !held && prior.doi && prior.doi === bibliography.doi
      && existingTime?.precision === "day" && existingTime.value === existingTime.date
      && existingTime.at === existingTime.date + "T00:00:00.000Z"
      && sourceTime && sourceTime.value === sourceTime.date && sourceTime.date !== existingTime.date
      && sourceTime.at === sourceTime.date + "T00:00:00.000Z" && t.publishedAt && t.publishedAt <= discoveredAt) {
    const proof = db.json({ original: existingTime.date, corrected: sourceTime.date, pmid: prior.pmid, doi: prior.doi, revision: existing!.revision });
    const changed = await db`UPDATE articles a SET raw = jsonb_set(a.raw, '{pmcIndexCorrection}', ${proof})
      WHERE a.id = ${existing!.id} AND a.raw->'pmcIndexCorrection' IS DISTINCT FROM ${proof}
        AND a.processing_state = 'new' AND a.canonical_article_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM analyses WHERE article_id = a.id)
        AND NOT EXISTS (SELECT 1 FROM editorial_overrides WHERE article_id = a.id)
        AND EXISTS (SELECT 1 FROM publications p WHERE p.article_id = a.id AND p.visibility = 'public'
          AND p.first_public_at IS NOT NULL AND NOT p.selected AND p.analysis_id IS NULL)`;
    if (changed.count) unchanged.bibliographyChanged = true;
  } else if (existing!.raw?.pmcIndexCorrection && (incomingConflict || conflictingDay
      || (bibliography.publishedDate && bibliography.publishedDate !== prior.publishedDate))) {
    await db`UPDATE articles SET raw = raw - 'pmcIndexCorrection' WHERE id = ${existing!.id}`;
    unchanged.bibliographyChanged = true;
  }
  if (sourceTime && !(existingTime?.precision === "time" && sourceTime.precision === "day")) await db`UPDATE articles SET raw = jsonb_set(
    CASE WHEN jsonb_typeof(raw) = 'object' THEN raw ELSE '{}'::jsonb END,
    '{publicationTime}', ${db.json(sourceTime as never)})
    WHERE id = ${existing!.id} AND published_at = ${t.publishedAt}
      AND raw->'publicationTime' IS DISTINCT FROM ${db.json(sourceTime as never)}`;
  // What the row will hold after this report: a listing without body keeps the stored (extracted) body.
  const bodyText = m.bodyText ?? existing!.body_text;
  const excerpt = m.excerpt ?? existing!.excerpt;
  const next = contentHash({ title, bodyText, excerpt });
  if (existing!.content_hash === next) return unchanged;
  if (existing!.content_hash === null) {
    // Imported history carries no hash of this form (its collectors normalised differently): the
    // first report here records the baseline instead of a revision, so an import does not send
    // every article a source still lists back to paid analysis. The baseline joins the history, so
    // a later return to it is recognised as a version seen before.
    await db`UPDATE articles SET content_hash = ${next}, excerpt = coalesce(excerpt, ${m.excerpt ?? null}) WHERE id = ${existing!.id}`;
    await db`INSERT INTO article_revisions (article_id, revision, content_hash, title, body_text)
             VALUES (${existing!.id}, ${existing!.revision}, ${next}, ${title}, ${bodyText}) ON CONFLICT DO NOTHING`;
    return unchanged;
  }
  // A version this article already had is no new material (listings that alternate between two
  // renderings, pages that rotate promotions): the current revision was analysed and published once
  // already. Any earlier version counts, however long ago: a rotation with many variants would
  // otherwise start over, and a real edit reverted later is rare and loses nothing.
  const [seen] = await db`SELECT 1 FROM article_revisions WHERE article_id = ${existing!.id} AND content_hash = ${next} LIMIT 1`;
  if (seen) return unchanged;
  // Nor is the stored version with other characters lost in transit, or with them restored.
  if (sameBarringLoss(existing!.title, title) && sameBarringLoss(existing!.body_text, bodyText) && sameBarringLoss(existing!.excerpt, excerpt)) return unchanged;

  const [row] = await db<{ revision: number }[]>`
    UPDATE articles SET
      title = ${title}, author = coalesce(${m.author ?? null}, author), language = coalesce(${m.language ?? null}, language),
      source_updated_at = ${m.sourceUpdatedAt ?? null}, excerpt = coalesce(${m.excerpt ?? null}, excerpt),
      body_text = coalesce(${m.bodyText ?? null}, body_text), body_html = coalesce(${m.bodyHtml ?? null}, body_html),
      body_status = CASE WHEN ${m.bodyText ?? null}::text IS NULL THEN body_status ELSE ${m.bodyStatus ?? "ok"} END,
      media = CASE WHEN ${m.media ? db.json(m.media as never) : null}::jsonb IS NULL THEN media ELSE ${m.media ? db.json(m.media as never) : null}::jsonb END,
      x_post = coalesce(${m.xPost ? db.json(m.xPost as never) : null}, x_post),
      raw = CASE WHEN raw->'pmcIndexCorrection' IS NOT NULL THEN raw - 'pmcIndexCorrection' ELSE raw END,
      revision = revision + 1, content_hash = ${next}, processing_state = 'new', updated_at = now(),
      research_abstract = NULL, research_source_url = NULL, research_enriched_at = NULL
    WHERE id = ${existing!.id}
    RETURNING revision`;
  await db`INSERT INTO article_revisions (article_id, revision, content_hash, title, body_text)
           VALUES (${existing!.id}, ${row!.revision}, ${next}, ${title}, ${bodyText})`;
  return { ...unchanged, revised: true };
}
