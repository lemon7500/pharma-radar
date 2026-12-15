import { beijingDate, beijingTime, isValidDate } from "@aihot/contracts/time";
import type { PublicationTime } from "@aihot/contracts/publication-time";

export type BookmarkAvailability = {
  status: "public" | "summary-only" | "unavailable";
  publicationTime?: PublicationTime;
};

// An explicit "unknown" supersedes a stale saved date. Malformed or legacy responses
// cannot supply a fresh date, but a valid withdrawal must still disable the link.
function checkedTime(value: unknown, now: Date): PublicationTime | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { date, time, precision } = value as Record<string, unknown>;
  if (precision === "unknown" && date === null && time === null) return { date, time, precision };
  if (typeof date !== "string" || !isValidDate(date) || date > beijingDate(now)) return;
  if (precision === "day" && time === null) return { date, time, precision };
  if (precision === "time" && typeof time === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)
      && (date < beijingDate(now) || time <= beijingTime(now))) return { date, time, precision };
}

const BATCH_SIZE = 50;
const MAX_PARALLEL = 2;
const REQUEST_TIMEOUT_MS = 8_000;

/** The saved-list limit is 500, but a single URL with 500 long legacy IDs exceeds HTTP limits. */
export async function loadBookmarkAvailability(ids: string[], options: {
  signal?: AbortSignal;
  fetcher?: typeof fetch;
  timeoutMs?: number;
  /** Confirmed records from one response, without waiting for slower requests. */
  onBatch?: (batch: Readonly<Record<string, BookmarkAvailability>>) => void;
} = {}): Promise<Record<string, BookmarkAvailability>> {
  const clean = [...new Set(ids.filter(id => /^[a-zA-Z0-9_-]{1,80}$/.test(id)))].slice(0, 500);
  const results: Record<string, BookmarkAvailability> = Object.create(null);
  const fetcher = options.fetcher ?? fetch;
  let offset = 0;
  const worker = async () => {
    while (offset < clean.length && !options.signal?.aborted) {
      const batch = clean.slice(offset, offset + BATCH_SIZE);
      offset += BATCH_SIZE;
      const controller = new AbortController();
      const cancel = () => controller.abort();
      options.signal?.addEventListener("abort", cancel, { once: true });
      const timer = setTimeout(cancel, options.timeoutMs ?? REQUEST_TIMEOUT_MS);
      const confirmed: Record<string, BookmarkAvailability> = Object.create(null);
      try {
        const response = await fetcher(`/api/site/items/availability?ids=${encodeURIComponent(batch.join(","))}&dates=1`, { signal: controller.signal });
        if (!response.ok) continue;
        const body: unknown = await response.json();
        if (controller.signal.aborted || options.signal?.aborted || !body || typeof body !== "object" || Array.isArray(body)) continue;
        const statuses = body as Record<string, unknown>;
        const now = new Date();
        for (const id of batch) {
          if (!Object.hasOwn(statuses, id)) continue;
          const value = statuses[id];
          const detail = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
          const status = detail ? detail.status : value;
          if (status !== "public" && status !== "summary-only" && status !== "unavailable") continue;
          const publicationTime = status === "public" ? checkedTime(detail?.publicationTime, now) : undefined;
          confirmed[id] = publicationTime ? { status, publicationTime } : { status };
        }
      } catch {
        // A failed or timed-out batch cannot prove that its saved articles were withdrawn.
        continue;
      } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", cancel);
      }
      if (!controller.signal.aborted && !options.signal?.aborted && Object.keys(confirmed).length) {
        Object.assign(results, confirmed);
        options.onBatch?.(confirmed);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL, Math.ceil(clean.length / BATCH_SIZE)) }, worker));
  return results;
}
