// Deletes sources with all their articles (e.g. sources that can no longer be collected).
//   node --env-file=.env scripts/delete-sources.ts --offline "<reason>" <source-id>...
// Maintenance only. Stop and drain readers, generators and all writers before
// confirming offline mode. A report composed before this transaction could
// otherwise be saved afterwards with a stale citation.
// Items that were ever selected are withdrawn first, so sync clients get a removal; reports stop citing
// the deleted items (a report cites ids it cannot find as published).
import { audit } from "@aihot/backend/admin/auth";
import { setVisibility } from "@aihot/backend/admin/content";
import { closeDb, sql } from "@aihot/backend/db";
import { pruneReport } from "@aihot/backend/publication/reports";
import { stopBoss } from "@aihot/backend/jobs/queue";

const ACTOR = "ops-script";
const [mode, reason, ...ids] = process.argv.slice(2);
if (mode !== "--offline" || !reason?.trim() || ids.length === 0 || ids.some(id => !id.trim())) throw new Error('usage: delete-sources.ts --offline "<reason>" <source-id>...');

const requested = new Set(ids);
const matchedIds = (await sql<{ id: string }[]>`SELECT id FROM sources WHERE id IN ${sql([...requested])}`).map(s => s.id);
// Fail closed before any withdrawal, including a mixed batch of valid and unknown IDs.
if (matchedIds.length !== requested.size || matchedIds.some(id => !requested.has(id))) {
  await closeDb();
  throw new Error("Unknown source in batch. No changes made.");
}
const articleIds = (await sql<{ id: string }[]>`SELECT id FROM articles WHERE source_id IN ${sql(matchedIds)}`).map((r) => r.id);

const selected = await sql<{ article_id: string; version: number | null }[]>`
  SELECT p.article_id, o.version FROM publications p LEFT JOIN editorial_overrides o ON o.article_id = p.article_id
  WHERE p.source_id IN ${sql(matchedIds)} AND p.selected_ready_at IS NOT NULL AND p.visibility <> 'withdrawn'`;
for (const s of selected) await setVisibility(s.article_id, { visibility: "withdrawn", reason, version: s.version ?? 0 }, ACTOR);

const gone = new Set(articleIds);
let reports = 0;
await sql.begin(async (tx) => {
  // Source row locks exclude new article references through the source FK.
  // Abort on any change since selection. Prior withdrawals stay in force on abort.
  const locked = await tx<{ id: string; name: string }[]>`SELECT id, name FROM sources WHERE id IN ${tx(matchedIds)} ORDER BY id FOR UPDATE`;
  if (locked.length !== requested.size || locked.some(s => !requested.has(s.id))) throw new Error("Source set changed");
  const lockedIds = locked.map(s => s.id);
  const articles = await tx<{ id: string }[]>`SELECT id FROM articles WHERE source_id IN ${tx(lockedIds)} ORDER BY id FOR UPDATE`;
  if (articles.length !== gone.size || articles.some(a => !gone.has(a.id))) throw new Error("Article set changed");
  const [pending] = await tx`SELECT 1 FROM publications WHERE source_id IN ${tx(lockedIds)}
    AND selected_ready_at IS NOT NULL AND visibility <> 'withdrawn' LIMIT 1`;
  if (pending) throw new Error("Selected articles still require withdrawal");
  if (gone.size) {
    const rows = await tx<{ id: string; content: Record<string, unknown> }[]>`SELECT id, content FROM reports ORDER BY id FOR UPDATE`;
    for (const r of rows) {
      const next = pruneReport(r.content, gone);
      if (next === r.content) continue;
      await tx`UPDATE reports SET content = ${tx.json(next as never)}, revision = revision + 1, updated_at = now() WHERE id = ${r.id}`;
      reports += 1;
    }
    const deleted = await tx`DELETE FROM articles WHERE id IN ${tx(articleIds)} AND source_id IN ${tx(lockedIds)}`;
    if (deleted.count !== gone.size) throw new Error("Incomplete article removal");
  }
  const removed = await tx`DELETE FROM sources WHERE id IN ${tx(lockedIds)}`;
  if (removed.count !== lockedIds.length) throw new Error("Incomplete source removal");
  // The deletion and its audit trail must commit together.
  for (const s of locked) await audit(ACTOR, "source.delete", `source:${s.id}`, reason, { name: s.name }, null, undefined, tx);
});
console.log(`deleted ${matchedIds.length} sources and ${articleIds.length} articles; withdrew ${selected.length} selected first; ${reports} report(s) no longer cite them`);
await stopBoss();
await closeDb();
