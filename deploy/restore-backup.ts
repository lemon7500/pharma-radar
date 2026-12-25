// Restore only into a fresh application database; never overwrite existing tables.
import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import postgres from "postgres";
import { BackupError, reportBackupFailure, restoreTarget, withTemporaryDump } from "./backup-files.ts";

async function main() {
  const [file]=process.argv.slice(2);
  if(!file || !process.env.DATABASE_URL) throw new BackupError("Supply a dump file and DATABASE_URL for a fresh database");
  const database=restoreTarget(process.env.DATABASE_URL);
  const name=database.pathname.slice(1);
  const env:NodeJS.ProcessEnv={PGHOST:database.hostname,PGPORT:database.port,
    PGUSER:decodeURIComponent(database.username),PGPASSWORD:decodeURIComponent(database.password),
    PGDATABASE:name,PGSSLMODE:database.searchParams.get("sslmode") || "require"};
  for(const key of ["PATH","SystemRoot","TEMP","TMP","TMPDIR","HOME","APPDATA","PGSSLROOTCERT","PGSSLCERT","PGSSLKEY","PGCONNECT_TIMEOUT"]) {
    if(process.env[key]) env[key]=process.env[key];
  }

  // COPY errors can contain an entire row. Do not capture or persist stderr.
  function restore(args:string[],listing=false) {
    return new Promise<string>((resolve,reject)=>{
      const child=spawn("pg_restore",args,{env,stdio:["ignore",listing?"pipe":"ignore","ignore"]});
      let out="";
      child.stdout?.setEncoding("utf8").on("data",(chunk:string)=>{out+=chunk;});
      child.once("error",()=>reject(new BackupError("pg_restore unavailable")));
      child.once("close",code=>{
        if(code===0) return resolve(out);
        reject(new BackupError(listing?"Archive listing failed":"Application restore failed"));
      });
    });
  }

  const list=await restore(["--list","--",file],true);
  if(!list.includes("TABLE public sources") || !list.includes("TABLE public receipts")) throw new BackupError("Not an application database archive");
  const db=postgres(database.toString(),{max:1,onnotice:()=>{}});
  let schemas:string[];
  try {
    const [tables]=await db<{n:number}[]>`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname IN ('public','pgboss')`;
    if(tables!.n>0) throw new BackupError("Restore refused: target application schemas contain tables");
    schemas=(await db<{nspname:string}[]>`SELECT nspname FROM pg_namespace WHERE nspname IN ('public','pgboss')`).map(r=>r.nspname);
    await db.unsafe("CREATE EXTENSION IF NOT EXISTS pg_trgm");
  } finally {await db.end();}
  // Skip only preexisting schemas. Keep the list private and fail closed on cleanup errors.
  const entries=list.split("\n").filter(line=>!schemas.some(schema=>line.includes(` SCHEMA - ${schema} `))).join("\n");
  await withTemporaryDump(path.resolve(".data/backups"),async toc=>{
    await writeFile(toc,entries,{flag:"wx",mode:0o600});
    await restore(["--no-owner","--no-acl","--exit-on-error","--single-transaction","--use-list",toc,"--dbname",name,"--",file]);
  });
  console.log("Application backup restored into the previously empty database.");
}
await main().catch(reportBackupFailure);
