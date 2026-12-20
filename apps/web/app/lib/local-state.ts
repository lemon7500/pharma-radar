// Reader records stay in this browser; the reading list separately queries public status by item ID.
// Keep the keys and formats once readers have data under them. Reader actions report failed writes.
import { useSyncExternalStore } from "react";
import { beijingDate, isValidDate } from "@aihot/contracts/time";
import { publicationTime, type PublicationTime } from "@aihot/contracts/publication-time";

export const KEYS = {
  starred: "aihot-starred-items",
  read: "aihot-read-items",
  theme: "aihot-theme",
  changelogSeen: "aihot-changelog-seen-version",
  feedbackDraft: "aihot-feedback-draft-v1",
} as const;

export const STARRED_LIMIT = 500;
export const READ_LIMIT = 5000;
export const IMPORT_MAX_CHARS = 2_000_000;
const ID_PATTERN = /^[a-zA-Z0-9_-]{1,80}$/;

export interface LocalStarredItem {
  id: string;
  title: string;
  summary: string | null;
  sourceName: string;
  savedAt: string;
  /** V1 keeps a readable fallback timestamp for older clients. It is not a known save time. */
  savedAtUnknown?: true;
  publishedAt: string | null;
  publishedDate?: string | null;
  publicationTime?: PublicationTime;
  score: number | null;
  aiSelected: boolean;
}

function storage(kind: "local" | "session"): Storage | null {
  try {
    const s = kind === "local" ? window.localStorage : window.sessionStorage;
    return s;
  } catch {
    return null;
  }
}

function readRaw(key: string, kind: "local" | "session" = "local"): string | null {
  try {
    return storage(kind)?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function writeRaw(key: string, value: string | null, kind: "local" | "session" = "local"): boolean {
  try {
    const s = storage(kind);
    if (!s) return false;
    if (value === null) s.removeItem(key);
    else s.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

// --- change notification (same tab via events, other tabs via the storage event) ---
const listeners = new Map<string, Set<() => void>>();
let subscribers = 0;
function emit(key?: string) {
  for (const [subscribedKey, callbacks] of listeners) {
    if (key === undefined || key === subscribedKey) for (const callback of callbacks) callback();
  }
}
function onStorage(event: StorageEvent) {
  if (event.storageArea && event.storageArea !== storage("local")) return;
  if (event.key === null) cache.clear();
  else cache.delete(event.key);
  // Clear the snapshot once, before notifying all cards. Each key is parsed at most once.
  emit(event.key ?? undefined);
}
function subscribeKey(key: string) {
  return (listener: () => void) => {
    let callbacks = listeners.get(key);
    if (!callbacks) listeners.set(key, callbacks = new Set());
    callbacks.add(listener);
    if (subscribers++ === 0) window.addEventListener("storage", onStorage);
    return () => {
      callbacks.delete(listener);
      if (callbacks.size === 0) listeners.delete(key);
      if (--subscribers === 0) window.removeEventListener("storage", onStorage);
    };
  };
}
const subscribeStarred = subscribeKey(KEYS.starred);
const subscribeRead = subscribeKey(KEYS.read);
const subscribeTheme = subscribeKey(KEYS.theme);
const subscribeChangelog = subscribeKey(KEYS.changelogSeen);

// Snapshot cache so useSyncExternalStore gets stable references between changes.
const cache = new Map<string, unknown>();
function cached<T>(key: string, compute: () => T): T {
  if (!cache.has(key)) cache.set(key, compute());
  return cache.get(key) as T;
}
function invalidate(key: string) {
  cache.delete(key);
  emit(key);
}

// --- starred ---
function isStarredItem(v: unknown): v is LocalStarredItem {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return typeof o.id === "string" && ID_PATTERN.test(o.id) && typeof o.title === "string";
}

/** Imported and already stored dates must be representable in the page's display timezone. */
function isDisplayableDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    beijingDate(value);
    return true;
  } catch {
    return false;
  }
}

function savedPublicationTime(value:unknown, publishedAt:string|null, acceptClock:boolean): PublicationTime | null {
  if(!value || typeof value!=="object") return null;
  const p=value as Record<string,unknown>;
  if(p.precision==="unknown" && p.date===null && p.time===null) return {date:null,time:null,precision:"unknown"};
  if(typeof p.date!=="string" || !isValidDate(p.date) || p.date>beijingDate(new Date())) return null;
  if(p.precision==="day" && p.time===null) return {date:p.date,time:null,precision:"day"};
  if(p.precision!=="time" || typeof p.time!=="string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(p.time)) return null;
  const expected=publicationTime({publishedAt,sourcePrecision:"time"});
  if(acceptClock && expected.date===p.date && expected.time===p.time) return {date:p.date,time:p.time,precision:"time"};
  // External files cannot attest original source precision. Retain their date, never promote a declared clock.
  return {date:p.date,time:null,precision:"day"};
}

export function compareSaved(a: LocalStarredItem, b: LocalStarredItem): number {
  if (a.savedAtUnknown || b.savedAtUnknown) return Number(!!a.savedAtUnknown) - Number(!!b.savedAtUnknown);
  return Date.parse(b.savedAt) - Date.parse(a.savedAt);
}

function hasTitle(title: string) {
  return /[^\s\p{Default_Ignorable_Code_Point}]/u.test(title);
}

export function bookmarkTitle(item: LocalStarredItem): string {
  return hasTitle(item.title) ? item.title : `资料 ${item.id}（标题待补充）`;
}

// Older v1 clients retain savedAt verbatim but strip new properties on a write.
// Keep the same instant in the expanded-year ISO form for placeholders. Older
// readers can parse it, while it never passes the four-digit known-date check.
function fallbackTimestamp(iso: string): string {
  return /^\d{4}-/.test(iso) ? "+00" + iso : iso;
}

// A legacy entry can lack a usable save time. Use the same fallback for all
// reads in this tab, including exports that must re-read storage for new edits.
// Imports still use the actual import time. Never infer a publication date.
let legacyReadTime: string | undefined;
function normalizeStarred(v: Record<string, unknown>, fromStorage = true): LocalStarredItem {
  const publishedAt=isDisplayableDate(v.publishedAt) ? v.publishedAt : null;
  const time=savedPublicationTime(v.publicationTime,publishedAt,fromStorage);
  const saved = isDisplayableDate(v.savedAt) ? v.savedAt : null;
  const explicit = saved && isValidDate(saved.slice(0,10))
    && /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(saved);
  const known = explicit && v.savedAtUnknown !== true;
  let storedTime = saved;
  if (!storedTime) {
    const fallback = fromStorage ? (legacyReadTime ??= new Date().toISOString()) : new Date().toISOString();
    storedTime = fallbackTimestamp(fallback);
  } else if (explicit && !known) {
    storedTime = fallbackTimestamp(new Date(storedTime).toISOString());
  }
  return {
    id: String(v.id),
    title: String(v.title),
    summary: typeof v.summary === "string" ? v.summary : null,
    sourceName: typeof v.sourceName === "string" ? v.sourceName : "",
    savedAt: storedTime,
    ...(!known ? { savedAtUnknown: true as const } : {}),
    publishedAt,
    ...(typeof v.publishedDate === "string" && isValidDate(v.publishedDate) ? { publishedDate:v.publishedDate } : {}),
    ...(time ? {publicationTime:time} : {}),
    score: typeof v.score === "number" ? v.score : null,
    aiSelected: v.aiSelected === true,
  };
}

type ReadingIssue = "unavailable" | "invalid" | null;
type ListSnapshot<T> = { items: T[]; issue: ReadingIssue };

// Keep the render cache, but never base a mutation on it. A storage event from
// another tab can still be in transit, and a failed read must not become [] on disk.
function storedList<T>(key: string, limit: number, valid: (entry: unknown) => entry is T): ListSnapshot<T> {
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(key);
  } catch {
    return { items: [], issue: "unavailable" };
  }
  if (raw === null) return { items: [], issue: null };
  try {
    const value: unknown = JSON.parse(raw);
    if (Array.isArray(value)) {
      const items = value.filter(valid).slice(0, limit);
      return { items, issue: items.length === value.length ? null : "invalid" };
    }
  } catch {
    // Leave the original key intact for recovery.
  }
  return { items: [], issue: "invalid" };
}

function loadStars(): ListSnapshot<LocalStarredItem> {
  const { items, issue } = storedList(KEYS.starred, STARRED_LIMIT, isStarredItem);
  const seen = new Set<string>();
  const unique = items.filter(item => {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
  return { items: unique.map(item => normalizeStarred({ ...item })), issue: unique.length < items.length ? "invalid" : issue };
}

function loadRead(): ListSnapshot<string> {
  return storedList(KEYS.read, READ_LIMIT, (id): id is string => typeof id === "string" && ID_PATTERN.test(id));
}

export function getStarred(): LocalStarredItem[] {
  return cached(KEYS.starred, loadStars).items;
}

export function retryLocalReading() {
  cache.delete(KEYS.starred);
  cache.delete(KEYS.read);
  emit(KEYS.starred);
  emit(KEYS.read);
}

export function useReadingIssues() {
  const starred = useSyncExternalStore(subscribeStarred, () => cached(KEYS.starred, loadStars).issue, () => null);
  const read = useSyncExternalStore(subscribeRead, () => cached(KEYS.read, loadRead).issue, () => null);
  return { starred, read };
}

const starredSetCache = { items: null as LocalStarredItem[] | null, ids: new Set<string>() };
export function isStarred(id: string): boolean {
  const items = getStarred();
  if (starredSetCache.items !== items) {
    starredSetCache.items = items;
    starredSetCache.ids = new Set(items.map((item) => item.id));
  }
  return starredSetCache.ids.has(id);
}

/** The button supplies the intended state so a second tab can't invert a stale toggle. */
export function toggleStar(item: Omit<LocalStarredItem, "savedAt">, wanted?: boolean): boolean | "limit" | null {
  const { items: list, issue } = loadStars();
  if (issue || !isStarredItem(item)) return null;
  const exists = list.some(s => s.id === item.id);
  if (wanted === exists) {
    invalidate(KEYS.starred);
    return exists;
  }
  if (!exists && list.length >= STARRED_LIMIT) return "limit";
  const next = exists ? list.filter(s => s.id !== item.id) : [{ ...item, savedAtUnknown: undefined, savedAt: new Date().toISOString() }, ...list];
  if (!writeRaw(KEYS.starred, JSON.stringify(next))) return null;
  invalidate(KEYS.starred);
  return !exists;
}

export function removeStar(id: string): boolean {
  const { items, issue } = loadStars();
  if (issue) return false;
  const next = items.filter(s => s.id !== id);
  if (next.length !== items.length && !writeRaw(KEYS.starred, JSON.stringify(next))) return false;
  invalidate(KEYS.starred);
  return true;
}

// --- read items (LRU, newest first) ---
export function getReadIds(): string[] {
  return cached(KEYS.read, loadRead).items;
}

const readSetCache = { ids: null as string[] | null, set: new Set<string>() };
export function getReadSet(): Set<string> {
  const ids = getReadIds();
  if (readSetCache.ids !== ids) {
    readSetCache.ids = ids;
    readSetCache.set = new Set(ids);
  }
  return readSetCache.set;
}

export function markRead(id: string): boolean {
  if (!ID_PATTERN.test(id)) return false;
  const { items: ids, issue } = loadRead();
  if (issue) return false;
  if (ids[0] === id) return true;
  const next = [id, ...ids.filter((v) => v !== id)].slice(0, READ_LIMIT);
  if (!writeRaw(KEYS.read, JSON.stringify(next))) return false;
  invalidate(KEYS.read);
  return true;
}

// All reading-list writers use the same origin-scoped lock, including v1 imports
// that update both collections. Re-read storage *inside* the lock. Keep file and
// network I/O outside it. Older browsers without Web Locks retain the v1 path.
async function readingWrite<T>(mutate: () => T): Promise<T> {
  let entered = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const locks = window.navigator?.locks;
    if (!locks) {
      entered = true;
      return mutate();
    }
    const controller = new AbortController();
    timer = setTimeout(() => controller.abort(), 3000);
    return await locks.request("pharma-radar-reading-v1", { mode: "exclusive", signal: controller.signal }, () => {
      if (controller.signal.aborted) throw new Error("等待更新已超时，请重试。");
      entered = true;
      return mutate();
    });
  } catch (error) {
    // Never replay an operation outside the lock after denial, timeout or a
    // partial write. Keep the original validation errors for backup files.
    if (entered) throw error;
    throw new Error("暂时不能更新本机阅读记录，请稍后重试。");
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function saveStar(item: Omit<LocalStarredItem, "savedAt">, wanted: boolean) {
  return readingWrite(() => toggleStar(item, wanted)).catch(() => null);
}

export function discardStar(id: string) {
  return readingWrite(() => removeStar(id)).catch(() => false);
}

export function recordRead(id: string) {
  return readingWrite(() => markRead(id)).catch(() => false);
}

export function restoreReading(text: string) {
  return readingWrite(() => importBundle(text));
}

// --- theme ---
export type ThemePreference = "light" | "dark" | null;

export function getThemePreference(): ThemePreference {
  const v = readRaw(KEYS.theme);
  if (v === "light" || v === "dark") return v;
  // Tolerate a JSON-quoted value written by other code paths.
  if (v === '"light"' || v === '"dark"') return JSON.parse(v);
  return null;
}

export function setThemePreference(pref: ThemePreference) {
  writeRaw(KEYS.theme, pref);
  invalidate(KEYS.theme);
}

export function resolvedTheme(pref: ThemePreference = getThemePreference()): "light" | "dark" {
  if (pref) return pref;
  try {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  } catch {
    return "light";
  }
}

// React may clear <html> attributes when replacing the root on a route error.
// A client-mounted script won't run again. Restore before paint, leaving boot and active choices alone.
export function restoreDocumentTheme(element: Pick<HTMLElement, "dataset"> | null) {
  if (!element || element.dataset.theme === "light" || element.dataset.theme === "dark") return;
  element.dataset.theme = resolvedTheme();
}

/** Inline script run before paint so the first frame already has the reader's theme. */
export const THEME_BOOT_SCRIPT = `(function(){var t;try{t=localStorage.getItem('${KEYS.theme}')}catch(e){}try{if(t==='"light"'||t==='"dark"')t=JSON.parse(t);if(t!=='light'&&t!=='dark'){t=window.matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'}document.documentElement.setAttribute('data-theme',t)}catch(e){document.documentElement.setAttribute('data-theme','light')}})();`;

// --- changelog red dot ---
export function getChangelogSeen(): string | null {
  const v = readRaw(KEYS.changelogSeen);
  return v && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v) ? v : null;
}

export function setChangelogSeen(version: string) {
  writeRaw(KEYS.changelogSeen, version);
  invalidate(KEYS.changelogSeen);
}

// --- export / import (version 1) ---
export interface ExportBundle {
  version: 1;
  starred: LocalStarredItem[];
  read: string[];
  theme: "light" | "dark" | "auto" | null;
}

export function exportBundle(readableOnly = false): ExportBundle {
  const stars = loadStars(), read = loadRead();
  if ((stars.issue || read.issue) && !readableOnly) throw new Error("本机记录未能完整读取，请重新读取后再导出。");
  if (readableOnly && !stars.items.length && !read.items.length) throw new Error("暂无可导出的记录，请重新读取。");
  return { version: 1, starred: stars.items, read: read.items, theme: getThemePreference() ?? "auto" };
}

/** Each downloadable part is independently importable in the original v1 format.
 * Reserve a separate recovery copy if even one legacy record exceeds the limit. */
export function backupParts(bundle: ExportBundle): { parts: string[]; recovery: string | null } {
  const { read, theme, starred } = bundle;
  const parts: string[] = [];
  const oversized: LocalStarredItem[] = [];
  const part: ExportBundle = { version: 1, theme, read, starred: [] };
  const empty = JSON.stringify({ ...part, read: [] }).length;
  let size = JSON.stringify(part).length;
  const flush = () => {
    if (part.read.length || part.starred.length) parts.push(JSON.stringify(part));
    part.read = [];
    part.starred = [];
    size = empty;
  };
  for (const item of starred) {
    const length = JSON.stringify(item).length;
    if (empty + length > IMPORT_MAX_CHARS) {
      oversized.push(item);
      continue;
    }
    if (size + length + (part.starred.length ? 1 : 0) > IMPORT_MAX_CHARS) flush();
    size += length + (part.starred.length ? 1 : 0);
    part.starred.push(item);
  }
  flush();
  return { parts, recovery: oversized.length ? JSON.stringify({ oversized }) : null };
}

export interface ImportReport {
  starredAdded: number;
  titlesRestored: number;
  starredSkipped: number;
  readAdded: number;
  readSkipped: number;
  themeApplied: boolean;
  /** The stars were saved but the read marks could not be (storage full or unavailable). */
  readFailed: boolean;
}

/** Merge: existing values win, except missing titles, read ids are unioned, theme only if unset. */
export function importBundle(text: string): ImportReport {
  if (text.length > IMPORT_MAX_CHARS) throw new Error("文件过大（上限 2,000,000 字符）");
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("不是有效的 JSON 文件");
  }
  const d = data as Partial<ExportBundle>;
  if (!d || typeof d !== "object" || d.version !== 1 ||
      (d.starred !== undefined && !Array.isArray(d.starred)) ||
      (d.read !== undefined && !Array.isArray(d.read)) ||
      (d.theme != null && !["light", "dark", "auto"].includes(d.theme)) ||
      (!Array.isArray(d.starred) && !Array.isArray(d.read) && !d.theme)) {
    throw new Error("文件格式不对，请选择本站导出的第 1 版备份文件。");
  }
  return mergeLocalData({
    starred: Array.isArray(d.starred) ? d.starred : [],
    read: Array.isArray(d.read) ? d.read : [],
    theme: d.theme ?? null,
  });
}

export function mergeLocalData(incoming: { starred: unknown[]; read: unknown[]; theme: unknown }): ImportReport {
  const { items: current, issue: starIssue } = loadStars();
  const { items: readIds, issue: readIssue } = loadRead();
  if ((starIssue && incoming.starred.length) || (readIssue && incoming.read.length)) {
    throw new Error("本机原有记录未能完整读取，这次没有导入任何内容。请先检查浏览器存储。");
  }
  const have = new Map(current.map(s => [s.id, s]));
  const restored = new Set<string>();
  const additions: LocalStarredItem[] = [];
  let starredSkipped = 0;
  for (const s of incoming.starred) {
    if (!isStarredItem(s)) { starredSkipped++; continue; }
    const existing = have.get(s.id);
    if (existing) {
      // loadStars() and normalizeStarred() return fresh objects, never the React snapshot.
      if (!hasTitle(existing.title) && hasTitle(s.title)) {
        existing.title = s.title;
        restored.add(s.id);
      }
      continue;
    }
    const item = normalizeStarred(s as unknown as Record<string, unknown>, false);
    have.set(item.id, item);
    additions.push(item);
  }
  const room = Math.max(0, STARRED_LIMIT - current.length);
  const accepted = additions.slice(0, room);
  starredSkipped += additions.length - accepted.length;
  const titlesRestored = current.filter(s => restored.has(s.id)).length;
  if (accepted.length || titlesRestored) {
    const merged = accepted.length ? [...current, ...accepted].sort(compareSaved) : current;
    if (!writeRaw(KEYS.starred, JSON.stringify(merged))) throw new Error("浏览器存储已满或不可用，这次没有导入任何内容。");
  }

  const readHave = new Set(readIds);
  const readAdditions: string[] = [];
  let readSkipped = 0;
  for (const id of incoming.read) {
    if (typeof id !== "string" || !ID_PATTERN.test(id)) { readSkipped++; continue; }
    if (readHave.has(id)) continue;
    readHave.add(id);
    readAdditions.push(id);
  }
  const readRoom = Math.max(0, READ_LIMIT - readIds.length);
  readSkipped += Math.max(0, readAdditions.length - readRoom);
  const acceptedRead = readAdditions.slice(0, readRoom);
  const readFailed = acceptedRead.length > 0 && !writeRaw(KEYS.read, JSON.stringify([...readIds, ...acceptedRead]));

  let themeApplied = false;
  if (!getThemePreference() && (incoming.theme === "light" || incoming.theme === "dark")) {
    themeApplied = writeRaw(KEYS.theme, incoming.theme);
  }
  cache.clear();
  emit();
  return { starredAdded: accepted.length, titlesRestored, starredSkipped, readAdded: readFailed ? 0 : acceptedRead.length, readSkipped, themeApplied, readFailed };
}

// --- React hooks ---
const EMPTY_STARRED: LocalStarredItem[] = [];
const EMPTY_SET = new Set<string>();

export function useStarred(): LocalStarredItem[] {
  return useSyncExternalStore(subscribeStarred, getStarred, () => EMPTY_STARRED);
}

export function useIsStarred(id: string): boolean {
  return useSyncExternalStore(subscribeStarred, () => isStarred(id), () => false);
}

export function useReadSet(): Set<string> {
  return useSyncExternalStore(subscribeRead, getReadSet, () => EMPTY_SET);
}

export function useThemePreference(): ThemePreference {
  return useSyncExternalStore(subscribeTheme, getThemePreference, () => null);
}

export function useChangelogSeen(): string | null {
  return useSyncExternalStore(subscribeChangelog, getChangelogSeen, () => null);
}
