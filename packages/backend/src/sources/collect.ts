// Collection run for one source: fetch listing → filter → store material → enqueue processing.
// A failed fetch never advances the success cursor; the source's health reflects consecutive failures.
import type { EmptyPath } from "@aihot/contracts/source-fetch";
import { sql, type Tx } from "../db.ts";
import { guardedTimeoutPhase } from "../lib/http-fetch.ts";
import { identityKeyFor, upsertMaterial } from "../content/materials.ts";
import { enqueue, ensureQueue, QUEUES } from "../jobs/queue.ts";
import { queueProcessing } from "../jobs/content.ts";
import { publishArticle, publishArticleTx } from "../publication/publish.ts";
import { BudgetExceededError } from "../providers/receipts.ts";
import { fetchRss } from "./rss.ts";
import { allowed, fetchDetail, fetchWebList, type DetailNeed } from "./web-list.ts";
import { unsupportedConfig } from "./config-keys.ts";
import { fetchJsonList, isEuropePmcSource } from "./json-list.ts";
import { canKeepLatestAfter, fetchEuropePmc, type SavedEmpty } from "./europe-pmc.ts";
import { outsidePharmacy } from "../research/profile.ts";
import { fetchXSearch, planXShards, readXSearch, shardHandle, shardQuery, SHARDABLE_SQL, tweetToCandidate, type XBacklog, type XRead } from "./x.ts";
import { FetchError, type Candidate, type SourceRow } from "./types.ts";

type PmcPhase = "重试前核对" | "配置检查" | "准备检索" | "整理候选资料" | "入库与排队" | "保存采集进度" | "记录采集结果";

/** Stored in the job result, source status and admin history. Never persist an
 * upstream message, URL, response fragment, SQL detail or continuation token. */
function pmcFailure(error: unknown, phase: PmcPhase, ordinal: number, retry: boolean): string {
  const prefix = "Europe PMC · ";
  if (error instanceof BudgetExceededError) return prefix + "预算等待";
  if (phase === "准备检索" && ordinal === 0 && error instanceof FetchError && error.message === "Europe PMC invalid saved progress") {
    return prefix + "已保存的检索进度异常，保留原进度";
  }
  if (phase === "重试前核对" && error instanceof FetchError && error.message === "source collection superseded") {
    return prefix + "采集状态已变，已取消重试";
  }
  if (phase !== "准备检索" || ordinal === 0) return prefix + phase + "失败";
  const where = prefix + `第 ${ordinal} 次请求（${retry ? "最新页重试" : ordinal === 1 ? "最新页" : "固定窗口"}）· `;
  if (error instanceof FetchError) {
    const status = error.status;
    if (status !== null && Number.isInteger(status) && status >= 100 && status <= 599) return where + "HTTP " + status;
    switch (error.message) {
      case "response is not JSON": return where + "响应格式异常";
      case "Europe PMC missing result list": return where + "响应缺少结果列表";
      case "no items mapped (check title/url paths)":
      case "Europe PMC unmapped records; cursor retained": return where + "文献字段映射失败";
      case "Europe PMC response cursor mismatch": return where + "返回页与请求不符";
      case "Europe PMC empty after total decrease": return where + "空页命中数下降，保留原进度";
      case "Europe PMC incomplete replay history": return where + "缺少完整的已读记录，保留原进度";
      case "Europe PMC inconsistent replay": return where + "复取空页与上次不一致";
      case "Europe PMC invalid replay cursor": return where + "复取续页标记异常";
      case "Europe PMC invalid replay records": return where + "复取记录与窗口不符";
      case "Europe PMC padded window token": return where + "续页标记前后有空白，保留原进度";
      case "Europe PMC inconsistent window count": return where + "窗口计数不一致，保留原进度";
      case "Europe PMC invalid end token": return where + "窗口末页标记异常，保留原进度";
      case "Europe PMC duplicate window record": return where + "同一窗口重复记录，保留原进度";
      case "Europe PMC invalid hit count": return where + "命中数异常";
      case "Europe PMC missing continuation cursor": return where + "缺少续页标记";
      case "Europe PMC empty page before total": return where + "未读完却返回空页";
      case "Europe PMC non-string cursor": return where + "续页标记类型异常";
      case "Europe PMC blank cursor": return where + "续页标记为空白";
      case "Europe PMC restart cursor": return where + "续页标记指向起点";
      case "Europe PMC unchanged cursor": return where + "续页标记未变化";
      case "Europe PMC missing continuation cursor: cycle": return where + "续页标记回到已读位置";
    }
  }
  if (error instanceof Error) {
    if (error.name === "TimeoutError") {
      switch (guardedTimeoutPhase(error)) {
        case "check": return where + "地址校验超时";
        case "headers": return where + "收到响应头前超时";
        case "redirect": return where + "重定向处理超时";
        case "body": return where + "读取响应超时";
        default: return where + "请求超时";
      }
    }
    if (error.name === "AbortError") return where + "请求取消";
    const cause = error.cause;
    if (cause instanceof Error && "code" in cause) {
      switch (cause.code) {
        case "UND_ERR_CONNECT_TIMEOUT": return where + "连接超时";
        case "UND_ERR_HEADERS_TIMEOUT": return where + "等待响应头超时";
        case "UND_ERR_BODY_TIMEOUT": return where + "读取响应超时";
        case "EAI_AGAIN":
        case "ENOTFOUND": return where + "域名解析失败";
        case "ECONNRESET":
        case "UND_ERR_SOCKET": return where + "连接中断";
      }
    }
  }
  return where + "请求失败";
}

export interface CollectResult {
  sourceId: string;
  status: "ok" | "failed" | "skipped";
  found: number;
  created: number;
  revised: number;
  error?: string;
}

const MAX_ITEMS_PER_RUN = 60;

export function noiseFiltered(c: Candidate, source: SourceRow): boolean {
  const f = source.config.ingestNoiseFilter;
  const cats: string[] = c.categories ?? [];
  if (source.config.denyCategories?.some((d: string) => cats.includes(d))) return true;
  if (source.config.allowCategories?.length && !source.config.allowCategories.some((a: string) => cats.includes(a))) return true;
  if (!f) return false;
  // Case-insensitive: the exemption "agent" keeps "Agent" (words in the lists are lower case).
  const has = (text: string, words: string[] | undefined) => (words ?? []).some((k) => text.includes(k.toLowerCase()));
  const title = c.title.toLowerCase();
  const hay = `${title}\n${(c.excerpt ?? "").toLowerCase()}`;
  if (has(hay, f.keepIfMatches)) return false;
  return has(title, f.dropMarkersTitleOnly) || has(hay, f.dropMarkers);
}

function rewriteUrl(c: Candidate, source: SourceRow): Candidate {
  const rw = source.config.itemUrlPrefixRewrite;
  if (rw?.from && rw?.to && c.url.startsWith(rw.from)) return { ...c, url: rw.to + c.url.slice(rw.from.length) };
  return c;
}

async function loadSource(id: string): Promise<SourceRow | null> {
  const [s] = await sql<SourceRow[]>`
    SELECT id, name, kind, config, tier, participation_mode, first_party, interval_minutes, enabled, cursor, fail_count
    FROM sources WHERE id = ${id}`;
  return s ?? null;
}

/** Titles of the articles already stored under these URLs. */
async function storedTitles(urls: string[]): Promise<Map<string, string>> {
  if (urls.length === 0) return new Map();
  const rows = await sql<{ url: string; title: string }[]>`SELECT url, title FROM articles WHERE url IN ${sql(urls)}`;
  return new Map(rows.map((r) => [r.url, r.title]));
}

const DAY_MS = 86_400_000;
/** A listing title that is no headline: a label that swallowed its summary, or a call to action. */
const needsTitle = (title: string) => title.length > 100 || /^(read more|learn more|continue reading|more|阅读全文|阅读更多|查看详情|了解更多)$/i.test(title.trim());

interface PmcProgress {
  config: SourceRow["config"];
  enabled: boolean;
  partial: boolean;
  runId: number;
  cursor: SourceRow["cursor"];
  conflicts: number;
  created: number;
  revised: number;
}

// Validate ownership after the response arrives. Lock only during a single
// local write, never while waiting for Europe PMC. An older response cannot
// replace a newer run's results before the final cursor comparison.
async function checkProgress(tx: Tx, sourceId: string, progress: Pick<PmcProgress, "runId" | "cursor" | "config" | "enabled">) {
  const [owner] = await tx`SELECT 1 FROM sources
    WHERE id = ${sourceId} AND cursor IS NOT DISTINCT FROM ${progress.cursor ? tx.json(progress.cursor as never) : null}
      AND kind = 'json_list' AND enabled = ${progress.enabled} AND config = ${tx.json(progress.config as never)}
    FOR NO KEY UPDATE`;
  if (!owner || (await tx`SELECT 1 FROM fetch_runs WHERE source_id = ${sourceId}
      AND id > ${progress.runId} LIMIT 1`).length) throw new FetchError("source collection superseded");
}

async function store(sourceId: string, candidates: Candidate[], backfill: string | null, pmc?: PmcProgress): Promise<{ created: number; revised: number }> {
  const totals = pmc ?? { created: 0, revised: 0 };
  const seen = new Set<string>();
  for (const c of candidates) {
    const material = { ...c, sourceId, via: "fetch" as const,
      backfill: backfill ?? (pmc && !c.publishedAt ? c.backfill : null) };
    // A listing that names one article twice (a featured card and its list entry, a feed repeating an
    // item) stores its first entry only; the later ones would otherwise revise it on every fetch.
    const key = identityKeyFor(material);
    if (seen.has(key)) continue;
    seen.add(key);
    // Commit each bibliographic correction with its public projection. A
    // failed projection must not turn the next cursor replay into a no-op.
    const res = pmc ? await sql.begin(async tx => {
      await checkProgress(tx, sourceId, pmc);
      const result = await upsertMaterial(material, tx, { europePmc: pmc.partial ? "partial" : "complete" });
      if (result.created || result.revised || result.bibliographyChanged) {
        await publishArticleTx(tx, result.articleId);
      }
      return result;
    }) : await upsertMaterial(material);
    if (pmc && (res.bibliographyConflict || c.backfill === "pmc-day-conflict")) pmc.conflicts++;
    if (res.created) totals.created++;
    if (res.revised) totals.revised++;
    // Extraction first when the source wants full text and none came with the listing, else analysis.
    if (res.created || res.revised) {
      // Free projection first: verified bibliographic indexes do not wait for a
      // paid analysis request. Other sources retain their existing admission gate.
      if (!pmc) await publishArticle(res.articleId);
      await queueProcessing(res.articleId);
    }
  }
  return { created: totals.created, revised: totals.revised };
}

export async function collectSource(sourceId: string, opts: { force?: boolean; europePmcRead?: (url: string) => Promise<Record<string, any>> } = {}): Promise<CollectResult> {
  const source = await loadSource(sourceId);
  if (!source) return { sourceId, status: "skipped", found: 0, created: 0, revised: 0, error: "missing" };
  if (!source.enabled && !opts.force) return { sourceId, status: "skipped", found: 0, created: 0, revised: 0, error: "paused" };
  if (source.kind === "mp_account" || source.kind === "external") {
    // WeChat accounts are reconciled by the mp job; external sources only receive reports.
    return { sourceId, status: "skipped", found: 0, created: 0, revised: 0 };
  }

  const [run] = await sql<{ id: number }[]>`INSERT INTO fetch_runs (source_id) VALUES (${sourceId}) RETURNING id`;
  const firstImport = !source.cursor?.initializedAt;
  let created = 0;
  let revised = 0;
  let found = 0;
  let pmc = false;
  let progress: PmcProgress | undefined;
  let interrupted: Error | undefined;
  let emptyPath: EmptyPath | undefined;
  let savedEmpty: SavedEmpty | undefined;
  let phase: PmcPhase = "配置检查";
  let ordinal = 0, latestRetry = false;
  try {
    pmc = source.kind === "json_list" && isEuropePmcSource(source);
    // A config entry this kind does not implement fails the run, visibly, instead of being ignored.
    const unsupported = unsupportedConfig(source.kind, source.config);
    if (unsupported.length) throw new FetchError(`unsupported config: ${unsupported.join(", ")}`);
    let candidates: Candidate[];
    let nextCursor: Record<string, unknown> = { ...(source.cursor ?? {}) };
    let detail: Record<string, unknown> | null = null;
    if (source.kind === "rss") {
      const rss = await fetchRss(source, opts);
      candidates = rss.candidates;
      // The first import has a smaller backfill cap than later runs: allow the next run to read
      // the ordinary window before accepting 304s. Persist validators only after store succeeds.
      if (!firstImport) nextCursor.rss = rss.validator;
      else delete nextCursor.rss;
      if (rss.notModified) detail = { notModified: true, httpStatus: 304 };
    }
    else if (source.kind === "web_list") candidates = await fetchWebList(source);
    else if (pmc) {
      phase = "准备检索";
      let recovered: Candidate[] = [];
      try {
        const result = await fetchEuropePmc(source, {
          read: opts.europePmcRead,
          // Release the lock before going back to the network. Every write rechecks ownership.
          beforeLatestRetry: async () => {
            phase = "重试前核对";
            await sql.begin(async tx => checkProgress(tx, sourceId, {
              runId: run!.id, cursor: source.cursor, config: source.config, enabled: source.enabled,
            }));
            phase = "准备检索";
          },
          onEmptyPath: path => { emptyPath = path; },
          onSavedEmpty: diagnostic => { savedEmpty = diagnostic; },
          onRequest: (n, retry) => { ordinal = n; latestRetry = retry; },
          onLatestPageIssue: n => { ordinal = n; latestRetry = n === 2; },
          readOwners: async urls => {
            phase = "整理候选资料";
            return sql<{ sameSource: boolean; url: string; doi: string | null; pmid: string | null }[]>`
              SELECT a.source_id = ${sourceId} AS "sameSource", a.url,
                coalesce(a.bibliography->>'doi', o.fields->'researchBibliography'->>'doi') AS doi,
                coalesce(a.bibliography->>'pmid', o.fields->'researchBibliography'->>'pmid') AS pmid
              FROM articles a LEFT JOIN editorial_overrides o ON o.article_id = a.id
              WHERE a.url IN ${sql(urls)}`;
          },
          onContinuationInterruption: rows => { recovered = rows; },
        });
        candidates = result.candidates; nextCursor.europePmc = result.cursor; detail = savedEmpty ? { ...result.detail, savedEmpty } : result.detail;
      } catch (error) {
        if (!recovered.length || firstImport || source.config.detail || source.config.itemUrlPrefixRewrite
          || !canKeepLatestAfter(error)) throw error;
        candidates = recovered;
        interrupted = error;
      }
      phase = "整理候选资料";
    }
    else if (source.kind === "json_list") candidates = await fetchJsonList(source);
    else {
      const x = await fetchXSearch(source);
      candidates = x.candidates;
      if (x.lastId) nextCursor.lastTweetId = x.lastId;
      // A search longer than one run keeps its position for the next runs (shown in the admin).
      if (x.backlog.length) nextCursor.xBacklog = x.backlog;
      else delete nextCursor.xBacklog;
      detail = { pages: x.pages, truncated: x.truncated, backlog: x.backlog.length, backlogPages: x.backlogPages, dropped: x.dropped };
    }
    const pageConflicts = pmc && typeof detail?.bibliographyConflicts === "number" ? detail.bibliographyConflicts : 0;
    found = candidates.length + pageConflicts;
    candidates = candidates.filter((c) => allowed(c.url, source)).map((c) => rewriteUrl(c, source)).filter((c) => !noiseFiltered(c, source));
    if (isEuropePmcSource(source)) {
      const before = candidates.length;
      candidates = candidates.filter(c => !outsidePharmacy(`${c.title}\n${c.bodyText || c.excerpt || ""}`));
      detail = { ...detail, outsidePharmacy: before - candidates.length };
    }
    if (source.config.sortByPublishedAt) candidates.sort((a, b) => (b.publishedAt?.getTime() ?? 0) - (a.publishedAt?.getTime() ?? 0));

    // First import of a new source: bounded, and archived by source time (never "today", never pushed).
    const backfillLimit = Number(source.config._aihot?.initialBackfillLimit ?? 30);
    const backfillMonths = Number(source.config._aihot?.initialBackfillMonths ?? 12);
    if (firstImport && !isEuropePmcSource(source)) {
      const cutoff = Date.now() - backfillMonths * 30 * 86400000;
      candidates = candidates.filter((c) => !c.publishedAt || c.publishedAt.getTime() >= cutoff).slice(0, backfillLimit);
    } else if (source.kind !== "x_search") {
      // X keeps every post it read: its watermark already covers them, so a cut here would lose them.
      candidates = candidates.slice(0, MAX_ITEMS_PER_RUN);
    }

    // Detail pages only for material we have not seen (bounded per run), and only for what the listing lacks.
    const d = source.config.detail;
    const known = await storedTitles(candidates.map((c) => c.url));
    const detailBudget = Number(d?.maxFetches ?? 0);
    let detailUsed = 0;
    for (const c of candidates) {
      // Listing dates the source marks unreliable are dropped; the detail page's rule decides.
      if (d?.publishedAtAuthoritative === true) c.publishedAt = null;
      const stored = known.get(c.url);
      if (stored !== undefined) {
        // The title came from the detail page: the listing's own rendering must not revise it back.
        if (d?.titleSelector || d?.titleRegex) c.title = stored;
        continue;
      }
      if (!d || detailUsed >= detailBudget) continue;
      const need: DetailNeed = {
        date: !c.publishedAt || d.upgradeDatePrecision === true,
        title: !!(d.titleSelector || d.titleRegex) && (d.titleAuthoritative === true || needsTitle(c.title)),
        summary: !!d.summarySelector && !c.excerpt,
        body: source.participation_mode === "editorial" && !c.bodyText && (!c.bodyStatus || c.bodyStatus === "pending"),
      };
      if (!need.date && !need.title && !need.summary) continue;
      detailUsed += 1;
      try {
        const got = await fetchDetail(c.url, source, need);
        if (got.title) c.title = got.title;
        if (got.summary) c.excerpt = got.summary;
        // The same Readability path as extraction, using bytes already fetched for the detail rules.
        // A confirmed body enters through normal material revisions and skips the redundant fetch job.
        if (got.body) {
          c.bodyHtml = got.body.html;
          c.bodyText = got.body.text;
          c.bodyStatus = "ok";
          if (!c.media?.length) c.media = got.body.images;
        }
        // A date-only listing value gives way to the detail page's time on the same day.
        if (got.publishedAt && (!c.publishedAt || Math.abs(got.publishedAt.getTime() - c.publishedAt.getTime()) < DAY_MS)) c.publishedAt = got.publishedAt;
      } catch {
        // detail is best effort
      }
    }

    phase = "入库与排队";
    if (pmc) progress = {
      runId: run!.id, cursor: source.cursor, config: source.config, enabled: source.enabled,
      conflicts: pageConflicts, created: 0, revised: 0, partial: !!interrupted,
    };
    ({ created, revised } = await store(sourceId, candidates, firstImport ? "first-import" : null, progress));
    // Only a complete scan may move the fixed cursor or reset the backoff.
    if (interrupted) {
      phase = "准备检索";
      throw interrupted;
    }
    if (progress?.conflicts) detail = { ...detail, bibliographyConflicts: progress.conflicts };
    phase = "保存采集进度";

    if (firstImport) nextCursor.initializedAt = new Date().toISOString();
    nextCursor.lastOkAt = new Date().toISOString();
    // Store and queue outside the transaction. Only advance alongside the successful run receipt.
    await sql.begin(async tx => {
      if (progress) await checkProgress(tx, sourceId, progress);
      const advanced = await tx`
        UPDATE sources SET last_fetch_at = now(), last_ok_at = now(), fail_count = 0, last_error = NULL,
          health = 'ok', cursor = ${tx.json(nextCursor as never)}, updated_at = now(),
          next_fetch_at = now() + make_interval(mins => interval_minutes)
        WHERE id = ${sourceId} AND cursor IS NOT DISTINCT FROM ${source.cursor ? tx.json(source.cursor as never) : null}
        RETURNING id`;
      if (!advanced.count) throw new FetchError("source cursor changed during collection; replay retained");
      phase = "记录采集结果";
      const completed = await tx`UPDATE fetch_runs SET status = 'ok', finished_at = now(), found_count = ${found}, new_count = ${created},
                  detail = ${detail ? tx.json(detail as never) : null} WHERE id = ${run!.id}`;
      if (!completed.count) throw new FetchError("fetch result not recorded");
    });
    return { sourceId, status: "ok", found, created, revised };
  } catch (error) {
    if (progress) ({ created, revised } = progress);
    const budget = error instanceof BudgetExceededError;
    const message = pmc ? pmcFailure(error, phase, ordinal, latestRetry) : String(error instanceof Error ? error.message : error).slice(0, 1000);
    await sql`
      UPDATE sources SET last_fetch_at = now(),
        fail_count = CASE WHEN ${budget} THEN fail_count ELSE fail_count + 1 END,
        last_error = ${message},
        health = CASE WHEN ${budget} THEN health WHEN fail_count + 1 >= 5 THEN 'failing' ELSE 'degraded' END,
        next_fetch_at = now() + make_interval(mins => CASE WHEN ${budget} THEN 15 ELSE LEAST(interval_minutes * (fail_count + 2), 360) END),
        updated_at = now()
      WHERE id = ${sourceId} AND cursor IS NOT DISTINCT FROM ${source.cursor ? sql.json(source.cursor as never) : null}
        AND ${pmc ? sql`kind = 'json_list' AND enabled = ${source.enabled} AND config = ${sql.json(source.config as never)}` : sql`true`}
        AND (NOT ${pmc} OR NOT EXISTS (SELECT 1 FROM fetch_runs WHERE source_id = ${sourceId} AND id > ${run!.id}))`;
    const conflictCount = progress?.conflicts;
    const verifiedPath = emptyPath && pmc && phase === "准备检索" && !latestRetry && ordinal === 2
      && message === "Europe PMC · 第 2 次请求（固定窗口）· 未读完却返回空页" && !savedEmpty ? emptyPath : undefined;
    const failedDetail = {
      ...(verifiedPath ? { emptyPath: verifiedPath } : {}),
      ...(savedEmpty ? { savedEmpty } : {}),
      ...(conflictCount ? { bibliographyConflicts: conflictCount } : {}),
      ...(interrupted ? { partialLatest: true } : {}),
    };
    await sql`UPDATE fetch_runs SET status = 'failed', finished_at = now(), found_count = ${found}, new_count = ${created},
      detail = coalesce(${conflictCount || interrupted || savedEmpty || verifiedPath ? sql.json(failedDetail) : null}::jsonb, detail),
      error = ${message} WHERE id = ${run!.id} AND status <> 'ok'`;
    return { sourceId, status: "failed", found, created, revised, error: message };
  }
}

/** X ids begin with their millisecond timestamp (since 2010-11-04): the smallest id of a post made at `ms`. */
const xIdAt = (ms: number) => (BigInt(Math.max(0, ms - 1288834974657)) << 22n);

/**
 * Where an account's posts are known to be read up to. A quiet account's newest post can be months
 * old, but its last successful check read everything up to then; bounding a shard's search by the
 * post alone would re-read months of the other accounts' posts. Ten minutes before the check allows
 * for posts that reach the search late.
 */
function coveredTo(m: SourceRow): bigint {
  const own = BigInt(m.cursor!.lastTweetId);
  const checked = Date.parse(String(m.cursor?.lastOkAt ?? ""));
  if (!Number.isFinite(checked)) return own;
  const byTime = xIdAt(checked - 10 * 60_000);
  return byTime > own ? byTime : own;
}

/** Minutes between reads of a shard: editorial accounts every half hour, hot-signal accounts hourly. */
const X_SHARD_MINUTES: Record<string, number> = { editorial: 30, hot_signal: 60 };
const shardMinutes = (mode: string) => X_SHARD_MINUTES[mode] ?? 60;

/**
 * One search for a shard of X accounts (planXShards). Each post goes to the source whose handle wrote
 * it, and every account keeps its own fetch run, health and cursor. The oldest watermark bounds the
 * search, so no account misses a post (the others only see posts they already have again); afterwards
 * every account is covered up to the newest post the search saw, and the stretches still unread are
 * kept in each account's cursor, so they survive a change of shards.
 */
export async function collectXShard(key: string, sourceIds: string[]): Promise<{ key: string; status: "ok" | "failed" | "skipped"; accounts: number; found: number; created: number; error?: string }> {
  const members = (
    await sql<SourceRow[]>`
      SELECT id, name, kind, config, tier, participation_mode, first_party, interval_minutes, enabled, cursor, fail_count
      FROM sources WHERE id IN ${sql(sourceIds)}`
  ).filter((m) => m.enabled && shardHandle(m));
  if (members.length === 0) return { key, status: "skipped", accounts: 0, found: 0, created: 0 };
  const minutes = shardMinutes(members[0]!.participation_mode);
  const runs = new Map<string, number>();
  for (const m of members) runs.set(m.id, (await sql<{ id: number }[]>`INSERT INTO fetch_runs (source_id) VALUES (${m.id}) RETURNING id`)[0]!.id);

  const since = members.map(coveredTo).reduce((a, b) => (b < a ? b : a));
  const backlog: XBacklog[] = [];
  const stretches = new Set<string>();
  for (const m of members) {
    for (const b of (Array.isArray(m.cursor?.xBacklog) ? m.cursor.xBacklog : []) as XBacklog[]) {
      if (!stretches.has(`${b.query} ${b.next}`)) backlog.push(b);
      stretches.add(`${b.query} ${b.next}`);
    }
  }
  let read: XRead;
  try {
    read = await readXSearch(shardQuery(members.map((m) => shardHandle(m)!)), { lastId: String(since), backlog, subject: `x-shard:${key}` });
  } catch (error) {
    const message = String(error instanceof Error ? error.message : error).slice(0, 1000);
    const budget = error instanceof BudgetExceededError;
    for (const m of members) {
      await sql`
        UPDATE sources SET last_fetch_at = now(),
          fail_count = CASE WHEN ${budget} THEN fail_count ELSE fail_count + 1 END,
          last_error = ${message},
          health = CASE WHEN ${budget} THEN health WHEN fail_count + 1 >= 5 THEN 'failing' ELSE 'degraded' END,
          next_fetch_at = now() + make_interval(mins => CASE WHEN ${budget} THEN 15 ELSE LEAST(${minutes} * (fail_count + 2), 360) END),
          updated_at = now()
        WHERE id = ${m.id}`;
      await sql`UPDATE fetch_runs SET status = 'failed', finished_at = now(), error = ${message}, detail = ${sql.json({ shard: key, accounts: members.length })} WHERE id = ${runs.get(m.id)!}`;
    }
    return { key, status: "failed", accounts: members.length, found: 0, created: 0, error: message };
  }

  const detail = { shard: key, accounts: members.length, pages: read.pages, truncated: read.truncated, backlog: read.backlog.length, backlogPages: read.backlogPages, dropped: read.dropped };
  let found = 0;
  let created = 0;
  for (const m of members) {
    const handle = shardHandle(m)!.toLowerCase();
    const mine = read.tweets.filter((t) => t.user.screen_name.toLowerCase() === handle);
    const stored = await store(m.id, mine.map(tweetToCandidate).map((c) => rewriteUrl(c, m)).filter((c) => !noiseFiltered(c, m)), null);
    found += mine.length;
    created += stored.created;
    const own = String(m.cursor!.lastTweetId);
    const cursor: Record<string, unknown> = { ...m.cursor, lastTweetId: read.lastId && BigInt(read.lastId) > BigInt(own) ? read.lastId : own, lastOkAt: new Date().toISOString() };
    if (read.backlog.length) cursor.xBacklog = read.backlog;
    else delete cursor.xBacklog;
    await sql`
      UPDATE sources SET last_fetch_at = now(), last_ok_at = now(), fail_count = 0, last_error = NULL,
        health = 'ok', cursor = ${sql.json(cursor as never)}, interval_minutes = ${minutes}, updated_at = now(),
        next_fetch_at = now() + make_interval(mins => ${minutes})
      WHERE id = ${m.id}`;
    await sql`UPDATE fetch_runs SET status = 'ok', finished_at = now(), found_count = ${mine.length}, new_count = ${stored.created},
                detail = ${sql.json(detail as never)} WHERE id = ${runs.get(m.id)!}`;
  }
  return { key, status: "ok", accounts: members.length, found, created };
}

/** X accounts read by shard: a plain query and a watermark (the first fetch of an account is its own). */
const sharded = () => sql`kind = 'x_search' AND config->>'query' ~* ${SHARDABLE_SQL} AND coalesce(config->>'searchType', 'Latest') = 'Latest' AND cursor->>'lastTweetId' IS NOT NULL`;

// A worker must not see the job until its temporary lease has committed with it.
// Callers lock the sources and recheck eligibility before entering this helper.
async function leaseFetch(tx: Tx, queue: string, key: string, data: object, dueIds: string[]): Promise<number> {
  // pg-boss's short policy deduplicates created jobs only. A worker may still
  // be processing the same scheduled key when its previous lease expires.
  const [existing] = await tx`
    SELECT 1 FROM pgboss.job WHERE name = ${queue} AND singleton_key = ${key}
      AND state IN ('created', 'active', 'retry') LIMIT 1`;
  const job = existing ? null : await enqueue(queue, data, { singletonKey: key }, tx);
  // A null send alone does not establish that a worker will fetch this source.
  if (!existing && !job) return 0;
  const leased = await tx`
    UPDATE sources SET next_fetch_at = now() + interval '10 minutes'
    WHERE id IN ${tx(dueIds)} AND (next_fetch_at IS NULL OR next_fetch_at <= now())`;
  if (leased.count !== dueIds.length) throw new Error("source lease not recorded");
  return job ? 1 : 0;
}

type ShardRow = Pick<SourceRow, "id" | "kind" | "config" | "cursor" | "participation_mode"> & { due: boolean };

/** Every minute: a shard is read when any of its accounts is due, all of them at once. */
async function scheduleXShards(): Promise<number> {
  const rows = await sql<ShardRow[]>`
    SELECT id, kind, config, cursor, participation_mode, (next_fetch_at IS NULL OR next_fetch_at <= now()) AS due
    FROM sources WHERE enabled AND ${sharded()}`;
  const due = new Set(rows.filter((r) => r.due).map((r) => r.id));
  let enqueued = 0;
  for (const shard of planXShards(rows)) {
    if (!shard.sourceIds.some((id) => due.has(id))) continue;
    await ensureQueue(QUEUES.fetchXShard);
    enqueued += await sql.begin(async (tx) => {
      const locked = await tx<ShardRow[]>`
        SELECT id, kind, config, cursor, participation_mode, (next_fetch_at IS NULL OR next_fetch_at <= now()) AS due
        FROM sources WHERE enabled AND ${sharded()} AND id IN ${tx(shard.sourceIds)}
        ORDER BY id FOR UPDATE`;
      const dueIds = locked.filter((r) => r.due).map((r) => r.id);
      if (!dueIds.length || locked.length !== shard.sourceIds.length || planXShards(locked)[0]?.key !== shard.key) return 0;
      // Keep whole-shard reads, without shortening a non-due member's interval.
      return leaseFetch(tx, QUEUES.fetchXShard, shard.key, { key: shard.key, sourceIds: shard.sourceIds }, dueIds);
    });
  }
  return enqueued;
}

const scheduledKinds = () => (process.env.COLLECT_KINDS || "rss,web_list,json_list,x_search").split(",");
const dueSingle = () => sql`
  enabled AND kind IN ${sql(scheduledKinds())} AND (next_fetch_at IS NULL OR next_fetch_at <= now()) AND NOT (${sharded()})
    ${process.env.COLLECT_SKIP_JINA === "true" ? sql`AND config::text NOT LIKE '%r.jina.ai%'` : sql``}`;

/** The candidate may have completed or been disabled since the scheduling scan. */
export async function scheduleSourceIfDue(id: string): Promise<number> {
  await ensureQueue(QUEUES.fetchSource);
  return sql.begin(async (tx) => {
    const [locked] = await tx`SELECT id FROM sources WHERE id = ${id} AND ${dueSingle()} FOR UPDATE`;
    if (!locked) return 0;
    return leaseFetch(tx, QUEUES.fetchSource, id, { sourceId: id }, [id]);
  });
}

/** Every minute: enqueue due sources (enabled, not WeChat/external), oldest due first; X accounts by shard. */
export async function scheduleDueSources(limit = Number(process.env.FETCH_SCHEDULE_BATCH || 40)): Promise<{ enqueued: number; shards: number }> {
  const rows = await sql<{ id: string }[]>`
    SELECT id FROM sources WHERE ${dueSingle()} ORDER BY next_fetch_at NULLS FIRST LIMIT ${limit}`;
  let enqueued = 0;
  for (const r of rows) enqueued += await scheduleSourceIfDue(r.id);
  const shards = scheduledKinds().includes("x_search") ? await scheduleXShards() : 0;
  return { enqueued, shards };
}

/**
 * Daily: adapt each source's interval to its recent output (active 15 min … quiet 120 min).
 * hot_signal sources are allowed to be slower.
 */
export async function adaptIntervals(): Promise<{ updated: number }> {
  const rows = await sql<Array<Pick<SourceRow, "id" | "participation_mode" | "kind" | "config" | "cursor"> & { paid_listing: boolean; per_day: number }>>`
    SELECT s.id, s.participation_mode, s.kind, s.config, s.cursor, coalesce(s.config->>'url', '') LIKE 'https://r.jina.ai/%' AS paid_listing,
      (SELECT count(*) FROM articles a WHERE a.source_id = s.id AND a.discovered_at > now() - interval '7 days' AND NOT a.backfill) / 7.0 AS per_day
    FROM sources s WHERE s.enabled AND s.kind IN ('rss', 'web_list', 'json_list', 'x_search')`;
  let updated = 0;
  for (const r of rows) {
    const perDay = Number(r.per_day);
    // Editorial sites and feeds are looked at hourly at least (they cost nothing);
    // editorial X and listings read through Jina stop at two hours (paid per call, within their budgets);
    // hot signals may wait longer.
    const max = r.participation_mode === "hot_signal" ? 180 : r.kind === "x_search" || r.paid_listing ? 120 : 60;
    // Listings read through Jina are not looked at more than hourly: busy ones would outrun its daily budget.
    const min = r.paid_listing ? 60 : 15;
    // X accounts read by shard follow the shard's pace, whatever their own volume.
    const target = shardHandle(r) ? shardMinutes(r.participation_mode) : perDay <= 0.15 ? max : Math.round(Math.min(max, Math.max(min, (24 * 60) / (perDay * 3))));
    const res = await sql`UPDATE sources SET interval_minutes = ${target} WHERE id = ${r.id} AND interval_minutes <> ${target}`;
    updated += res.count;
  }
  return { updated };
}
