import { createHash } from "node:crypto";
import { FetchError, type Candidate, type SourceRow } from "./types.ts";
import { initialHeaderTimeout } from "../lib/http-fetch.ts";
import { fetchJsonData, jsonListCandidates } from "./json-list.ts";
import { materialBasis } from "../research/profile.ts";

interface Window { from: string; to: string; query: string; cursor: string; read: number; hitCount: number; recentCursorHashes?: string[]; }
const cursorHash = (cursor: string) => createHash("sha256").update(cursor).digest("hex");
export interface EuropePmcCursor { version: 1; queryKey: string; windows: Window[]; queuedThrough: string; }
const day = (time: number) => new Date(time).toISOString().slice(0, 10);
const validDay = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)
  && Number.isFinite(Date.parse(v)) && day(Date.parse(v)) === v;

export function europePmcQuery(url: string, from: string, to: string): string {
  const query = new URL(url).searchParams.get("query") || "";
  return `${query.replace(/\s*sort_date:[yn]\b/gi, "").replace(/FIRST_PDATE:\[[^\]]+\]/gi, `FIRST_PDATE:[${from} TO ${to}]`)} sort_date:y`;
}

// Older v1 windows may have no history. If present it contains only digests
// of the previous positions in this window, never its current position.
function validPosition(w: Window): boolean {
  const { recentCursorHashes: history = [] } = w;
  if (!Array.isArray(history) || history.length > 8
    || !history.every(h => typeof h === "string" && /^[a-f0-9]{64}$/.test(h))
    || new Set(history).size !== history.length) return false;
  if (w.cursor === "*") return w.read === 0 && w.hitCount === 0 && history.length === 0;
  return w.read > 0 && w.hitCount > 0 && !history.includes(cursorHash(w.cursor));
}

/** Validate the entire saved chain before the newest request. Dropping a damaged
 * window or trusting its query could lose earlier pages even if this run succeeds. */
function validProgress(saved: EuropePmcCursor, url: string): boolean {
  if (!Array.isArray(saved.windows) || !validDay(saved.queuedThrough)) return false;
  let previousEnd: string | undefined;
  for (const w of saved.windows) {
    if (!w || !validDay(w.from) || !validDay(w.to) || w.from > w.to
      || (previousEnd !== undefined && w.from !== previousEnd)
      || w.query !== europePmcQuery(url, w.from, w.to)
      || typeof w.cursor !== "string" || !w.cursor.trim()
      || !Number.isSafeInteger(w.read) || w.read < 0
      || !Number.isSafeInteger(w.hitCount) || w.hitCount < 0 || !validPosition(w)) return false;
    // The total can shrink between reads. A pending token may outlive that change.
    previousEnd = w.to;
  }
  return previousEnd === undefined || previousEnd === saved.queuedThrough;
}

// Check the configured URL before pageUrl normalizes or discards any keys.
// Only the public core search is eligible. Never replay custom requests.
function canReplayLatest(source: SourceRow): boolean {
  const c = source.config;
  if (!source.enabled || source.kind !== "json_list" || (c.method ?? "GET") !== "GET"
    || c.bodyJson != null || c.headers != null || c.mode != null) return false;
  const url = new URL(String(c.url)), params = url.searchParams;
  return url.origin === "https://www.ebi.ac.uk" && url.pathname === "/europepmc/webservices/rest/search"
    && !url.username && !url.password && !url.hash && params.size === 4 && !!params.get("query")?.trim()
    && params.get("format") === "json" && params.get("resultType") === "core" && params.get("pageSize") === "15";
}

function pageUrl(source: SourceRow, query: string, cursor: string): string {
  const url = new URL(String(source.config.url));
  url.searchParams.delete("sort_date");
  for (const [key, value] of Object.entries({ query, cursorMark: cursor, pageSize: "15", format: "json", resultType: "core" })) url.searchParams.set(key, value);
  return url.toString();
}

/** The newest page and a fixed window can overlap. Fill gaps only within
 * one unambiguous Europe PMC record. Check the entire group before filling
 * anything: a sparse row must not bridge two conflicting identifiers. */
function consolidatePages(candidates: Candidate[]): Candidate[] {
  const byUrl = new Map<string, Candidate[]>();
  const owners = new Map<string, Set<string>>();
  for (const row of candidates) {
    const group = byUrl.get(row.url) ?? [];
    group.push(row);
    byUrl.set(row.url, group);
    const doi = row.bibliography?.doi;
    if (doi) {
      const urls = owners.get(doi) ?? new Set<string>();
      urls.add(row.url);
      owners.set(doi, urls);
    }
  }
  const resolved = new Map<string, Candidate>();
  for (const [url, rows] of byUrl) {
    if (rows.length < 2) continue;
    const record = /^https:\/\/europepmc\.org\/article\/(?:MED\/([1-9]\d{0,11})|PMC\/PMC[1-9]\d*|PPR\/PPR[1-9]\d*)$/.exec(url);
    if (!record) continue;
    const first = rows[0];
    if (!first.title || rows.some(r => r.title !== first.title || !r.bibliography)) continue;
    const bibs = rows.map(r => r.bibliography!);
    if (record[1] && bibs.some(b => b.pmid !== record[1])) continue;
    const doi = bibs.find(b => b.doi)?.doi ?? null;
    const pmid = bibs.find(b => b.pmid)?.pmid ?? null;
    if (doi && owners.get(doi)!.size > 1) continue;
    if (bibs.some(b => (b.doi && b.doi !== doi) || (b.pmid && b.pmid !== pmid))) continue;
    // Never splice two abstracts or combine a date with another row's precision.
    // For competing nonempty values prefer the newest page, read first.
    const dated = rows.find(r => r.publishedAt) ?? rows.find(r => r.bibliography!.publishedDate) ?? first;
    const material = rows.find(r => materialBasis(r) === "abstract")
      ?? rows.find(r => r.bodyText?.trim() || r.excerpt?.trim()) ?? first;
    const authored = rows.find(r => r.bibliography!.authors.length) ?? first;
    resolved.set(url, {
      ...first,
      publishedAt: dated.publishedAt, raw: dated.raw,
      bodyText: material.bodyText, bodyStatus: material.bodyStatus, excerpt: material.excerpt,
      author: authored.author,
      bibliography: {
        doi, pmid, authors: authored.bibliography!.authors, publishedDate: dated.bibliography!.publishedDate,
        journal: bibs.find(b => b.journal)?.journal ?? null,
        publicationTypes: bibs.find(b => b.publicationTypes.length)?.publicationTypes ?? [],
        isPreprint: bibs.some(b => b.isPreprint),
      },
    });
  }
  // Preserve existing DOI ownership, ordering and conflict handling across URLs.
  const unique = new Map<string, Candidate>();
  for (const row of candidates) {
    const record = resolved.get(row.url) ?? row;
    unique.set(record.bibliography?.doi ?? record.url, record);
  }
  return [...unique.values()];
}

/** Three requests at most: newest page first, then saved fixed-date windows. The caller
 * commits the proposed cursor only after all candidates have been stored successfully.
 * Failed pages throw without altering source.cursor; partial inserts are safe to replay.
 */
export async function fetchEuropePmc(source: SourceRow, options: {
  now?: number; read?: (url: string) => Promise<Record<string, any>>;
  beforeLatestRetry?: () => Promise<void>;
  /** One-based request ordinal for this run, never the cursor or the URL. */
  onRequest?: (ordinal: number, latestRetry: boolean) => void;
} = {}): Promise<{ candidates: Candidate[]; cursor: EuropePmcCursor; detail: Record<string, unknown> }> {
  const now = options.now ?? Date.now(), today = day(now), from = day(now - 7 * 86_400_000);
  const queryKey = europePmcQuery(String(source.config.url), "DATE_FROM", "DATE_TO");
  const saved = source.cursor?.europePmc;
  // A changed source query starts a new bounded window instead of applying an old cursor to it.
  // All v1 keys include the sort directive. Unknown formats are not evidence
  // that the user changed the search. Keep the old boundary for inspection.
  if (saved != null && (saved.version !== 1 || typeof saved.queryKey !== "string" || !saved.queryKey.endsWith(" sort_date:y"))) {
    throw new FetchError("Europe PMC invalid saved progress");
  }
  const resume = saved?.queryKey === queryKey;
  if (resume && !validProgress(saved, String(source.config.url))) throw new FetchError("Europe PMC invalid saved progress");
  const state: EuropePmcCursor = resume ? structuredClone(saved) : { version: 1, queryKey, windows: [], queuedThrough: today };
  const makeWindow = (start: string, end: string): Window => ({ from: start, to: end, query: europePmcQuery(String(source.config.url), start, end), cursor: "*", read: 0, hitCount: 0 });
  if (!state.windows.length) {
    const recent = makeWindow(from, today);
    // A completed chain still has a coverage boundary. A long outage can
    // leave dates before the newest page's range, even with no pending token.
    if (state.queuedThrough < from) {
      const gap = makeWindow(state.queuedThrough, from);
      if (gap.query !== recent.query) state.windows.push(gap);
    }
    state.windows.push(recent);
    state.queuedThrough = today;
  } else if (state.queuedThrough < today) {
    // Date boundaries overlap deliberately: a repeated paper is a discovery, never a missing day.
    state.windows.push(makeWindow(state.queuedThrough, today)); state.queuedThrough = today;
  }
  const read = options.read ?? (url => fetchJsonData(source, url));
  // One replay may replace a continuation request. Page provenance and
  // cursor advancement count responses, never attempts.
  let requests = 0;
  const readPage = async (url: string) => {
    requests++;
    options.onRequest?.(requests, false);
    try {
      return await read(url);
    } catch (error) {
      if (requests !== 1 || !initialHeaderTimeout(error) || !canReplayLatest(source)) throw error;
      await options.beforeLatestRetry?.();
      requests++;
      options.onRequest?.(requests, true);
      return read(url);
    }
  };
  let pages = 0, seen = 0;
  const candidates: Candidate[] = [];
  const fetchPage = async (query: string, cursor: string, alreadyRead = 0) => {
    const url = pageUrl(source, query, cursor);
    const data = await readPage(url); pages++;
    if (!Array.isArray(data?.resultList?.result)) throw new FetchError("Europe PMC missing result list");
    const mapped = jsonListCandidates(source, data);
    if (mapped.length !== data.resultList.result.length) throw new FetchError("Europe PMC unmapped records; cursor retained");
    candidates.push(...mapped); seen += data.resultList.result.length;
    const rawHits = data.hitCount;
    const hitCount = typeof rawHits === "string" && /^\d+$/.test(rawHits) ? Number(rawHits) : rawHits;
    const count = data.resultList.result.length;
    if (!Number.isSafeInteger(hitCount) || hitCount < count || count > 15) throw new FetchError("Europe PMC invalid hit count");
    const token = data.nextCursorMark;
    const next = typeof token === "string" && token.trim() && token !== cursor && token !== "*" ? token : null;
    // Count rows in this fixed window only. A short page need not be the last one.
    if (alreadyRead + count < hitCount && (!next || !count)) {
      // An empty page cannot advance even with a fresh token. Only report a
      // fixed category, never the upstream token, response or window.
      if (!count) throw new FetchError("Europe PMC empty page before total");
      if (token == null) throw new FetchError("Europe PMC missing continuation cursor");
      if (typeof token !== "string") throw new FetchError("Europe PMC non-string cursor");
      if (!token.trim()) throw new FetchError("Europe PMC blank cursor");
      if (token === "*") throw new FetchError("Europe PMC restart cursor");
      throw new FetchError("Europe PMC unchanged cursor");
    }
    return { next, hitCount, count };
  };
  const advance = (window: Window, result: Awaited<ReturnType<typeof fetchPage>>) => {
    window.read += result.count; window.hitCount = result.hitCount;
    if (!result.count || !result.next) state.windows.shift();
    else {
      // Detect cycles across runs without copying old raw tokens or mixing date windows.
      const recent = Array.isArray(window.recentCursorHashes) ? window.recentCursorHashes.slice(-7) : [];
      if (window.cursor !== "*") recent.push(cursorHash(window.cursor));
      if (recent.includes(cursorHash(result.next))) throw new FetchError("Europe PMC missing continuation cursor: cycle");
      window.recentCursorHashes = recent;
      window.cursor = result.next;
    }
  };
  const latestQuery = europePmcQuery(String(source.config.url), from, today);
  const latest = await fetchPage(latestQuery, "*");
  // Reuse this page when it is exactly the start of the pending window.
  // A gap can end on request three. Reusing the page once costs no extra request.
  let canReuseLatest = true;
  while (state.windows.length) {
    const window = state.windows[0]!;
    if (canReuseLatest && window.query === latestQuery && window.cursor === "*") {
      canReuseLatest = false;
      advance(window, latest);
    } else {
      if (requests >= 3) break;
      advance(window, await fetchPage(window.query, window.cursor, window.read));
    }
  }
  const unique = consolidatePages(candidates);
  return { candidates: unique, cursor: state, detail: {
    provider: "europe-pmc", pages, ...(requests !== pages ? { requests } : {}), pageSize: 15, read: seen, duplicates: candidates.length - unique.length,
    latestHitCount: latest.hitCount, truncated: state.windows.length > 0,
    pendingWindows: state.windows.map(w => ({ from: w.from, to: w.to, read: w.read, hitCount: w.hitCount })),
  } };
}
