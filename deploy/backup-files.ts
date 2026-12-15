// A manifest is published only after all encrypted parts exist. Free Storage caps files at 50 MB.
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import {mkdir,mkdtemp,rmdir,unlink} from "node:fs/promises";
import path from "node:path";
import type { createClient } from "@supabase/supabase-js";
export type BackupStore = Pick<ReturnType<ReturnType<typeof createClient>["storage"]["from"]>, "download" | "upload" | "remove">;
const PART_BYTES = 40 * 1024 * 1024;
const MAX_BYTES = 250 * 1024 * 1024 + 33;
// Only messages constructed by the backup code can reach public runner logs.
export class BackupError extends Error {}
export function reportBackupFailure(error:unknown):void {
  console.error(error instanceof BackupError ? error.message : "Backup operation failed");
  process.exitCode=1;
}

// Each process owns just one dump in a fresh private directory. Never clear
// a shared directory recursively. Cleanup failure must prevent a success log.
export async function withTemporaryDump<T>(root:string,work:(file:string)=>Promise<T>):Promise<T> {
  await mkdir(root,{recursive:true});
  const dir=await mkdtemp(path.join(root,"run-"));
  const file=path.join(dir,"archive.dump");
  try {
    return await work(file);
  } finally {
    try {
      await unlink(file).catch((error:NodeJS.ErrnoException)=>{
        if(error.code!=="ENOENT") throw error;
      });
      await rmdir(dir);
    } catch {
      throw new BackupError("Temporary backup cleanup failed. Check the private runner before retrying.");
    }
  }
}

const LATEST = "daily/latest.json";
const MANIFEST_LIMIT = 4096;
type Run = {runId:string;attempt:string};
type Manifest = {version:1;format:"PRBK1";at:string;bytes:number;sha256:string;parts:string[];run?:Run};

// Scheduled backups and local downloads keep the existing v1 format. A manual
// GitHub restore must not certify another execution's perfectly valid archive.
export function manualBackupRun(env:NodeJS.ProcessEnv):Run|undefined {
  if(env.GITHUB_ACTIONS!=="true" || env.GITHUB_EVENT_NAME!=="workflow_dispatch") return;
  const {GITHUB_RUN_ID:runId,GITHUB_RUN_ATTEMPT:attempt}=env;
  if(!runId || !attempt || !/^[1-9]\d{0,19}$/.test(runId) || !/^[1-9]\d{0,19}$/.test(attempt)) {
    throw new BackupError("Missing or invalid manual backup run identity");
  }
  return {runId,attempt};
}

async function readLatest(store:BackupStore,allowMissing=false):Promise<Buffer|null> {
  try {
    // Each read needs a distinct URL. The pointer is mutable, unlike the encrypted parts.
    const {data,error}=await store.download(LATEST,{cacheNonce:randomUUID()});
    if(error && allowMissing && "statusCode" in error && String(error.statusCode)==="404") return null;
    if(error || !data || data.size>MANIFEST_LIMIT) throw new Error();
    const body=Buffer.from(await data.arrayBuffer());
    if(body.length!==data.size) throw new Error();
    return body;
  } catch {
    throw new BackupError("Cannot read backup manifest");
  }
}
const hash = (data:Buffer) => createHash("sha256").update(data).digest("hex");
function parseManifest(text:string):Manifest {
  let m:Manifest;
  try {m=JSON.parse(text);} catch {throw new BackupError("Invalid backup manifest");}
  if(!m || m.version!==1 || m.format!=="PRBK1" || !Number.isInteger(m.bytes) || m.bytes<33 || m.bytes>MAX_BYTES
    || !/^[a-f0-9]{64}$/.test(m.sha256) || !Array.isArray(m.parts) || m.parts.length<1 || m.parts.length>7
    || new Set(m.parts).size!==m.parts.length
    || !m.parts.every((key,i)=>typeof key==="string" && /^daily\/[a-f0-9-]{36}\/part-\d{3}\.enc$/.test(key)
      && key.endsWith(`part-${String(i).padStart(3,"0")}.enc`) && key.split("/")[1]===m.parts[0]!.split("/")[1])) {
    throw new BackupError("Invalid backup manifest");
  }
  return m;
}
export function encryptBackup(dump:Buffer,key:Buffer):Buffer {
  if(key.length!==32) throw new BackupError("Backup key must contain 32 bytes");
  const iv=randomBytes(12);
  const cipher=createCipheriv("aes-256-gcm",key,iv);
  const ciphertext=Buffer.concat([cipher.update(dump),cipher.final()]);
  return Buffer.concat([Buffer.from("PRBK1"),iv,cipher.getAuthTag(),ciphertext]);
}
export function decryptBackup(payload:Buffer,key:Buffer):Buffer {
  if(key.length!==32 || payload.length<33 || payload.subarray(0,5).toString()!=="PRBK1") throw new BackupError("Invalid backup or key");
  const decipher=createDecipheriv("aes-256-gcm",key,payload.subarray(5,17));
  decipher.setAuthTag(payload.subarray(17,33));
  try {
    return Buffer.concat([decipher.update(payload.subarray(33)),decipher.final()]);
  } catch {
    throw new BackupError("Backup authentication failed");
  }
}
export async function uploadBackup(store:BackupStore,payload:Buffer,run?:Run):Promise<void> {
  if(payload.length<33 || payload.length>MAX_BYTES) throw new BackupError("Backup exceeds the free storage allocation");
  const previous=await readLatest(store,true);
  const old=previous ? parseManifest(previous.toString("utf8")) : null;
  const prefix=`daily/${randomUUID()}`;
  const parts:string[]=[];
  let published=false;
  let manifestAttempted=false;
  try {
    for(let offset=0;offset<payload.length;offset+=PART_BYTES) {
      const name=`${prefix}/part-${String(parts.length).padStart(3,"0")}.enc`;
      // Track even a response lost after upload, so a failed run can clean its own objects.
      parts.push(name);
      const {error}=await store.upload(name,payload.subarray(offset,offset+PART_BYTES),{contentType:"application/octet-stream",upsert:false});
      if(error) throw new BackupError("Backup part upload failed");
    }
    const manifest:Manifest={version:1,format:"PRBK1",at:new Date().toISOString(),bytes:payload.length,sha256:hash(payload),parts,run};
    const encoded=JSON.stringify(manifest);
    manifestAttempted=true;
    const {error}=await store.upload(LATEST,encoded,{contentType:"application/json",cacheControl:"0",upsert:true});
    if(error) throw new BackupError("Backup manifest upload failed");
    // An acknowledged write can still leave the old pointer visible. Until
    // confirmed, either set of parts may be live. Never try to roll it back here.
    const current=await readLatest(store);
    if(!current?.equals(Buffer.from(encoded))) throw new BackupError("Backup manifest readback mismatch");
    published=true;
    if(old) {
      const {error}=await store.remove(old.parts);
      if(error) console.warn("Previous backup parts need manual cleanup; latest backup is complete.");
    }
  } finally {
    // A lost response may mean the manifest already points here. Keep both copies in that case.
    if(!published && !manifestAttempted && parts.length) await store.remove(parts).catch(()=>{});
  }
}
export async function downloadBackup(store:BackupStore,expected?:Run):Promise<Buffer> {
  const bytesRead=await readLatest(store);
  if(!bytesRead) throw new BackupError("Backup manifest download failed");
  const manifest=parseManifest(bytesRead.toString("utf8"));
  if(expected && (manifest.run?.runId!==expected.runId || manifest.run?.attempt!==expected.attempt)) {
    throw new BackupError("Backup is not from this run and attempt. Repeat the full backup and verification together.");
  }
  const chunks:Buffer[]=[];
  let bytes=0;
  for(const name of manifest.parts) {
    const {data,error}=await store.download(name);
    if(error || !data || data.size>PART_BYTES) throw new BackupError("Backup part download failed");
    const chunk=Buffer.from(await data.arrayBuffer());
    bytes+=chunk.length;
    if(bytes>MAX_BYTES) throw new BackupError("Backup size exceeds limit");
    chunks.push(chunk);
  }
  const payload=Buffer.concat(chunks);
  if(bytes!==manifest.bytes || hash(payload)!==manifest.sha256) throw new BackupError("Backup integrity check failed");
  return payload;
}
