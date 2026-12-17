// Check restored-schema acceptance on an isolated fixture. No cloud storage or pg_dump required.
import "./setup.ts";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { after, before, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { getBoss, stopBoss } from "@aihot/backend/jobs/queue";
import { checkRestoredDatabase } from "../deploy/restore-check.ts";

const migrations = readdirSync(new URL("../database/migrations/", import.meta.url)).filter(f => f.endsWith(".sql")).sort();
const last = "0049_feedback_screenshot_cleanup.sql";

before(async () => {
  const target = new URL(process.env.DATABASE_URL!);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(target.hostname));
  assert.match(target.pathname, /^\/[A-Za-z0-9_]+_(?:test|ci)$/);
  assert.ok([...target.searchParams.keys()].every(k => k === "sslmode"));
  const [local] = await sql`SELECT current_database() AS name, to_regclass('pgboss.version') IS NOT NULL AS initialized`;
  assert.equal(local.name, target.pathname.slice(1));
  // Standalone runs may only have migrations. Do not start a supervisor over an existing queue.
  if (!local.initialized) {
    try { await getBoss(); } finally { await stopBoss(); }
  }
});
after(closeDb);

test("restore verification accepts a complete database and rejects incomplete snapshots", async t => {
  const rollback = new Error("roll back isolated restore checks");
  await assert.rejects(sql.begin(async tx => {
    await tx`SET LOCAL lock_timeout = '5s'`;
    // Other test files share this database. Replace their rows only inside this transaction.
    await tx`TRUNCATE public.sources, public.receipts CASCADE`;
    await tx`INSERT INTO public.budgets(service,per_minute,per_hour,per_day)
      VALUES ('llm',20,200,500) ON CONFLICT (service) DO NOTHING`;
    await tx`INSERT INTO public.settings(key,value)
      VALUES ('processing.request-reserve','{"enabled":true,"perHour":40,"perDay":200}')
      ON CONFLICT (key) DO NOTHING`;
    await tx`INSERT INTO sources(id,name,kind,enabled)
      SELECT 's'||i,'Synthetic '||i,'external',false FROM generate_series(1,5) i`;
    await tx`INSERT INTO articles(id,source_id,identity_key,url,title,discovered_at,timeline_at)
      VALUES ('item','s1','item','http://127.0.0.1:1/item','Fixture',now(),now())`;
    // Use explicit serial IDs so rollback leaves the shared sequences alone.
    await tx`INSERT INTO receipts(id,logical_key,service,purpose,status,origin)
      VALUES (1,'fixture','test','offline','completed','imported')`;
    await tx`INSERT INTO analyses(id,article_id,input_revision,origin) VALUES (1,'item',1,'rule')`;
    await tx`INSERT INTO publications(article_id,analysis_id,title,source_id,channel,url,discovered_at,timeline_at,sort_at)
      SELECT id,1,title,source_id,'news',url,discovered_at,timeline_at,timeline_at FROM articles`;

    assert.deepEqual((await tx`SELECT name FROM schema_migrations`).map(r => r.name).sort(), migrations);
    assert.ok(migrations.includes(last));
    const report = await checkRestoredDatabase(tx);
    assert.equal(report.sources, 5);
    assert.equal(report.migrations, migrations.length);
    assert.equal(report.rlsAllPublicTables, true);
    for (const table of ["articles", "analyses", "receipts", "publications"]) assert.equal(report.counts[table], 1);

    await assert.rejects(tx.savepoint(async sp => {
      await sp`UPDATE public.publications SET analysis_id=NULL, index_only=true`;
      assert.deepEqual(await checkRestoredDatabase(sp), report);
      throw rollback;
    }), error => error === rollback);

    // Zero is a valid pause. Disabled reservations and omitted numeric defaults are supported.
    for (const policy of [{enabled: false}, {enabled: true}, {enabled: true, perHour: 0, perDay: 0},
      {enabled: true, perHour: 199, perDay: 499}]) {
      await t.test("valid policy " + JSON.stringify(policy), async () => {
        await assert.rejects(tx.savepoint(async sp => {
          await sp`UPDATE public.budgets SET per_minute=0, per_hour=0, per_day=0 WHERE service='llm'`;
          await sp`UPDATE public.settings SET value=${sp.json(policy)} WHERE key='processing.request-reserve'`;
          assert.deepEqual(await checkRestoredDatabase(sp), report);
          throw rollback;
        }), error => error === rollback);
      });
    }

    await t.test("ordinary table with the job columns cannot replace the partitioned parent", async () => {
      await assert.rejects(tx.savepoint(async sp => {
        await sp`ALTER TABLE pgboss.job RENAME TO old_job`;
        await sp`CREATE TABLE pgboss.job (LIKE pgboss.old_job)`;
        await assert.rejects(checkRestoredDatabase(sp), { message: "Restored application schema validation failed" });
        throw rollback;
      }), error => error === rollback);
    });

    for (const [name, value] of [
      ["null", "null"], ["array", "[]"], ["missing switch", "{}"], ["string switch", '{"enabled":"true"}'],
      ["null hour", '{"enabled":true,"perHour":null}'], ["string day", '{"enabled":true,"perDay":"200"}'],
      ["negative hour", '{"enabled":true,"perHour":-1}'], ["fractional day", '{"enabled":true,"perDay":1.25}'],
      ["unsafe integer", '{"enabled":false,"perDay":9007199254740992}'],
    ] as const) {
      await t.test("malformed reserve: " + name, async () => {
        await assert.rejects(tx.savepoint(async sp => {
          await sp`UPDATE public.settings SET value=${value}::text::jsonb WHERE key='processing.request-reserve'`;
          await assert.rejects(checkRestoredDatabase(sp), { message: "Restored application schema validation failed" });
          throw rollback;
        }), error => error === rollback);
      });
    }

    // Imported history may have no attempt, and 0022 retained only the last legacy ordinal.
    // Use a real retry, a late earlier answer, both workload classes and all current outcomes.
    await tx`INSERT INTO public.receipts(id,logical_key,service,purpose,status,attempts) VALUES
      (2,'blocked','llm','offline','unknown',3), (3,'rejected','llm','offline','failed',1),
      (4,'retry','llm','offline','completed',2), (5,'waiting','llm','offline','pending',1),
      (6,'result','llm','offline','received',1), (7,'invalid','llm','offline','failed',1),
      (8,'legacy','llm','offline','completed',0)`;
    await tx`INSERT INTO public.receipts(id,logical_key,service,purpose,status,attempts,origin) VALUES
      (9,'retried-import','llm','offline','unknown',2,'imported'),
      (10,'retried-replay','llm','offline','unknown',2,'replay')`;
    await tx`INSERT INTO public.receipt_attempts(id,receipt_id,attempt,service,status,workload_class) VALUES
      (2,2,3,'llm','unknown','recent'), (3,3,1,'llm','failed','background'),
      (4,4,1,'llm','received','recent'), (5,4,2,'llm','received','background'),
      (6,5,1,'llm','pending','recent'), (7,6,1,'llm','received','background'),
      (8,7,1,'llm','received','recent'), (9,8,1,'llm','received','background'),
      (10,9,2,'llm','unknown','recent'), (11,10,2,'llm','unknown','background'),
      (12,9,1,'llm','failed','background')`;
    const populated = {...report, counts: {...report.counts, receipts: 10}};
    await t.test("legacy ordinals, live retries and blocked attempts survive verification", async () => {
      assert.deepEqual(await checkRestoredDatabase(tx), populated);
    });

    // Renames preserve the table count. A count-only verifier must not pass these cases.
    const cases = [
      ["missing current attempt despite earlier answer", "DELETE FROM public.receipt_attempts WHERE id=5"],
      ["empty live history", "DELETE FROM public.receipt_attempts"],
      ["unknown outcome silently released", "UPDATE public.receipts SET status='failed' WHERE id=2"],
      ["unknown attempt lost", "UPDATE public.receipt_attempts SET status='failed' WHERE id=2"],
      ["pending answer marked successful", "UPDATE public.receipt_attempts SET status='received' WHERE id=6"],
      ["wrong attempt service", "UPDATE public.receipt_attempts SET service='other' WHERE id=4"],
      ["live attempt excluded from budget", "UPDATE public.receipt_attempts SET origin='replay' WHERE id=2"],
      ["invalid attempt number", "UPDATE public.receipt_attempts SET attempt=0 WHERE id=4"],
      ["unexpected future attempt", "UPDATE public.receipt_attempts SET attempt=3 WHERE id=4"],
      ["missing budget timestamp column", "ALTER TABLE public.receipt_attempts DROP COLUMN started_at"],
      ["disabled workload guard", "ALTER TABLE public.receipt_attempts DISABLE TRIGGER receipt_attempt_workload_immutable"],
      ["missing workload guard", "DROP TRIGGER receipt_attempt_workload_immutable ON public.receipt_attempts"],
      ["missing legacy live mapping", "DELETE FROM public.receipt_attempts WHERE id=9"],
      ["live retry on an imported receipt remains blocked", "UPDATE public.receipts SET status='failed' WHERE id=9"],
      ["live retry on a replayed receipt remains blocked", "UPDATE public.receipts SET status='failed' WHERE id=10"],
      ["missing latest live retry on imported history", "DELETE FROM public.receipt_attempts WHERE id=10"],
      ["latest live retry relabeled as replay", "UPDATE public.receipt_attempts SET origin='replay' WHERE id=10"],
      ["missing migration", "DELETE FROM schema_migrations WHERE name='0049_feedback_screenshot_cleanup.sql'"],
      ["same number of migrations with an unrelated name", "UPDATE schema_migrations SET name='0049_unrelated.sql' WHERE name='0049_feedback_screenshot_cleanup.sql'"],
      ["missing screenshot cleanup column despite recorded migration", "ALTER TABLE public.feedback DROP COLUMN screenshot_cleanup_key"],
      ["missing feedback table", "ALTER TABLE public.feedback RENAME TO unrelated_feedback"],
      ["missing queue table", "ALTER TABLE pgboss.queue RENAME TO unrelated_queue"],
      ["missing job table", "ALTER TABLE pgboss.job RENAME TO unrelated_job"],
      ["missing queue schema version", "DELETE FROM pgboss.version"],
      ["older queue schema", "UPDATE pgboss.version SET version=version-1"],
      ["newer queue schema", "UPDATE pgboss.version SET version=version+1"],
      ["negative minute budget", "UPDATE public.budgets SET per_minute=-1 WHERE service='llm'"],
      ["negative hour budget", "UPDATE public.budgets SET per_hour=-1 WHERE service='llm'"],
      ["negative day budget", "UPDATE public.budgets SET per_day=-1 WHERE service='llm'"],
      ["row-level security disabled", "ALTER TABLE public.feedback DISABLE ROW LEVEL SECURITY"],
      ["missing audit log", "ALTER TABLE public.audit_log RENAME TO unrelated_audit"],
      ["missing feedback attempt cleanup flag", "ALTER TABLE public.feedback_submission_attempts DROP COLUMN cleanup_needed"],
      ["empty receipts", "DELETE FROM public.receipts"],
      ["dangling publication analysis", "UPDATE public.publications SET analysis_id=999"],
      ["analysis belongs to another article", "WITH added AS (INSERT INTO public.articles(id,source_id,identity_key,url,title,discovered_at,timeline_at) VALUES ('other','s2','other','http://127.0.0.1:1/other','Other',now(),now()) RETURNING id) UPDATE public.analyses SET article_id=(SELECT id FROM added)"],
      ["detached default job partition", "ALTER TABLE pgboss.job DETACH PARTITION pgboss.job_common"],
      ["missing editorial overrides", "ALTER TABLE public.editorial_overrides RENAME TO unrelated_overrides"],
      ["missing model budget", "DELETE FROM public.budgets WHERE service='llm'"],
      ["missing model reserve", "DELETE FROM public.settings WHERE key='processing.request-reserve'"],
      ["missing source", "DELETE FROM public.sources WHERE id='s5'"],
    ] as const;
    for (const [name, damage] of cases) {
      await t.test(name, async () => {
        await assert.rejects(tx.savepoint(async sp => {
          await sp.unsafe(damage);
          await assert.rejects(checkRestoredDatabase(sp), { message: "Restored application schema validation failed" });
          throw rollback;
        }), error => error === rollback);
      });
    }
    assert.deepEqual(await checkRestoredDatabase(tx), populated);
    throw rollback;
  }), error => error === rollback);
});
