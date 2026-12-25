// Manual deployment verification: restore privately into the runner's disposable local database.
import {spawn} from "node:child_process";
import {writeFile} from "node:fs/promises";
import path from "node:path";
import postgres from "postgres";
import {checkRestoredDatabase} from "./restore-check.ts";
import {createClient} from "@supabase/supabase-js";
import {BackupError,reportBackupFailure,restoreTarget,withTemporaryDump,describeCurrentBackup,verifyPinnedBackup,verifyCurrentBackup,verifyPendingBackup,decryptBackup,verificationMode,inspectPendingBackup} from "./backup-files.ts";

async function main() {
  const mode=verificationMode(process.argv.slice(2),process.env);
  function backupReader() {
    const client=createClient(process.env.SUPABASE_URL!,process.env.SUPABASE_SERVICE_ROLE_KEY!,{auth:{persistSession:false,autoRefreshToken:false}});
    return client.storage.from(process.env.SUPABASE_BACKUPS_BUCKET || "pharma-backups");
  }
  if(mode.kind==="describe") {
    console.log(JSON.stringify(await describeCurrentBackup(backupReader())));
    return;
  }
  const target=restoreTarget(process.env.VERIFY_DATABASE_URL || "");
  if(!["localhost","127.0.0.1"].includes(target.hostname) || target.pathname!=="/pharma_restore") {
    throw new BackupError("Verification requires the disposable local pharma_restore database");
  }
  const store=backupReader();
  async function restore(payload:Buffer) {
    const dump=decryptBackup(payload,Buffer.from(process.env.BACKUP_ENCRYPTION_KEY || "","hex"));
    return withTemporaryDump(path.resolve(".data/backups"),async file=>{
     await writeFile(file,dump,{flag:"wx",mode:0o600});
     await new Promise<void>((resolve,reject)=>{
      const env:NodeJS.ProcessEnv={...process.env,DATABASE_URL:target.toString()};
      for(const key of Object.keys(env)) {
        if(/^(SUPABASE_|BACKUP_|VERIFY_DATABASE_URL$|PG(?:HOST|SERVICE|DATABASE|USER|PASSWORD|PORT|OPTIONS|PASSFILE))/i.test(key)) delete env[key];
      }
      const child=spawn(process.execPath,["deploy/restore-backup.ts",file],{env,stdio:["ignore","ignore","pipe"]});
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
      const checked=await db.begin("isolation level repeatable read read only", tx=>checkRestoredDatabase(tx));
      return {cloudBackupRestored:true,...checked};
     } finally {await db.end();}
    });
  }
  if(mode.kind==="pinned") {
    console.log(JSON.stringify(await verifyPinnedBackup(store,mode.fingerprint,restore)));
    return;
  }
  if(mode.kind==="inspect") {
    console.log(JSON.stringify(await inspectPendingBackup(store,mode.run,restore)));
    return;
  }
  const result=mode.kind==="publish"
    ? await verifyPendingBackup(store,mode.run,restore)
    : await verifyCurrentBackup(store,restore);
  console.log(JSON.stringify(result));
}
await main().catch(reportBackupFailure);
