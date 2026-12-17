// Linux CI supplies PostgreSQL 17 clients. All Storage calls go to a local HTTP server.
import "./setup.ts";
import assert from "node:assert/strict";
import { createHash,randomBytes } from "node:crypto";
import http from "node:http";
import { spawn } from "node:child_process";
import { writeFile,unlink,readdir } from "node:fs/promises";
import path from "node:path";
import { test,after } from "node:test";
import postgres from "postgres";
import { createClient } from "@supabase/supabase-js";
import { sql,closeDb } from "@aihot/backend/db";
import { getBoss,stopBoss } from "@aihot/backend/jobs/queue";
import { downloadBackup,decryptBackup } from "../deploy/backup-files.ts";
after(closeDb);
function run(command:string,args:string[],env:NodeJS.ProcessEnv) {
  return new Promise<string>((resolve,reject)=>{
    const child=spawn(command,args,{env,stdio:["ignore","pipe","pipe"]});
    let message="",output="";
    child.stdout!.on("data",data=>{output=(output+String(data)).slice(0,4097);});
    child.stderr!.on("data",data=>{message=(message+String(data)).slice(0,4097);});
    child.on("error",()=>reject(new Error("Unable to start test command")));
    child.on("close",code=>{
      if(code===0 && !message && output.length<=4096) return resolve(output.trim());
      // Do not print raw database diagnostics or command output on assertion failures.
      const known=["Selected backup manifest changed","Backup authentication failed","Application restore failed","Restored application schema validation failed",
        "Restore refused: target application schemas contain tables\nCloud backup restore verification failed"];
      const reason=message.trim();
      reject(new Error(code===1 && !output && known.includes(reason) ? reason : "Unexpected backup command result"));
    });
  });
}

async function withVerifier(url:URL,work:(db:ReturnType<typeof postgres>)=>Promise<void>) {
  assert.equal(url.pathname,"/pharma_restore");
  // Never adopt or remove a database that this test didn't create.
  await sql.unsafe("CREATE DATABASE pharma_restore");
  try {
    const db=postgres(url.toString(),{max:1,onnotice:()=>{}});
    try {await work(db);} finally {await db.end();}
  } finally {await sql.unsafe("DROP DATABASE pharma_restore");}
}

function watchStorage(files:Map<string,Buffer>,writes:()=>number) {
  const before=new Map([...files].map(([name,data])=>[name,Buffer.from(data)] as const));
  const count=writes();
  return ()=>{
    assert.equal(writes(),count);
    assert.equal(files.size,before.size);
    for(const [name,data] of before) assert.ok(files.get(name)?.equals(data));
  };
}

// Work only on the disposable copy created by this test, never on the suite database.
async function seedCopy(db:ReturnType<typeof postgres>) {
  await db.begin(async tx=>{
    const [target]=await tx`SELECT current_database() AS name`;
    assert.equal(target!.name,"backup_restore_ci");
    await tx`TRUNCATE public.sources, public.receipts CASCADE`;
    await tx`INSERT INTO public.budgets(service,per_minute,per_hour,per_day)
      VALUES ('llm',20,200,500) ON CONFLICT (service) DO UPDATE SET per_minute=20,per_hour=200,per_day=500`;
    await tx`INSERT INTO public.settings(key,value)
      VALUES ('processing.request-reserve','{"enabled":true,"perHour":40,"perDay":200}')
      ON CONFLICT (key) DO UPDATE SET value=excluded.value`;
    await tx`INSERT INTO sources(id,name,kind,enabled)
      SELECT 's'||i,'Synthetic '||i,'external',false FROM generate_series(1,5) i`;
    await tx`INSERT INTO articles(id,source_id,identity_key,url,title,discovered_at,timeline_at)
      VALUES ('item','s1','item','http://127.0.0.1:1/item','Fixture',now(),now())`;
    await tx`INSERT INTO receipts(id,logical_key,service,purpose,status,origin)
      VALUES (1,'fixture','test','offline','completed','imported')`;
    await tx`INSERT INTO receipts(id,logical_key,service,purpose,status,attempts)
      VALUES (2,'blocked','llm','offline','unknown',1)`;
    await tx`INSERT INTO receipt_attempts(id,receipt_id,attempt,service,status,workload_class)
      VALUES (1,2,1,'llm','unknown','recent')`;
    await tx`INSERT INTO analyses(id,article_id,input_revision,origin) VALUES (1,'item',1,'rule')`;
    await tx`INSERT INTO publications(article_id,analysis_id,title,source_id,channel,url,discovered_at,timeline_at,sort_at)
      SELECT id,1,title,source_id,'news',url,discovered_at,timeline_at,timeline_at FROM articles`;
  });
}

test("a real PostgreSQL archive uploads privately, decrypts and restores its application tables",{skip:process.env.TEST_PG_BACKUP!=="true" && "PostgreSQL 17 client integration runs in Linux CI"},async t=>{
  const database=new URL(process.env.DATABASE_URL!);
  assert.ok(["127.0.0.1","localhost"].includes(database.hostname));
  assert.match(database.pathname,/^\/[a-zA-Z0-9_]+_(?:test|ci)$/);
  assert.ok([...database.searchParams.keys()].every(k=>k==="sslmode"));
  const [localDb]=await sql`SELECT current_database() AS name`;
  assert.equal(localDb!.name,database.pathname.slice(1));
  const writes:string[][]=[];
  const checkWrites=(start:number,expected:string[][])=>{
    assert.ok(JSON.stringify(writes.slice(start))===JSON.stringify(expected),"Unexpected object mutation sequence");
  };
  const files=new Map<string,Buffer>();
  let storageFailure=false;
  async function respond(req:http.IncomingMessage,res:http.ServerResponse) {
    assert.ok(req.headers.apikey==="local-backup-test-key");
    const url=new URL(req.url!,"http://127.0.0.1");
    const key=decodeURIComponent(url.pathname.split("pharma-backups/")[1] || "");
    if(req.method==="GET") assert.ok(url.searchParams.has("cacheNonce"));
    if(req.method==="GET") {
      const file=files.get(key);
      res.writeHead(file?200:404,{"content-type":file?"application/octet-stream":"application/json"});
      res.end(file || JSON.stringify({message:"not found",error:"not found",statusCode:"404"}));
      return;
    }
    const chunks:Buffer[]=[];
    for await(const chunk of req) chunks.push(Buffer.from(chunk));
    const removed:string[]=req.method==="DELETE" ? JSON.parse(Buffer.concat(chunks).toString()).prefixes : [];
    writes.push(req.method==="DELETE" ? ["DELETE",...removed] : [req.method ?? "",key]);
    if(req.method==="POST") {
      if(req.headers["x-upsert"]!=="true" && files.has(key)) {
        res.writeHead(409,{"content-type":"application/json"});res.end(JSON.stringify({statusCode:"409",message:"already exists"}));return;
      }
      files.set(key,Buffer.concat(chunks));
    }
    if(req.method==="DELETE") for(const name of removed) files.delete(name);
    res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify({Key:key}));
  }
  const server=http.createServer((req,res)=>{
    void respond(req,res).catch(()=>{
      storageFailure=true;
      if(!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  const storageUrl=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
  const key=randomBytes(32);
  database.searchParams.set("sslmode","disable");
  const restoredUrl=new URL(database);restoredUrl.pathname="/backup_restore_ci";
  const verifyUrl=new URL(database);verifyUrl.pathname="/pharma_restore";
  let restored:ReturnType<typeof postgres>|undefined;
  let created=false;
  let ownsDump=false;
  const dump=path.resolve(".data/backups/integration-"+randomBytes(12).toString("hex")+".dump");
  const clientEnv={PATH:process.env.PATH,HOME:process.env.HOME};
  try {
    await getBoss();await stopBoss();
    await sql.unsafe("CREATE DATABASE backup_restore_ci");created=true;
    restored=postgres(restoredUrl.toString(),{max:1,onnotice:()=>{}});
    const env={...clientEnv,GITHUB_EVENT_NAME:"schedule",DATABASE_URL:database.toString(),SUPABASE_URL:storageUrl,SUPABASE_SERVICE_ROLE_KEY:"local-backup-test-key",SUPABASE_BACKUPS_BUCKET:"pharma-backups",BACKUP_ENCRYPTION_KEY:key.toString("hex")};
    await run(process.execPath,["deploy/backup.ts"],env);
    assert.deepEqual([...files.keys()].map(k=>k.endsWith(".enc")?"part":k).sort(),["daily/latest.json","part"]);
    const store=createClient(storageUrl,"local-backup-test-key",{auth:{persistSession:false,autoRefreshToken:false}}).storage.from("pharma-backups");
    await writeFile(dump,decryptBackup(await downloadBackup(store),key),{flag:"wx",mode:0o600});
    ownsDump=true;
    const restore=()=>run(process.execPath,["deploy/restore-backup.ts",dump],{...clientEnv,DATABASE_URL:restoredUrl.toString()});
    // A type with the table's name is a late conflict in an otherwise empty target.
    await restored.unsafe("CREATE TYPE public.sources AS ENUM ('fixture_conflict')");
    const directory=path.dirname(dump);
    const before=await readdir(directory);
    await assert.rejects(restore(),error=>error instanceof Error && error.message.trim().endsWith("Application restore failed") && !error.message.includes("pg_restore:"));
    assert.deepEqual(await readdir(directory),before);
    const [left]=await restored<{n:number}[]>`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname IN ('public','pgboss')`;
    assert.equal(left!.n,0);
    await restored.unsafe("DROP TYPE public.sources");
    await restore();
    for(const table of ["sources","receipts","receipt_attempts","analyses"]) {
      const [original]=await sql.unsafe(`SELECT count(*)::int AS n FROM ${table}`);
      const copiedRows:Array<{n:number}>=await restored.unsafe<{n:number}[]>(`SELECT count(*)::int AS n FROM ${table}`);
      assert.equal(copiedRows[0]!.n,original!.n,`${table} restored without losing rows`);
    }

    const local={...clientEnv,SUPABASE_URL:storageUrl,
      SUPABASE_SERVICE_ROLE_KEY:"local-backup-test-key",SUPABASE_BACKUPS_BUCKET:"pharma-backups",
      BACKUP_ENCRYPTION_KEY:key.toString("hex"),VERIFY_DATABASE_URL:verifyUrl.toString()};
    const manual={...local,GITHUB_ACTIONS:"true",GITHUB_EVENT_NAME:"workflow_dispatch",
      GITHUB_RUN_ID:"701",GITHUB_RUN_ATTEMPT:"2"};
    const stage=(identity:NodeJS.ProcessEnv)=>run(process.execPath,["deploy/backup.ts"],
      {...identity,DATABASE_URL:restoredUrl.toString()});
    const verify=(identity:NodeJS.ProcessEnv,...args:string[])=>run(process.execPath,
      ["deploy/verify-cloud-backup.ts",...args],identity);
    const latest="daily/latest.json",pending="daily/pending.json";
    // Use the controlled five-source database for the scheduled drill too.
    // The shared suite database is intentionally not a verification fixture.
    await seedCopy(restored);
    await stage({...local,GITHUB_EVENT_NAME:"schedule"});
    const previous=files.get(latest)!;
    const previousPart=JSON.parse(previous.toString()).parts[0];
    const previousData=files.get(previousPart)!;
    assert.ok(previousData);
    const metadata={...clientEnv,SUPABASE_URL:storageUrl,SUPABASE_SERVICE_ROLE_KEY:local.SUPABASE_SERVICE_ROLE_KEY,
      SUPABASE_BACKUPS_BUCKET:local.SUPABASE_BACKUPS_BUCKET};
    const scheduledPin=createHash("sha256").update(previous).digest("hex");
    await t.test("select an existing scheduled archive without a decryption key or database",async()=>{
      const stable=watchStorage(files,()=>writes.length);
      const selection=JSON.parse(await verify(metadata,"--describe-current"));
      const m=JSON.parse(previous.toString());
      assert.deepEqual(selection,{fingerprint:scheduledPin,createdAt:m.at,encryptedBytes:m.bytes,partCount:m.parts.length});
      stable();
    });
    const assertFixture=async(db:ReturnType<typeof postgres>)=>{
      const [row]=await db`SELECT (SELECT count(*)::int FROM public.sources) AS sources,
        (SELECT count(*)::int FROM public.publications WHERE article_id='item' AND analysis_id=1) AS publications`;
      assert.equal(row!.sources,5);
      assert.equal(row!.publications,1);
      const [blocked]=await db`SELECT count(*)::int AS n FROM public.receipts r
        JOIN public.receipt_attempts a ON a.receipt_id=r.id AND a.attempt=r.attempts
        WHERE r.logical_key='blocked' AND r.status='unknown' AND a.status='unknown'
          AND r.origin='live' AND r.service='llm' AND r.attempts=1
          AND a.origin='live' AND a.service='llm' AND a.workload_class='recent'`;
      assert.equal(blocked!.n,1);
    };
    await t.test("restore a pinned scheduled generation including a blocked request",async()=>{
      const stable=watchStorage(files,()=>writes.length);
      assert.equal(JSON.parse(previous.toString()).run,undefined);
      await withVerifier(verifyUrl,async db=>{
        const checked=JSON.parse(await verify(local,"--verify-current",scheduledPin));
        assert.equal(checked.selection.fingerprint,scheduledPin);
        assert.equal(checked.result.cloudBackupRestored,true);
        await assertFixture(db);
      });
      stable();
    });
    const stageAt=writes.length;
    await stage(manual);
    assert.ok(files.get(latest)?.equals(previous));
    assert.ok(files.get(previousPart)?.equals(previousData));
    const journal=JSON.parse(files.get(pending)!.toString());
    assert.ok(Buffer.from(journal.before).equals(previous));
    const candidate=JSON.parse(journal.after);
    assert.ok(candidate.run.runId==="701" && candidate.run.attempt==="2");
    checkWrites(stageAt,[["POST",pending],["POST",candidate.parts[0]]]);
    const staged=files.get(candidate.parts[0])!;
    assert.ok(staged);
    const checkStaged=watchStorage(files,()=>writes.length);

    await t.test("inspect a staged archive and refuse a nonempty target without storage writes",async()=>{
      await withVerifier(verifyUrl,async db=>{
        const inspected=await verify(local,"--inspect-pending","701","2");
        assert.ok(inspected===JSON.stringify({interruptedBackupInspected:true,latestAtInspection:"before"}));
        checkStaged();
        await assertFixture(db);
        await db`CREATE TABLE public.restore_marker AS SELECT 71 AS value`;
        await assert.rejects(verify(manual),/^Error: Restore refused: target application schemas contain tables\nCloud backup restore verification failed$/);
        checkStaged();
        const [marker]=await db`SELECT value FROM public.restore_marker`;
        assert.equal(marker!.value,71);
        await assertFixture(db);
      });
    });

    await t.test("retry the same encrypted generation in a fresh database, then restore latest read-only",async t=>{
      checkStaged();
      const publishAt=writes.length;
      const migrations=(await readdir("database/migrations")).filter(n=>n.endsWith(".sql")).length;
      const expected={cloudBackupRestored:true,sources:5,migrations,rlsAllPublicTables:true,
        counts:{articles:1,analyses:1,receipts:2,publications:1}};
      await withVerifier(verifyUrl,async db=>{
        const result=await verify(manual);
        assert.ok(result===JSON.stringify(expected));
        await assertFixture(db);
      });
      assert.ok(files.get(latest)?.equals(Buffer.from(journal.after)));
      assert.ok(files.get(candidate.parts[0])?.equals(staged));
      const claim=candidate.parts[0].replace(/part-000\.enc$/,"publishing.json");
      checkWrites(publishAt,[["POST",claim],["POST",latest],["DELETE",previousPart],["DELETE",claim],["DELETE",pending]]);
      assert.equal(files.has(previousPart),false);
      assert.equal(files.has(pending),false);
      assert.equal(files.size,2);
      const checkPublished=watchStorage(files,()=>writes.length);
      await t.test("only the selected generation can be restored and verified without storage writes",async()=>{
        const selection=JSON.parse(await verify(metadata,"--describe-current"));
        const pin=createHash("sha256").update(files.get(latest)!).digest("hex");
        assert.equal(selection.fingerprint,pin);
        assert.notEqual(pin,scheduledPin);
        checkPublished();
        await withVerifier(verifyUrl,async db=>{
          await assert.rejects(verify(local,"--verify-current",scheduledPin),/^Error: Selected backup manifest changed$/);
          await assert.rejects(verify({...local,BACKUP_ENCRYPTION_KEY:randomBytes(32).toString("hex")},
            "--verify-current",pin),/^Error: Backup authentication failed$/);
          checkPublished();
          const checked=JSON.parse(await verify(local,"--verify-current",pin));
          assert.deepEqual(checked,{selection,result:expected});
          await assertFixture(db);
          await assert.rejects(verify(local,"--verify-current",pin),
            /^Error: Restore refused: target application schemas contain tables\nCloud backup restore verification failed$/);
        });
        checkPublished();
      });
      await withVerifier(verifyUrl,async db=>{
        const result=await verify(local);
        assert.ok(result===JSON.stringify(expected));
        await assertFixture(db);
      });
      checkPublished();
    });

    await t.test("a missing live attempt stops publication and leaves both generations intact",async()=>{
      // Isolate this failure in the in-memory storage stub.
      const published=new Map(files);
      const invalid={...manual,GITHUB_RUN_ID:"703"};
      await restored!`DELETE FROM public.receipt_attempts WHERE receipt_id=2`;
      const invalidAt=writes.length;
      await stage(invalid);
      const next=JSON.parse(JSON.parse(files.get(pending)!.toString()).after);
      checkWrites(invalidAt,[["POST",pending],["POST",next.parts[0]]]);
      for(const [name,data] of published) assert.ok(files.get(name)?.equals(data));
      const checkInvalid=watchStorage(files,()=>writes.length);
      await withVerifier(verifyUrl,async db=>{
        await assert.rejects(verify(invalid),/^Error: Restored application schema validation failed$/);
        const [row]=await db`SELECT count(*)::int AS n FROM public.receipts WHERE status='unknown'`;
        assert.equal(row!.n,1);
        const [missing]=await db`SELECT count(*)::int AS n FROM public.receipt_attempts`;
        assert.equal(missing!.n,0);
        checkInvalid();
      });
      // Reset only the synthetic fixtures for the independent source-count test below.
      files.clear();
      for(const [name,data] of published) files.set(name,data);
      await seedCopy(restored!);
      await assertFixture(restored!);
    });

    await t.test("successful SQL import with wrong source count cannot publish or retire latest",async()=>{
      const invalid={...manual,GITHUB_RUN_ID:"702"};
      await restored!`INSERT INTO public.sources(id,name,kind,enabled) VALUES ('s6','Extra','external',false)`;
      const invalidAt=writes.length;
      await stage(invalid);
      assert.ok(files.get(latest)?.equals(Buffer.from(journal.after)));
      assert.ok(files.get(candidate.parts[0])?.equals(staged));
      assert.ok(files.has(pending));
      const next=JSON.parse(JSON.parse(files.get(pending)!.toString()).after);
      checkWrites(invalidAt,[["POST",pending],["POST",next.parts[0]]]);
      const checkInvalid=watchStorage(files,()=>writes.length);
      await withVerifier(verifyUrl,async db=>{
        await assert.rejects(verify(invalid),/^Error: Restored application schema validation failed$/);
        const [row]=await db`SELECT count(*)::int AS n FROM public.sources`;
        assert.equal(row!.n,6);
        checkInvalid();
      });
    });
    assert.equal(storageFailure,false);
  } finally {
    try {
      await restored?.end();
      if(created) await sql.unsafe("DROP DATABASE backup_restore_ci");
    } finally {
      try {if(ownsDump) await unlink(dump);}
      finally {await new Promise<void>(resolve=>server.close(()=>resolve()));}
    }
  }
});
