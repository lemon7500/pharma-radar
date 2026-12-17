import type { PublicationTime } from "@aihot/contracts/publication-time";
import { hasItemPage } from "../publication/rules.ts";
import { publicPublicationTime } from "../publication/time.ts";

export interface EditorClockRow {
  visibility: string;
  source_mode: string | null;
  published_at: Date | null;
  publication_date: string | null;
  source_publication_time?: unknown;
}

function acceptedTime(at: Date | null): Date | null {
  return at && Number.isFinite(at.getTime()) ? at : null;
}

export function sourcePublicationClock(at: Date | null, proof: unknown, now = new Date()): PublicationTime {
  return publicPublicationTime({ published_at: acceptedTime(at), source_publication_time: proof }, now);
}

/** null means no reader page. A visible page can still have an unknown date. */
export function editorPublicationClock(row: EditorClockRow, now = new Date()): PublicationTime | null {
  if (!row.source_mode || !hasItemPage({ visibility: row.visibility, sourceMode: row.source_mode })) return null;
  if (row.visibility !== "public" && row.visibility !== "summary-only") return null;
  return publicPublicationTime({
    published_at: acceptedTime(row.published_at),
    publication_date: row.publication_date,
    source_publication_time: row.source_publication_time,
  }, now);
}
