import { sql } from "../db.ts";

// A digest may carry forward an earlier digest. Checking only the latest input set
// or the primary story on a publication misses old inputs and secondary memberships.
// Missing provenance alone is not a withdrawal. Do not change the persisted story.
export function restrictedStory(id: ReturnType<typeof sql>) {
  // Old text may also survive in a detached story or a fact moved by a
  // merge. For cited-only sources use their first reference, never the last
  // refresh time: later revisions can carry earlier material forward.
  return sql`(EXISTS (
    SELECT 1 FROM audit_log change
    WHERE change.subject = 'story-text:' || ${id} AND change.action = 'publication.text-changed'
  ) OR EXISTS (
    SELECT 1 FROM facts moved JOIN audit_log change ON change.subject = 'fact-text:' || moved.id
    WHERE moved.story_id = ${id} AND change.action = 'publication.text-changed'
  ) OR EXISTS (
    SELECT 1 FROM (
      SELECT member.article_id, false AS cited, NULL::timestamptz AS cited_at FROM facts input_fact
        JOIN fact_articles member ON member.fact_id = input_fact.id
        WHERE input_fact.story_id = ${id}
      UNION ALL
      -- Check the earliest digest directly. Later revisions often reuse prior reports.
      -- Split by the per-story version key, keeping all citations separate from mentions.
      SELECT unnest(first_digest.article_ids), true, first_digest.created_at FROM (
        SELECT history.article_ids, history.created_at FROM story_digests history
          WHERE history.story_id = ${id} ORDER BY history.version LIMIT 1
      ) first_digest
      UNION ALL
      SELECT citation.article_id, true, min(rest.created_at) FROM (
        SELECT history.article_ids, history.created_at FROM story_digests history
          WHERE history.story_id = ${id} ORDER BY history.version OFFSET 1
      ) rest CROSS JOIN LATERAL unnest(rest.article_ids) AS citation(article_id)
        GROUP BY citation.article_id
    ) inputs
    JOIN publications input_pub ON input_pub.article_id = inputs.article_id
    JOIN sources input_source ON input_source.id = input_pub.source_id
    WHERE input_pub.visibility <> 'public'
      OR input_source.participation_mode = 'isolated'
      OR (input_source.participation_mode <> 'editorial' AND (
        inputs.cited OR input_pub.eligible OR input_pub.first_public_at IS NOT NULL
        OR input_pub.selected_ready_at IS NOT NULL
      ))
      OR (inputs.cited AND EXISTS (
        SELECT 1 FROM audit_log change
        WHERE change.subject = 'publication-text:' || inputs.article_id
          AND change.action = 'publication.text-changed' AND change.created_at >= inputs.cited_at
      ))
  ))`;
}

// These projections have no representative report available to supply a safe label.
export const visibleStoryTitle = sql`CASE WHEN st.id IS NOT NULL AND ${restrictedStory(sql`st.id`)}
  THEN '相关研究进展' ELSE st.title END`;
export const visibleFactTitle = sql`CASE WHEN f.story_id IS NOT NULL AND ${restrictedStory(sql`f.story_id`)}
  THEN '研究进展' ELSE f.title END`;
