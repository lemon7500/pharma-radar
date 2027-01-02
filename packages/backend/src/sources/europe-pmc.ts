import type { EmptyPath } from "@aihot/contracts/source-fetch";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { FetchError, type Candidate, type SourceRow } from "./types.ts";
import { initialHeaderTimeout } from "../lib/http-fetch.ts";
import { fetchJsonData, jsonListCandidates } from "./json-list.ts";
import { materialBasis } from "../research/profile.ts";

interface Window {
  from: string; to: string; query: string; cursor: string; read: number; hitCount: number;
  recentCursorHashes?: string[];
  // Only positions observed by a supporting reader. A v1 rollback can leave gaps.
  recentRecordHashes?: string[];
  // Extra matches can veto an ordinary continuation, never prove coverage.
  earlierRecordHashes?: string[];
}
const recordLimit = 45; // Three pages. Never infer coverage of the full result set.
// One active window only. At most 915 additional SHA-256 digests (<64 KiB as JSON).
const historyLimit = 960;
const recordHash = (row: Candidate) => createHash("sha256").update("epmc-record\0").update(row.url).digest("hex");
const cursorHash = (cursor: string) => createHash("sha256").update(cursor).digest("hex");
export interface EuropePmcCursor {
  version: 1 | 2; queryKey: string; windows: Window[]; queuedThrough: string;
  recordHistory?: { format: "epmc-records"; read: number; retained: number };
}

// An older writer may retain the count but forget identities. Its existing
// version check must stop it before it can consume a protected checkpoint.
// A v1 import can be sparse: retained is not a claim of complete coverage.
function knownFormat(saved: EuropePmcCursor): boolean {
  if (saved.version === 1) return !Object.hasOwn(saved, "recordHistory");
  if (saved.version !== 2 || !Array.isArray(saved.windows)) return false;
  const head = saved.windows[0], history = saved.recordHistory;
  if (!history || !head || typeof head.cursor !== "string" || !head.cursor.trim()
    || !Number.isSafeInteger(head.read) || head.read < 1
    || history.read !== head.read || !Array.isArray(head.recentRecordHashes)
    || !head.recentRecordHashes.length || !validPosition(head)) return false;
  return isDeepStrictEqual(history, describeHistory(head));
}

function describeHistory(head: Window): NonNullable<EuropePmcCursor["recordHistory"]> {
  return {
    format: "epmc-records", read: head.read,
    retained: (head.recentRecordHashes?.length ?? 0) + (head.earlierRecordHashes?.length ?? 0),
  };
}

function checkpoint(state: EuropePmcCursor): EuropePmcCursor {
  const head = state.windows[0];
  if (head?.recentRecordHashes?.length) {
    state.version = 2;
    state.recordHistory = describeHistory(head);
  } else {
    state.version = 1;
    delete state.recordHistory;
  }
  return state;
}
const day = (time: number) => new Date(time).toISOString().slice(0, 10);
const validDay = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)
  && Number.isFinite(Date.parse(v)) && day(Date.parse(v)) === v;

function windowQuery(key: string, from: string, to: string): string {
  return key.replace(/FIRST_PDATE:\[[^\]]+\]/gi, "FIRST_PDATE:[" + from + " TO " + to + "]");
}

export function europePmcQuery(url: string, from: string, to: string): string {
  const query = new URL(url).searchParams.get("query") || "";
  return windowQuery(query.replace(/\s*sort_date:[yn]\b/gi, ""), from, to) + " sort_date:y";
}

function validHashes(values: unknown, limit: number): boolean {
  return Array.isArray(values) && values.length <= limit && new Set(values).size === values.length
    && Array.from(values).every(h => typeof h === "string" && /^[a-f0-9]{64}$/.test(h));
}

// Older v1 windows may have no history. If present it contains only digests
// of the previous positions in this window, never its current position.
function validPosition(w: Window): boolean {
  const { recentCursorHashes: history = [], recentRecordHashes: records = [] } = w;
  if (!validHashes(history, 8) || !validHashes(records, Math.min(recordLimit, w.read))) return false;
  const earlier = w.earlierRecordHashes;
  if (earlier !== undefined) {
    if (records.length !== recordLimit || !validHashes(earlier, Math.min(historyLimit, w.read) - recordLimit)
      || !earlier.length || new Set([...earlier, ...records]).size !== earlier.length + records.length) return false;
  }
  if (w.cursor === "*") return w.read === 0 && w.hitCount === 0 && history.length === 0;
  return w.read > 0 && w.hitCount > 0 && !history.includes(cursorHash(w.cursor));
}

/** Validate the entire saved chain before the newest request. Dropping a damaged
 * window or trusting its query could lose earlier pages even if this run succeeds. */
function validProgress(saved: EuropePmcCursor): boolean {
  // A dated query can equal a single saved window without being a valid key.
  if (windowQuery(saved.queryKey, "DATE_FROM", "DATE_TO") !== saved.queryKey) return false;
  if (!Array.isArray(saved.windows) || !validDay(saved.queuedThrough)) return false;
  // Only the head is consumed. Trusting a token on a later window could skip
  // its first pages once it reaches the front, even with a valid query and date.
  let previousEnd: string | undefined;
  for (const w of saved.windows) {
    if (!w || !validDay(w.from) || !validDay(w.to) || w.from > w.to
      || (previousEnd !== undefined && (w.from !== previousEnd || w.read !== 0 || w.earlierRecordHashes !== undefined))
      || w.query !== windowQuery(saved.queryKey, w.from, w.to)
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
// Older packs supplied sort_date separately. pageUrl drops that option
// and europePmcQuery adds it to the expression. Only recognize the original
// field mapping, not customized lists or multiple date conditions.
const legacyKeys = new Set(["url", "itemsPath", "titlePaths", "summaryPaths", "summaryIsBody", "authorPaths",
  "publishedAtPath", "urlTemplate", "externalIdPath", "_aihot", "preliminaryIndex"]);

function searchProfile(source: SourceRow): "standard" | "legacy" | null {
  const c = source.config;
  if (!source.enabled || source.kind !== "json_list" || (c.method ?? "GET") !== "GET"
    || c.bodyJson != null || c.headers != null || c.mode != null) return null;
  const url = new URL(String(c.url)), params = url.searchParams;
  const query = params.get("query") ?? "";
  if (url.origin !== "https://www.ebi.ac.uk" || url.pathname !== "/europepmc/webservices/rest/search"
    || url.username || url.password || url.hash || !query.trim() || params.get("format") !== "json"
    || params.get("resultType") !== "core" || params.get("pageSize") !== "15") return null;
  if (params.size === 4) return "standard";
  if (params.size !== 5 || params.get("sort_date") !== "y" || /sort_date/i.test(query)
    || !query.endsWith(" AND FIRST_PDATE:[NOW-7DAYS TO NOW]") || query.match(/FIRST_PDATE/gi)?.length !== 1
    || !Object.keys(c).every(k => legacyKeys.has(k)) || c.itemsPath !== "resultList.result"
    || c.urlTemplate !== "https://europepmc.org/article/{source}/{id}" || c.externalIdPath !== "id"
    || c.publishedAtPath !== "firstPublicationDate" || !isDeepStrictEqual(c.authorPaths, ["authorString"])
    || !isDeepStrictEqual(c.titlePaths, ["title"]) || !isDeepStrictEqual(c.summaryPaths, ["abstractText"])
    || c.summaryIsBody !== true) return null;
  return "legacy";
}

function hasSingleSubject(text: string): boolean {
  if (/^[\w.-]+$/.test(text)) return true;
  if (!text.startsWith("(") || !text.endsWith(")") || text.includes("\\")) return false;
  let depth = 0, quoted = false;
  for (const char of text.slice(1, -1)) {
    if (char === '"') quoted = !quoted;
    else if (!quoted && char === "(") depth++;
    else if (!quoted && char === ")" && --depth < 0) return false;
  }
  return !quoted && depth === 0;
}

function pageUrl(source: SourceRow, query: string, cursor: string): string {
  const url = new URL(String(source.config.url));
  url.searchParams.delete("sort_date");
  for (const [key, value] of Object.entries({ query, cursorMark: cursor, pageSize: "15", format: "json", resultType: "core" })) url.searchParams.set(key, value);
  return url.toString();
}

interface StoredRecord { sameSource: boolean; url: string; doi: string | null; pmid: string | null; }
type ReadOwners = (urls: string[]) => Promise<StoredRecord[]>;

/** A MED entry and its PMC mirror can share a DOI. The write path correctly
 * ignores another URL, so dropping the owner's row here would lose updates.
 * Select an intact owner row only for an unambiguous pair. Never copy fields
 * across URLs or change first-import policy. The locked write rechecks identity. */
async function preferStoredRecords(
  unique: Map<string, Candidate>, byUrl: Map<string, Candidate[]>, owners: Map<string, Set<string>>,
  readOwners: ReadOwners,
) {
  const pairs = new Map<string, Candidate[]>();
  for (const [doi, urls] of owners) {
    if (urls.size !== 2) continue;
    const rows = [...urls].flatMap(url => byUrl.get(url)!);
    const first = rows[0]!;
    const pmid = first.bibliography?.pmid;
    if (!pmid || !/^[1-9]\d{0,11}$/.test(pmid) || !urls.has("https://europepmc.org/article/MED/" + pmid)
      || ![...urls].some(url => /^https:\/\/europepmc\.org\/article\/PMC\/PMC[1-9]\d*$/.test(url))) continue;
    if (!first.title || rows.some(r => r.title !== first.title || r.bibliography?.doi !== doi
      || r.bibliography.pmid !== pmid)) continue;
    pairs.set(doi, rows);
  }
  if (!pairs.size) return;
  const stored = await readOwners([...pairs.keys()].flatMap(doi => [...owners.get(doi)!]));
  for (const [doi, rows] of pairs) {
    const matches = stored.filter(r => owners.get(doi)!.has(r.url));
    // Another source may already own the second URL under a different DOI.
    // Leave the normal conflict checks in control of any ambiguous pair.
    if (matches.length !== 1 || !matches[0]!.sameSource) continue;
    const match = matches[0]!;
    if (match.doi !== doi || match.pmid !== rows[0]!.bibliography!.pmid) continue;
    const own = rows.filter(r => r.url === match.url);
    // Publication types may differ on the mirror. Only use the owner's own
    // record, and keep any preprint warning from repeats of that exact URL.
    const record = own.find(r => materialBasis(r) === "abstract") ?? own[0]!;
    unique.set(doi, own.some(r => r.bibliography?.isPreprint)
      ? { ...record, bibliography: { ...record.bibliography!, isPreprint: true } } : record);
  }
}

// Inspect all rows before DOI de-duplication. A sparse repeat may connect two
// contradictory records. Quarantine only that connected group, in either order.
// Each scan is bounded to three pages of fifteen records.
const medNumber = (url: string) => /^https:\/\/europepmc\.org\/article\/MED\/([1-9]\d{0,11})$/.exec(url)?.[1];

function partitionIdentities(rows: Candidate[], invalid: Set<Candidate>) {
  const byKey = new Map<string, Candidate[]>();
  const keys = (row: Candidate) => {
    const b = row.bibliography;
    const ids = ["url:" + row.url];
    if (b?.doi) ids.push("doi:" + b.doi);
    const link = medNumber(row.url);
    if (link) ids.push("pmid:" + link);
    if (b?.pmid && b.pmid !== link) ids.push("pmid:" + b.pmid);
    return ids;
  };
  for (const row of rows) {
    for (const key of keys(row)) {
      const group = byKey.get(key) ?? [];
      group.push(row);
      byKey.set(key, group);
    }
  }
  const seen = new Set<Candidate>(), rejected = new Set<Candidate>();
  for (const row of rows) {
    if (seen.has(row)) continue;
    const group = new Set([row]);
    const dois = new Set<string>(), pmids = new Set<string>();
    let inconsistent = false;
    for (const member of group) {
      seen.add(member);
      const b = member.bibliography;
      if (invalid.has(member)) inconsistent = true;
      if (b?.doi) dois.add(b.doi);
      const link = medNumber(member.url);
      if (link) pmids.add(link);
      if (b?.pmid) pmids.add(b.pmid);
      for (const key of keys(member)) {
        for (const other of byKey.get(key) ?? []) group.add(other);
        byKey.delete(key);
      }
    }
    if (inconsistent || dois.size > 1 || pmids.size > 1) {
      for (const member of group) rejected.add(member);
    }
  }
  return {
    accepted: rows.filter(row => !rejected.has(row)),
    conflicts: new Set([...rejected].map(row => row.bibliography?.doi ?? row.url)).size,
  };
}

/** The newest page and a fixed window can overlap. Fill gaps only within
 * one unambiguous Europe PMC record. Check the entire group before filling
 * anything: a sparse row must not bridge two conflicting identifiers. */
// A literal print day can resolve an overlap within this response. It
// cannot promote a previously held paper into the electronic priority path.
function explicitPrintDay(row: Candidate, info: unknown): boolean {
  const date = row.bibliography?.publishedDate;
  if (!date || !date.endsWith("-01") || !info || typeof info !== "object") return false;
  const j = info as Record<string, unknown>;
  const [year, month] = date.split("-");
  const label = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ")[Number(month) - 1];
  const printed = typeof j.dateOfPublication === "string" ? j.dateOfPublication.trim().toLowerCase() : "";
  return !!label && j.printPublicationDate === date
    && (printed === year + " " + label + " 1" || printed === year + " " + label + " 01")
    && (j.yearOfPublication == null || j.yearOfPublication === year || j.yearOfPublication === Number(year))
    && (j.monthOfPublication == null || j.monthOfPublication === Number(month)
      || j.monthOfPublication === month || j.monthOfPublication === String(Number(month)));
}

async function consolidatePages(candidates: Candidate[], printed: Set<Candidate>, readOwners?: ReadOwners): Promise<Candidate[]> {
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
    if (rows.some(r => !r.bibliography)) continue;
    const bibs = rows.map(r => r.bibliography!);
    if (record[1] && bibs.some(b => b.pmid !== record[1])) continue;
    const doi = bibs.find(b => b.doi)?.doi ?? null;
    const pmid = bibs.find(b => b.pmid)?.pmid ?? null;
    if (bibs.some(b => (b.doi && b.doi !== doi) || (b.pmid && b.pmid !== pmid))) continue;
    // Each row belongs to this fetch. Clear disputed MED dates before selecting
    // an owner, even if different titles or a mirror prevent merging fields.
    if (record[1] && new Set(bibs.map(b => b.publishedDate).filter(Boolean)).size > 1) {
      for (const r of rows) {
        delete r.confirmedPmcDay;
        r.publishedAt = null;
        r.bibliography = { ...r.bibliography!, publishedDate: null };
        r.raw = { ...r.raw as object, publicationTime: null, pmcDayConflict: true };
        r.backfill = "pmc-day-conflict";
      }
    } else if (record[1] && rows.some(r => r.backfill === "pmc-issue-month")) {
      // A duplicate without the journal label cannot corroborate day 01.
      // Keep an independently confirmed electronic day, in either page order.
      for (const r of rows) {
        if (r.confirmedPmcDay || printed.has(r) || (r.bibliography!.publishedDate && !r.bibliography!.publishedDate.endsWith("-01"))) continue;
        r.publishedAt = null;
        r.bibliography = { ...r.bibliography!, publishedDate: null };
        r.raw = { ...r.raw as object, publicationTime: null, pmcIssueMonth: true };
        r.backfill = "pmc-issue-month";
      }
    }
    const first = rows[0];
    if (!first.title || rows.some(r => r.title !== first.title)) continue;
    if (doi && owners.get(doi)!.size > 1) continue;
    // Never splice two abstracts or combine a date with another row's precision.
    const dated = rows.find(r => r.confirmedPmcDay && r.publishedAt)
      ?? rows.find(r => r.publishedAt) ?? rows.find(r => r.bibliography!.publishedDate)
      ?? rows.find(r => r.backfill === "pmc-issue-month") ?? first;
    const material = rows.find(r => materialBasis(r) === "abstract")
      ?? rows.find(r => r.bodyText?.trim() || r.excerpt?.trim()) ?? first;
    const authored = rows.find(r => r.bibliography!.authors.length) ?? first;
    const { backfill: _firstBackfill, confirmedPmcDay: _firstConfirmation, ...base } = first;
    resolved.set(url, {
      ...base, ...(dated.backfill ? { backfill: dated.backfill } : {}),
      ...(dated.confirmedPmcDay ? { confirmedPmcDay: true } : {}),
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
  if (readOwners) await preferStoredRecords(unique, byUrl, owners, readOwners);
  return [...unique.values()];
}

// Keep the newest page's own dated MED abstract, never a merged row. A
// different date query may confirm it once, without changing any field.
function standaloneLatest(rows: Candidate[], count: number, now: number, overlap?: { from: string; to: string }): Candidate[] {
  return rows.slice(0, count).filter((row, i) => {
    const b = row.bibliography;
    if (!b?.doi || !b.pmid || !/^[1-9]\d{0,11}$/.test(b.pmid) || b.isPreprint
      || row.url !== "https://europepmc.org/article/MED/" + b.pmid
      || !row.title.trim() || !row.publishedAt || !b.publishedDate
      || !(row.publishedAt.getTime() <= now) || row.publishedAt.toISOString().slice(0, 10) !== b.publishedDate
      || !row.bodyText || materialBasis(row) !== "abstract") return false;
    const matches = rows.filter((other, j) => j !== i && (other.url === row.url
      || other.bibliography?.doi === b.doi || other.bibliography?.pmid === b.pmid));
    if (!matches.length) return true;
    return !!overlap && matches.length === 1 && rows.indexOf(matches[0]) >= count
      && overlap.from <= b.publishedDate && b.publishedDate <= overlap.to
      && isDeepStrictEqual(row, matches[0]);
  });
}

// Keep only bounded diagnostics. Never persist the request, an identifier or the response.
export type SavedEmpty = {
  total: "decreased" | "unchanged" | "increased";
  echo: "matched" | "incomplete";
  token: "absent" | "present";
  eligibleLatest: number | null;
  replay: "none" | "requested" | "empty-again" | "rows";
};

function inspectPage(data: Record<string, any>, query: string, cursor: string) {
  if (!Array.isArray(data?.resultList?.result)) throw new FetchError("Europe PMC missing result list");
  // If Europe PMC echoes the requested position or search, both must match.
  // All first pages share the same cursor across different date windows.
  const echo = data.request;
  if (echo != null && ((Object.hasOwn(echo, "cursorMark") && echo.cursorMark !== cursor)
    || (Object.hasOwn(echo, "queryString") && echo.queryString !== query))) {
    throw new FetchError("Europe PMC response cursor mismatch");
  }
  const rawHits = data.hitCount;
  const hitCount = typeof rawHits === "string" && /^\d+$/.test(rawHits) ? Number(rawHits) : rawHits;
  const count = data.resultList.result.length;
  if (!Number.isSafeInteger(hitCount) || hitCount < count || count > 15) throw new FetchError("Europe PMC invalid hit count");
  const token = data.nextCursorMark;
  const next = typeof token === "string" && token.trim() && token !== cursor && token !== "*" ? token : null;
  const exact = echo?.cursorMark === cursor && echo?.queryString === query
    && echo?.pageSize === 15 && echo?.resultType === "core";
  return { count, hitCount, token, next, exact };
}

// The same saved position must still cover the original window. A response
// to this extra read cannot silently shrink, expand or close a pending scan.
function validateRecoveredPage(data: Record<string, any>, page: ReturnType<typeof inspectPage>, prior: Window) {
  const end = prior.read + page.count;
  if (page.hitCount !== prior.hitCount || end > prior.hitCount) throw new FetchError("Europe PMC invalid hit count");
  if (end < prior.hitCount ? !page.next || page.next.trim() !== page.next : page.token != null) throw new FetchError("Europe PMC invalid replay cursor");
  const ids = new Set<string>();
  for (const row of data.resultList.result) {
    if (!validDay(row?.firstPublicationDate) || row.firstPublicationDate < prior.from || row.firstPublicationDate > prior.to
      || typeof row.source !== "string" || !/^[A-Z]+$/.test(row.source)
      || typeof row.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(row.id)
      || (row.source === "MED" && (!/^[1-9]\d{0,11}$/.test(row.id) || (row.pmid != null && row.pmid !== row.id)))) {
      throw new FetchError("Europe PMC invalid replay records");
    }
    ids.add(row.source + "/" + row.id);
  }
  if (ids.size !== page.count) throw new FetchError("Europe PMC invalid replay records");
}

// Only a validated saved-window interruption can produce this failure.
class EmptySavedContinuation extends FetchError {}

// A saved-window outage may outlast a paper's stay on the newest page.
// The response status must come from the HTTP adapter, never from error text.
export function canKeepLatestAfter(error: unknown): error is Error {
  if (error instanceof EmptySavedContinuation) return true;
  if (error instanceof FetchError) return error.status === 503;
  return error instanceof Error && error.name === "TimeoutError";
}

/** Three requests at most: newest page first, then saved fixed-date windows. The caller
 * commits the proposed cursor only after all candidates have been stored successfully.
 * Failed pages throw without altering source.cursor; partial inserts are safe to replay.
 */
export async function fetchEuropePmc(source: SourceRow, options: {
  now?: number; read?: (url: string) => Promise<Record<string, any>>;
  /** Validate ownership before either a header retry or a saved-position recheck. */
  beforeLatestRetry?: () => Promise<void>;
  onEmptyPath?: (path: EmptyPath) => void;
  onSavedEmpty?: (detail: SavedEmpty) => void;
  /** One-based request ordinal for this run, never the cursor or the URL. */
  onRequest?: (ordinal: number, latestRetry: boolean) => void;
  onLatestPageIssue?: (ordinal: number) => void;
  readOwners?: ReadOwners;
  /** Strictly additive recovery. No cursor or raw response crosses this boundary. */
  onContinuationInterruption?: (rows: Candidate[]) => void;
} = {}): Promise<{ candidates: Candidate[]; cursor: EuropePmcCursor; detail: Record<string, unknown> }> {
  const now = options.now ?? Date.now(), today = day(now), from = day(now - 7 * 86_400_000);
  const queryKey = europePmcQuery(String(source.config.url), "DATE_FROM", "DATE_TO");
  const saved = source.cursor?.europePmc;
  // A changed source query starts a new bounded window instead of applying an old cursor to it.
  // All v1 keys include the sort directive. Unknown formats are not evidence
  // that the user changed the search. Keep the old boundary for inspection.
  if (saved != null && (!knownFormat(saved) || typeof saved.queryKey !== "string" || !saved.queryKey.endsWith(" sort_date:y"))) {
    throw new FetchError("Europe PMC invalid saved progress");
  }
  const resume = saved?.queryKey === queryKey;
  // Check a protected chain against its own canonical key even if the source changed.
  if ((resume || saved?.version === 2) && !validProgress(saved)) throw new FetchError("Europe PMC invalid saved progress");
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
  const profile = searchProfile(source);
  // A saved history must not be consumed with a mapping that skips deduplication.
  const trackRecords = profile !== null && source.config.itemsPath === "resultList.result"
    && source.config.urlTemplate === "https://europepmc.org/article/{source}/{id}";
  if (!trackRecords && state.windows.some(w => w.earlierRecordHashes !== undefined || w.recentRecordHashes?.length)) {
    throw new FetchError("Europe PMC invalid saved progress");
  }
  // Limit the date check to a single mandatory range appended to one grouped
  // expression or a simple search term. An optional OR date is not a bound.
  const dateSuffix = " AND FIRST_PDATE:[DATE_FROM TO DATE_TO] sort_date:y";
  const dated = trackRecords && source.config.publishedAtPath === "firstPublicationDate"
    && queryKey.endsWith(dateSuffix) && queryKey.match(/FIRST_PDATE/gi)?.length === 1
    && hasSingleSubject(queryKey.slice(0, -dateSuffix.length));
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
      if (requests !== 1 || !initialHeaderTimeout(error) || profile !== "standard") throw error;
      await options.beforeLatestRetry?.();
      requests++;
      options.onRequest?.(requests, true);
      return read(url);
    }
  };
  let pages = 0, seen = 0, latestCount = 0;
  const confirmedLatest = new Set<Candidate>();
  const printed = new Set<Candidate>();
  const invalidIdentifiers = new Set<Candidate>();
  let latestHasUnread = false, latestEcho = false;
  let secondWindow: Window | undefined;
  const candidates: Candidate[] = [];
  const fetchPage = async (query: string, cursor: string, alreadyRead = 0) => {
    const url = pageUrl(source, query, cursor);
    let data: Awaited<ReturnType<typeof read>>;
    try {
      data = await readPage(url);
    } catch (error) {
      // A completed scan leaves no pending window. Its next scan can still
      // fail after the first page. Only trust a real continuation of that
      // same latest query, without a gap in the saved coverage.
      const active = state.windows[0];
      const freshContinuation = latestHasUnread && resume && !saved.windows.length && saved.queuedThrough >= from
        && saved.queuedThrough <= today && query === latestQuery && cursor !== "*"
        && active && alreadyRead > 0 && alreadyRead < active.hitCount;
      if (latestCount && resume && (saved.windows.length || freshContinuation) && canKeepLatestAfter(error)) {
        // Only a third request continuing the same, still-unread second
        // window can corroborate the first page. Repeats within one query,
        // an exhausted window or an unrelated next request remain ambiguous.
        const overlap = pages === 2 && active && active === secondWindow && query !== latestQuery
          && cursor !== "*" && alreadyRead > 0 && alreadyRead < active.hitCount
          ? { from: active.from > from ? active.from : from, to: active.to < today ? active.to : today }
          : undefined;
        const safe = new Set(partitionIdentities(candidates, invalidIdentifiers).accepted);
        options.onContinuationInterruption?.(standaloneLatest(candidates, latestCount, now, overlap).filter(row => safe.has(row)));
      }
      throw error;
    }
    pages++;
    if (pages === 2) secondWindow = state.windows[0];
    let page = inspectPage(data, query, cursor);
    if (pages === 1) latestEcho = page.exact && (page.token == null || (!!page.next && page.next.trim() === page.next));
    const prior: Window | undefined = resume ? saved.windows[0] : undefined;
    let recoveredPage: SavedEmpty | undefined;
    const canonical = profile !== null;
    // An empty reply reporting fewer records cannot establish coverage of
    // an outstanding position, even if the new total is at or below "read".
    const active = state.windows[0];
    if (canonical && pages > 1 && !page.count && active && active.read < active.hitCount
      && cursor !== "*" && page.hitCount < active.hitCount) {
      options.onSavedEmpty?.({ total: "decreased", echo: latestEcho && page.exact ? "matched" : "incomplete",
        token: page.token == null ? "absent" : "present", eligibleLatest: null, replay: "none" });
      throw new FetchError("Europe PMC empty after total decrease");
    }
    // Record the actual second response, not a guess from an error message.
    // A retry of the newest request and an independent third request are out of scope.
    if (requests === 2 && pages === 2 && !page.count && alreadyRead < page.hitCount) {
      const position = cursor === "*" ? "start" : query === latestQuery ? "latest"
        : prior && prior.query === query && prior.cursor === cursor && prior.read === alreadyRead
          ? alreadyRead >= prior.hitCount ? "boundary" : "saved"
          : null;
      if (position && (position !== "saved" || !canonical)) {
        options.onEmptyPath?.({ profile: profile ?? "other", position });
      }
    }
    if (pages === 2 && prior && cursor !== "*" && query !== latestQuery
      && query === prior.query && cursor === prior.cursor && alreadyRead === prior.read
      && alreadyRead > 0 && alreadyRead <= prior.hitCount && !page.count && alreadyRead < page.hitCount) {
      // A full page count may still leave a cursor. If the old total has since grown,
      // require the entire saved identity set before considering a newer, unrelated row.
      const boundary = alreadyRead === prior.hitCount;
      const accepted = new Set(partitionIdentities(candidates, invalidIdentifiers).accepted);
      const rows = standaloneLatest(candidates, latestCount, now).filter(row => {
        const date = row.bibliography?.publishedDate;
        return accepted.has(row) && confirmedLatest.has(row) && date && date >= from && date <= today && date > saved.queuedThrough
          && (!boundary || (prior.recentRecordHashes?.length === prior.read && !prior.recentRecordHashes.includes(recordHash(row))));
      });
      const diagnostic: SavedEmpty = {
        total: page.hitCount === prior.hitCount ? "unchanged" : page.hitCount > prior.hitCount ? "increased" : "decreased",
        echo: latestEcho && page.exact ? "matched" : "incomplete", token: page.token == null ? "absent" : "present",
        eligibleLatest: rows.length, replay: "none",
      };
      if (canonical && !boundary) options.onSavedEmpty?.(diagnostic);
      let independent = page.token == null && page.hitCount === prior.hitCount && (!canonical || diagnostic.echo === "matched");
      if (requests === 2 && canonical && source.cursor?.initializedAt && !source.config.detail && !source.config.itemUrlPrefixRewrite
        && source.config.itemsPath === "resultList.result" && source.config.publishedAtPath === "firstPublicationDate"
        && source.config.urlTemplate === "https://europepmc.org/article/{source}/{id}"
        && diagnostic.echo === "matched" && page.token == null && page.hitCount >= prior.hitCount
        && (!boundary || (rows.length > 0 && prior.cursor === prior.cursor.trim()))) {
        // Recheck ownership without holding a DB lock across the third request.
        // Do not enter the ordinary outage path if this confirmation fails.
        await options.beforeLatestRetry?.();
        options.onSavedEmpty?.({ ...diagnostic, replay: "requested" });
        const firstTotal = page.hitCount;
        data = await readPage(url);
        page = inspectPage(data, query, cursor);
        if (!page.exact) throw new FetchError("Europe PMC response cursor mismatch");
        if (page.count) {
          // A contradictory replay at an already consumed boundary cannot close the window.
          if (boundary) throw new FetchError("Europe PMC inconsistent window count");
          validateRecoveredPage(data, page, prior);
          // The persisted count alone cannot reconcile conflicting replies at one cursor.
          if (page.hitCount !== firstTotal) throw new FetchError("Europe PMC inconsistent window count");
          // The additional history may have gaps after a rollback. Do not
          // use it to authorize a contradictory replay.
          if ((profile === "legacy" || prior.read > recordLimit) && prior.recentRecordHashes?.length !== prior.read) {
            throw new FetchError("Europe PMC incomplete replay history");
          }
          recoveredPage = diagnostic;
        } else {
          if (page.hitCount !== firstTotal || page.token != null) throw new FetchError("Europe PMC inconsistent replay");
          options.onSavedEmpty?.({ ...diagnostic, replay: "empty-again" });
          independent = true;
        }
      }
      if (!page.count && independent && rows.length) {
        options.onContinuationInterruption?.(rows);
        throw new EmptySavedContinuation("Europe PMC empty page before total");
      }
    }
    const { count, hitCount, next, token } = page;
    if (dated) {
      // Check the raw first publication day before mapping or accepting this
      // page as corroboration for another one. An omitted field remains indexable.
      const bounds = pages === 1 ? { from, to: today } : active;
      for (const item of data.resultList.result) {
        if (item == null || !Object.hasOwn(item, "firstPublicationDate")) continue;
        const date = item.firstPublicationDate;
        if (!bounds || !validDay(date) || date < bounds.from || date > bounds.to) {
          throw new FetchError("Europe PMC response cursor mismatch");
        }
      }
    }
    const mapped = jsonListCandidates(source, data);
    if (mapped.length !== data.resultList.result.length) throw new FetchError("Europe PMC unmapped records; cursor retained");
    // Legacy listings may have a fixed MED template and omit both source
    // and PMID. Keep the index, but never invent an identifier for it.
    mapped.forEach((row, i) => {
      const med = medNumber(row.url);
      const item = data.resultList.result[i];
      if (item?.source === "MED" && source.config.publishedAtPath === "firstPublicationDate"
        && item.firstPublicationDate === row.bibliography?.publishedDate
        && explicitPrintDay(row, item.journalInfo)) printed.add(row);
      if (med && (item?.source != null || item?.pmid != null)
        && (med !== row.bibliography?.pmid || (item?.source === "MED" && String(item.id) !== med))) {
        invalidIdentifiers.add(row);
      }
    });
    // Keep the raw date check tied to the same row. No response body or token
    // needs to be carried across requests.
    const config = source.config;
    if (pages === 1 && config.itemsPath === "resultList.result" && config.publishedAtPath === "firstPublicationDate"
      && isDeepStrictEqual(config.titlePaths, ["title"]) && isDeepStrictEqual(config.summaryPaths, ["abstractText"])) {
      mapped.forEach((row, i) => {
        const item = data.resultList.result[i];
        if (item?.source === "MED" && typeof item.id === "string" && item.id === row.bibliography?.pmid
          && typeof item.title === "string" && typeof item.abstractText === "string"
          && item.firstPublicationDate === item.electronicPublicationDate
          && item.firstPublicationDate === row.bibliography?.publishedDate) confirmedLatest.add(row);
      });
    }
    if (recoveredPage && (mapped.some((row, i) => {
      const item = data.resultList.result[i];
      return row.url !== "https://europepmc.org/article/" + item.source + "/" + item.id
        || (item.source === "MED" && row.bibliography?.pmid !== item.id);
    }) || partitionIdentities([...candidates, ...mapped], invalidIdentifiers).conflicts)) {
      throw new FetchError("Europe PMC invalid replay records");
    }
    candidates.push(...mapped); seen += data.resultList.result.length;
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
    // Use the exact mapped URL, so a numeric ID and its text form agree.
    // An exhausted search may echo its position, including a trailing empty page.
    const samePosition = token === cursor && (cursor !== "*" || !count);
    // The last nonempty page may still advertise a continuation. An
    // empty reply at that boundary must confirm the requested position
    // without advertising another one. Do not drop the pending window.
    if (trackRecords && !count && alreadyRead === hitCount) {
      if (cursor !== "*" && !page.exact) throw new FetchError("Europe PMC response cursor mismatch");
      if (next) throw new FetchError("Europe PMC invalid end token");
    }
    const ids = trackRecords
      ? mapped.map(row => recordHash(row))
      : undefined;
    return { next, hitCount, count, ids, recoveredPage, badEnd: token != null && !next && !samePosition };
  };
  const byWindow = new Map<Window, Set<string>>();
  const advance = (window: Window, result: Awaited<ReturnType<typeof fetchPage>>) => {
    // An independent latest page is not part of a saved scan. Only count
    // identities when consuming a page into this exact window, including
    // a latest page reused as its start. Adjacent date windows may overlap.
    if (result.ids) {
      const end = window.read + result.count;
      if (!Number.isSafeInteger(end) || end > result.hitCount
        || (window.read < window.hitCount && result.hitCount < window.hitCount)) {
        throw new FetchError("Europe PMC inconsistent window count");
      }
      if (result.next && result.next.trim() !== result.next) throw new FetchError("Europe PMC padded window token");
      if (end === result.hitCount && result.badEnd) throw new FetchError("Europe PMC invalid end token");
      // Keep all saved identities in memory until this round finishes. Evict
      // only from the checkpoint, so a later page cannot replay the oldest.
      const seen = byWindow.get(window) ?? new Set([
        ...(window.earlierRecordHashes ?? []), ...(window.recentRecordHashes ?? []),
      ]);
      for (const id of result.ids) {
        if (seen.has(id)) throw new FetchError("Europe PMC duplicate window record");
        seen.add(id);
      }
      if (result.recoveredPage) {
        // Even a short v2 scan may lack the prefix imported from v1. Report
        // known duplicates first, but never count an unverifiable replay.
        if (state.version === 2 && window.recentRecordHashes?.length !== window.read) {
          throw new FetchError("Europe PMC incomplete replay history");
        }
        options.onSavedEmpty?.({ ...result.recoveredPage, replay: "rows" });
      }
      byWindow.set(window, seen);
      if (result.next) {
        const hashes = [...seen];
        window.recentRecordHashes = hashes.slice(-recordLimit);
        const earlier = hashes.slice(-historyLimit, -recordLimit);
        if (earlier.length) window.earlierRecordHashes = earlier;
      }
    }
    window.read += result.count; window.hitCount = result.hitCount;
    if (!result.count || !result.next) state.windows.shift();
    else {
      // Detect cycles across runs without copying old raw tokens or mixing date windows.
      const history = window.recentCursorHashes ?? [];
      if (history.includes(cursorHash(result.next))) throw new FetchError("Europe PMC missing continuation cursor: cycle");
      const recent = history.slice(-7);
      if (window.cursor !== "*") recent.push(cursorHash(window.cursor));
      window.recentCursorHashes = recent;
      window.cursor = result.next;
    }
  };
  const latestQuery = europePmcQuery(String(source.config.url), from, today);
  const latest = await fetchPage(latestQuery, "*");
  const latestOrdinal = requests;
  latestCount = latest.count;
  latestHasUnread = latest.count < latest.hitCount && !!latest.next;
  // Reuse this page when it is exactly the start of the pending window.
  // A gap can end on request three. Reusing the page once costs no extra request.
  let canReuseLatest = true;
  while (state.windows.length) {
    const window = state.windows[0]!;
    if (canReuseLatest && window.query === latestQuery && window.cursor === "*") {
      canReuseLatest = false;
      // The page can be consumed after a gap, long after its request.
      // Attribute validation failures to the original request without
      // counting a new request or blocking an unfinished gap in advance.
      try {
        advance(window, latest);
      } catch (error) {
        if (error instanceof FetchError && requests !== latestOrdinal) options.onLatestPageIssue?.(latestOrdinal);
        throw error;
      }
    } else {
      if (requests >= 3) break;
      advance(window, await fetchPage(window.query, window.cursor, window.read));
    }
  }
  const { accepted, conflicts } = partitionIdentities(candidates, invalidIdentifiers);
  const unique = await consolidatePages(accepted, printed, options.readOwners);
  return { candidates: unique, cursor: checkpoint(state), detail: {
    provider: "europe-pmc", pages, ...(requests !== pages ? { requests } : {}), pageSize: 15, read: seen, duplicates: candidates.length - unique.length - conflicts,
    ...(conflicts ? { bibliographyConflicts: conflicts } : {}),
    latestHitCount: latest.hitCount, truncated: state.windows.length > 0,
    pendingWindows: state.windows.map(w => ({ from: w.from, to: w.to, read: w.read, hitCount: w.hitCount })),
  } };
}
