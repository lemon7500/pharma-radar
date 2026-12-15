// Manual deployment verification: restore privately into the runner's disposable local database.
import {spawn} from "node:child_process";
import {writeFile} from "node:fs/promises";
import path from "node:path";
import postgres from "postgres";
import {createClient} from "@supabase/supabase-js";
import {BackupError,reportBackupFailure,withTemporaryDump,downloadBackup,verifyPendingBackup,decryptBackup,manualBackupRun} from "./backup-files.ts";

async function main() {
  const target=new URL(process.env.VERIFY_DATABASE_URL || "");
  if(!["localhost","127.0.0.1"].includes(target.hostname) || target.pathname!=="/pharma_restore") throw new BackupError("Verification requires the disposable local pharma_restore database");
  const client=createClient(process.env.SUPABASE_URL!,process.env.SUPABASE_SERVICE_ROLE_KEY!,{auth:{persistSession:false,autoRefreshToken:false}});
  const store=client.storage.from(process.env.SUPABASE_BACKUPS_BUCKET || "pharma-backups");
  const run=manualBackupRun(process.env);
  async function restore(payload:Buffer) {
    const dump=decryptBackup(payload,Buffer.from(process.env.BACKUP_ENCRYPTION_KEY || "","hex"));
    return withTemporaryDump(path.resolve(".data/backups"),async file=>{
     await writeFile(file,dump,{flag:"wx",mode:0o600});
     await new Promise<void>((resolve,reject)=>{
      const child=spawn(process.execPath,["deploy/restore-backup.ts",file],{env:{...process.env,DATABASE_URL:target.toString()},stdio:["ignore","ignore","pipe"]});
      let diagnostic="";
      child.stderr!.on("data",chunk=>{if(diagnostic.length<2048) diagnostic+=String(chunk).slice(0,2048);});
      child.on("error",()=>reject(new BackupError("Unable to start backup verification")));
      child.on("close",code=>{
        if(code===0) return resolve();
        if(diagnostic.includes("Restore refused: target application schemas contain tables")) {
          console.error("Restore refused: target application schemas contain tables");
        }
        reject(new BackupError("Cloud backup restore verification failed"));
      });
     });
     const db=postgres(target.toString(),{max:1,onnotice:()=>{}});
     try {
      const [sources]=await db<{n:number}[]>`SELECT count(*)::int AS n FROM sources`;
      const [migrations]=await db<{n:number}[]>`SELECT count(*)::int AS n FROM schema_migrations`;
      const [unsecured]=await db<{n:number}[]>`SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace s ON s.oid=c.relnamespace WHERE s.nspname='public' AND c.relkind='r' AND NOT c.relrowsecurity`;
      if(sources!.n!==5 || migrations!.n<37 || unsecured!.n!==0) throw new BackupError("Restored application schema validation failed");
      const counts:Record<string,number>={};
      for(const name of ["articles","analyses","receipts","publications"]) {
       const [row]=await db<{n:number}[]>`SELECT count(*)::int AS n FROM ${db(name)}`;
       counts[name]=row!.n;
      }
      return {cloudBackupRestored:true,sources:sources!.n,migrations:migrations!.n,rlsAllPublicTables:true,counts};
     } finally {await db.end();}
    });
  }
  const result=run ? await verifyPendingBackup(store,run,restore) : await restore(await downloadBackup(store));
  console.log(JSON.stringify(result));
}
await main().catch(reportBackupFailure);
