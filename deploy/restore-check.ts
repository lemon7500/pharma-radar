// Only for the isolated restore of this populated, five-source deployment.
// Validate against the release doing the restore, not an arbitrary migration count.
import { readdir } from "node:fs/promises";
import type postgres from "postgres";
import bossPackage from "pg-boss/package.json" with { type: "json" };
import { BackupError } from "./backup-files.ts";

const requiredColumns = [
  "public.schema_migrations.name", "public.sources.cursor", "public.sources.last_ok_at",
  "public.sources.next_fetch_at", "public.fetch_runs.status", "public.articles.research_material_fingerprint",
  "public.analyses.input_revision", "public.publications.analysis_id", "public.publications.first_public_at",
  "public.receipts.status", "public.receipt_attempts.workload_class", "public.job_runs.status",
  "public.event_job_deferrals.next_retry_at", "public.admin_sessions.credential_version",
  "public.budgets.per_minute", "public.budgets.per_hour", "public.budgets.per_day",
  "public.settings.value", "public.editorial_overrides.fields", "public.audit_log.action", "public.feedback.screenshot_cleanup_key",
  "public.feedback_submission_attempts.cleanup_needed", "public.feedback_submission_receipts.feedback_id",
  "pgboss.version.version", "pgboss.queue.name", "pgboss.job.state",
];

export async function checkRestoredDatabase(db: postgres.TransactionSql) {
  const failure = new BackupError("Restored application schema validation failed");
  try {
    const expected = (await readdir(new URL("../database/migrations/", import.meta.url)))
      .filter(name => name.endsWith(".sql")).sort();
    const applied = (await db<{name:string}[]>`SELECT name FROM public.schema_migrations`)
      .map(row => row.name).sort();
    if (!expected.includes("0049_feedback_screenshot_cleanup.sql") ||
        expected.length !== applied.length || expected.some((name, i) => name !== applied[i])) throw failure;

    // Ignore dropped columns and views. Queue jobs use a partitioned parent table.
    const columns = await db<{key:string, insecure:boolean}[]>`
      SELECT n.nspname || '.' || c.relname || '.' || a.attname AS key,
             n.nspname = 'public' AND NOT c.relrowsecurity AS insecure
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
       WHERE n.nspname IN ('public', 'pgboss') AND c.relkind IN ('r', 'p')`;
    const keys = new Set(columns.map(c => c.key));
    if (columns.some(c => c.insecure) || requiredColumns.some(key => !keys.has(key))) throw failure;

    // Require the actual LIST (name) parent. A plain table has no pg_partitioned_table row.
    const [guards] = await db<{queue:boolean, budget:boolean, reserve:boolean}[]>`
      SELECT EXISTS (
        SELECT 1 FROM pg_catalog.pg_partitioned_table p
        JOIN pg_catalog.pg_attribute a ON a.attrelid = p.partrelid AND a.attnum = p.partattrs[0]
        WHERE p.partrelid = 'pgboss.job'::regclass AND p.partstrat = 'l'
          AND p.partnatts = 1 AND a.attname = 'name' AND NOT a.attisdropped
          AND p.partdefid = pg_catalog.to_regclass('pgboss.job_common')::oid
      ) AS queue,
      EXISTS (
        SELECT 1 FROM public.budgets WHERE service = 'llm'
          AND per_minute >= 0 AND per_hour >= 0 AND per_day >= 0
      ) AS budget,
      EXISTS (
        SELECT 1 FROM public.settings WHERE key = 'processing.request-reserve'
          AND jsonb_typeof(value) = 'object' AND jsonb_typeof(value->'enabled') = 'boolean'
          AND NOT EXISTS (
            SELECT 1 FROM (VALUES (value->'perHour'), (value->'perDay')) AS limits(amount)
            WHERE amount IS NOT NULL AND CASE
              WHEN jsonb_typeof(amount) <> 'number' THEN true
              ELSE amount::numeric NOT BETWEEN 0 AND 9007199254740991
                OR trunc(amount::numeric) <> amount::numeric
            END
          )
      ) AS reserve`;
    if (!guards?.queue || !guards.budget || !guards.reserve) throw failure;

    // The verification transaction is read-only. Do not assume startup migrations can fix a mismatch.
    const versions = await db<{version:number}[]>`SELECT version FROM pgboss.version`;
    if (versions.length !== 1 || versions[0]!.version !== bossPackage.pgboss.schema) throw failure;
    const [source] = await db<{n:number}[]>`SELECT count(*)::int AS n FROM public.sources`;
    if (source?.n !== 5) throw failure;
    const counts: Record<string, number> = {};
    for (const name of ["articles", "analyses", "receipts", "publications"]) {
      const [row] = await db<{n:number}[]>`SELECT count(*)::int AS n FROM public.${db(name)}`;
      if (!row || row.n < 1) throw failure;
      counts[name] = row.n;
    }

    // Index-only publications can omit analysis_id. An existing link must point to this article.
    const orphan = await db`SELECT 1 FROM public.publications p
      LEFT JOIN public.articles a ON a.id = p.article_id
      LEFT JOIN public.analyses v ON v.id = p.analysis_id
      WHERE a.id IS NULL OR (p.analysis_id IS NOT NULL AND v.article_id IS DISTINCT FROM p.article_id)
      LIMIT 1`;
    if (orphan.length) throw failure;
    return {sources: source.n, migrations: applied.length, rlsAllPublicTables: true, counts};
  } catch {
    // Keep SQL errors, identifiers and restored data out of CI output.
    throw failure;
  }
}
