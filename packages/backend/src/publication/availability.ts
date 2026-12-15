// Starred items live in the browser; this tells the page which ones are still public. A starred item
// stays available as long as its page does (rules.hasItemPage), whether or not it is in the lists.
import { sql } from "../db.ts";
import { hasItemPage } from "./rules.ts";
import { publicPublicationTime } from "./time.ts";

type Status = "public" | "summary-only" | "unavailable";
type Detail = { status: Status; publicationTime?: ReturnType<typeof publicPublicationTime> };
type Row = { id: string; visibility: string; source_mode: string } & Parameters<typeof publicPublicationTime>[0];

export async function itemAvailability(ids: string[], dates = false) {
  const clean = [...new Set(ids.filter((id) => /^[a-zA-Z0-9_-]{1,80}$/.test(id)))].slice(0, 500);
  const out: Record<string, Status | Detail> = Object.create(null);
  for (const id of clean) out[id] = dates ? { status: "unavailable" } : "unavailable";
  if (clean.length === 0) return out;
  // Keep status-only queries cheap. The opt-in view uses the same time projection as the detail page.
  const fields = dates ? sql`, p.published_at, p.research->'bibliography'->>'publishedDate' AS publication_date,
    a.raw->'publicationTime' AS source_publication_time` : sql``;
  const join = dates ? sql`LEFT JOIN articles a ON a.id = p.article_id` : sql``;
  const rows = await sql<Row[]>`
    SELECT p.article_id AS id, p.visibility, s.participation_mode AS source_mode ${fields}
    FROM publications p JOIN sources s ON s.id = p.source_id ${join} WHERE p.article_id IN ${sql(clean)}`;
  const now = new Date();
  for (const r of rows) {
    if (!hasItemPage({ visibility: r.visibility, sourceMode: r.source_mode })) continue;
    const status = r.visibility === "summary-only" ? "summary-only" : "public";
    if (!dates) out[r.id] = status;
    else out[r.id] = status === "public" ? { status, publicationTime: publicPublicationTime(r, now) } : { status };
  }
  return out;
}
