// A manifest is published only after all encrypted parts exist. Free Storage caps files at 50 MB.
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import {mkdir,mkdtemp,rmdir,unlink} from "node:fs/promises";
import path from "node:path";
import type { createClient } from "@supabase/supabase-js";
export type BackupStore = Pick<ReturnType<ReturnType<typeof createClient>["storage"]["from"]>, "download" | "upload" | "remove">;
type BackupReader = Pick<BackupStore,"download">;
const PART_BYTES = 40 * 1024 * 1024;
const MAX_BYTES = 250 * 1024 * 1024 + 33;
// Only messages constructed by the backup code can reach public runner logs.
export class BackupError extends Error {}
export function reportBackupFailure(error:unknown):void {
  console.error(error instanceof BackupError ? error.message : "Backup operation failed");
  process.exitCode=1;
}

// Both postgres.js and pg_restore must check and write the same database.
// Resolve defaults explicitly so ambient PGPORT and URL startup options cannot redirect either step.
export function restoreTarget(raw:string):URL {
  const rejected=new BackupError("Invalid restore target");
  let target:URL;
  try {
    target=new URL(raw);
    if(decodeURIComponent(target.username+":"+target.password).includes("\0")) throw rejected;
  } catch {throw rejected;}
  if(!["postgres:","postgresql:"].includes(target.protocol) || !target.username
      || !/^[a-zA-Z0-9._-]+$/.test(target.hostname) || target.port==="0"
      || !/^\/[a-zA-Z0-9._-]+$/.test(target.pathname) || target.hash
      || !/^(\?sslmode=(disable|require|verify-ca|verify-full))?$/.test(target.search)) {
    throw rejected;
  }
  if(!target.port) target.port="5432";
  if(!target.search) target.searchParams.set("sslmode","require");
  return target;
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

const PENDING = "daily/pending.json";
const LATEST = "daily/latest.json";
const MANIFEST_LIMIT = 4096;
type Run = {runId:string;attempt:string};
type Manifest = {version:1;format:"PRBK1";at:string;bytes:number;sha256:string;parts:string[];run?:Run};

// Scheduled backups and local downloads keep the existing v1 format. A manual
// GitHub restore must not certify another execution's perfectly valid archive.
export function manualBackupRun(env:NodeJS.ProcessEnv):Run|undefined {
  if(env.GITHUB_ACTIONS!=="true" || env.GITHUB_EVENT_NAME!=="workflow_dispatch") return;
  return requireRun(env.GITHUB_RUN_ID,env.GITHUB_RUN_ATTEMPT);
}
function requireRun(runId?:string,attempt?:string):Run {
  if(typeof runId!=="string" || typeof attempt!=="string" || !/^[1-9]\d{0,19}$/.test(runId) || !/^[1-9]\d{0,19}$/.test(attempt)) {
    throw new BackupError("Missing or invalid manual backup run identity");
  }
  return {runId,attempt};
}

function validFingerprint(input:unknown):input is string {
  return typeof input==="string" && /^[a-f0-9]{64}$/.test(input);
}

// Local inspection options never fall through to publishing.
export function verificationMode(args:string[],env:NodeJS.ProcessEnv) {
  if(args.length) {
    if(env.GITHUB_ACTIONS===undefined && env.CI===undefined) {
      if(args.length===1 && args[0]==="--describe-current") return {kind:"describe"} as const;
      if(args.length===2 && args[0]==="--verify-current" && validFingerprint(args[1])) {
        return {kind:"pinned",fingerprint:args[1]} as const;
      }
      if(args.length===3 && args[0]==="--inspect-pending") {
        return {kind:"inspect",run:requireRun(args[1],args[2])} as const;
      }
    }
    throw new BackupError("Invalid backup inspection options or environment");
  }
  const run=manualBackupRun(env);
  if(run) return {kind:"publish",run} as const;
  if(env.GITHUB_ACTIONS==="true") throw new BackupError("Manual backup verification requires a run identity");
  return {kind:"current"} as const;
}

// A storage error may carry an HTTP status and a separate application code.
// A conflicting response, including 403/503 with a 404 body, proves nothing.
function notFound(error:unknown):boolean {
  return !!error && typeof error==="object" && "statusCode" in error &&
    (error.statusCode==="404" || error.statusCode===404) &&
    (!("status" in error) || error.status===404 || error.status==="404");
}
async function readManifest(store:BackupReader,name:string,allowMissing=false):Promise<Buffer|null> {
  try {
    // Each read needs a distinct URL. The pointer is mutable, unlike the encrypted parts.
    const {data,error}=await store.download(name,{cacheNonce:randomUUID()});
    if(allowMissing && data===null && notFound(error)) return null;
    if(error || !data || data.size>(name===PENDING ? 3*MANIFEST_LIMIT : MANIFEST_LIMIT)) throw new Error();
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
    || typeof m.sha256!=="string" || !/^[a-f0-9]{64}$/.test(m.sha256) || !Array.isArray(m.parts) || m.parts.length!==Math.ceil(m.bytes/PART_BYTES) || m.parts.length>7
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

// The non-upserting journal serializes promotions across jobs. It carries a
// recoverable v1 manifest for the previous generation until retirement.
type Rotation = {before:string|null;after:string};

function unpack(bytes:Buffer):Rotation {
  let r:Rotation;
  try { r=JSON.parse(bytes.toString("utf8")); }
  catch { throw new BackupError("Invalid backup rotation"); }
  if(!r || typeof r.after!=="string" || Buffer.byteLength(r.after)>MANIFEST_LIMIT ||
     !(r.before===null || (typeof r.before==="string" && Buffer.byteLength(r.before)<=MANIFEST_LIMIT))) {
    throw new BackupError("Invalid backup rotation");
  }
  const next=parseManifest(r.after);
  if(r.before!==null && parseManifest(r.before).parts[0]===next.parts[0]) {
    throw new BackupError("Overlapping backup generations");
  }
  return r;
}
async function checkCurrent(store:BackupReader,expected:string|null) {
  const current=await readManifest(store,LATEST,expected===null);
  if(expected===null ? current!==null : !current?.equals(Buffer.from(expected))) {
    throw new BackupError("Backup manifest readback mismatch");
  }
}
async function checkJournal(store:BackupReader,bytes:Buffer) {
  if(!(await readManifest(store,PENDING))?.equals(bytes)) throw new BackupError("Backup rotation changed");
}
async function put(store:BackupStore,name:string,data:string|Buffer) {
  const json=typeof data==="string";
  try {
    const {error}=await store.upload(name,data,json
      ? {contentType:"application/json",cacheControl:"0",upsert:name===LATEST}
      : {contentType:"application/octet-stream",upsert:false});
    if(error) throw new Error();
  } catch {
    throw new BackupError(!json ? "Backup part upload failed. Inspect the pending rotation before retrying." :
      name===LATEST ? "Backup manifest upload failed" : "Backup rotation not confirmed");
  }
}
async function removeObjects(store:BackupStore,names:string[]) {
  try {
    const {error}=await store.remove(names);
    if(error) throw new Error();
  } catch {
    throw new BackupError("Backup cleanup failed. Check private storage before retrying.");
  }
}
async function readPart(store:BackupReader,name:string,expected:number) {
  try {
    const {data,error}=await store.download(name,{cacheNonce:randomUUID()});
    if(error || !data || data.size!==expected) throw new Error();
    const chunk=Buffer.from(await data.arrayBuffer());
    if(chunk.length!==expected) throw new Error();
    return chunk;
  } catch {
    throw new BackupError("Backup part download failed");
  }
}
async function readPayload(store:BackupReader,m:Manifest) {
  const chunks:Buffer[]=[];
  for(const [i,name] of m.parts.entries()) {
    chunks.push(await readPart(store,name,Math.min(PART_BYTES,m.bytes-i*PART_BYTES)));
  }
  const payload=Buffer.concat(chunks);
  if(payload.length!==m.bytes || hash(payload)!==m.sha256) throw new BackupError("Backup integrity check failed");
  return payload;
}
function matchRun(m:Manifest,expected:Run) {
  if(m.run?.runId!==expected.runId || m.run?.attempt!==expected.attempt) {
    throw new BackupError("Backup is not from this run and attempt. Inspect the pending rotation before retrying.");
  }
}

async function stage(store:BackupStore,payload:Buffer,run?:Run):Promise<Buffer> {
  if(payload.length<33 || payload.length>MAX_BYTES) throw new BackupError("Backup exceeds the free storage allocation");
  if(await readManifest(store,PENDING,true)) throw new BackupError("Unresolved backup rotation. Inspect before retrying.");
  const previous=await readManifest(store,LATEST,true);
  const before=previous?.toString("utf8")??null;
  if(before!==null) parseManifest(before);
  const prefix=`daily/${randomUUID()}`;
  const parts:string[]=[];
  for(let i=0;i<Math.ceil(payload.length/PART_BYTES);i++) {
    parts.push(`${prefix}/part-${String(i).padStart(3,"0")}.enc`);
  }
  const manifest:Manifest={version:1,format:"PRBK1",at:new Date().toISOString(),bytes:payload.length,sha256:hash(payload),parts,run};
  const journal=JSON.stringify({before,after:JSON.stringify(manifest)});
  const bytes=Buffer.from(journal);
  unpack(bytes);
  // Claim the generation before uploading anything. A losing writer leaves
  // no encrypted objects and must never clean another writer's journal.
  await put(store,PENDING,journal);
  await checkJournal(store,bytes);
  await checkCurrent(store,before);
  // After a timeout even a successful DELETE followed by 404 can precede
  // a late upload. Keep every intended key in the journal on any failure.
  for(const [i,name] of parts.entries()) {
    await put(store,name,payload.subarray(i*PART_BYTES,(i+1)*PART_BYTES));
  }
  await checkJournal(store,bytes);
  return bytes;
}

async function retire(store:BackupStore,retired:string[]) {
  await removeObjects(store,retired);
  // A successful DELETE may represent a partial or empty removal. Require
  // an explicit not-found response for each retired object before releasing
  // the journal. The SDK's HEAD helper also returns false for HTTP 400.
  for(const key of retired) {
    try {
      const {data,error}=await store.download(key,{cacheNonce:randomUUID()});
      if(data!==null || !notFound(error)) throw new Error();
    } catch {
      throw new BackupError("Backup retirement not confirmed. Check private storage before retrying.");
    }
  }
}
async function release(store:BackupStore,bytes:Buffer,expected:string|null) {
  await checkJournal(store,bytes);
  await checkCurrent(store,expected);
  await removeObjects(store,[PENDING]);
  if(await readManifest(store,PENDING,true)) throw new BackupError("Backup rotation cleanup not confirmed");
}

async function publish(store:BackupStore,bytes:Buffer,claim?:string) {
  const {before,after}=unpack(bytes);
  const next=parseManifest(after);
  await checkJournal(store,bytes);
  await checkCurrent(store,before);
  await put(store,LATEST,after);
  await checkCurrent(store,after);
  // This is still a provisional switch. Check the actual bytes at their
  // published paths, not just a HEAD result. Do not roll back a lost write:
  // pending.json preserves the explicit previous recovery point on failure.
  await readPayload(store,next);
  await checkJournal(store,bytes);
  await checkCurrent(store,after);
  if(before!==null) await retire(store,parseManifest(before).parts);
  if(claim) await retire(store,[claim]);
  await release(store,bytes,after);
}

// A manual backup must pass an actual isolated restore in its verification job.
// Scheduled runs transfer the encrypted bytes once, just before retirement.
export async function uploadBackup(store:BackupStore,payload:Buffer,run?:Run):Promise<void> {
  const bytes=await stage(store,payload,run);
  if(run) return;
  await publish(store,bytes);
}

export async function verifyPendingBackup<T>(store:BackupStore,run:Run,restore:(payload:Buffer)=>Promise<T>):Promise<T> {
  const bytes=await readManifest(store,PENDING);
  if(!bytes) throw new BackupError("Missing pending backup");
  const {before,after}=unpack(bytes);
  const next=parseManifest(after);
  matchRun(next,run);
  await checkCurrent(store,before);
  const result=await restore(await readPayload(store,next));
  // A second verifier with the same run identity may finish restoring at
  // the same time. Exactly one can create this generation-specific claim.
  // Recheck the journal again inside publish, even after claiming.
  await checkJournal(store,bytes);
  await checkCurrent(store,before);
  const claim=next.parts[0]!.replace(/part-000\.enc$/,"publishing.json");
  const owner=randomUUID();
  await put(store,claim,owner);
  if(!(await readManifest(store,claim))?.equals(Buffer.from(owner))) throw new BackupError("Backup publication claim not confirmed");
  await publish(store,bytes,claim);
  return result;
}

export async function downloadBackup(store:BackupStore,expected?:Run):Promise<Buffer> {
  const bytes=await readManifest(store,LATEST);
  if(!bytes) throw new BackupError("Backup manifest download failed");
  const manifest=parseManifest(bytes.toString("utf8"));
  if(expected) matchRun(manifest,expected);
  return readPayload(store,manifest);
}

// A local drill can only read from storage. Writers must be idle throughout.
// Observing the pointer twice detects changes, but is not a storage lock.
async function requireIdle(store:BackupReader) {
  if(await readManifest(store,PENDING,true)) throw new BackupError("Unresolved backup rotation. Inspect before retrying.");
}
async function currentManifest(store:BackupReader) {
  await requireIdle(store);
  const bytes=await readManifest(store,LATEST);
  if(!bytes) throw new BackupError("Backup manifest download failed");
  const text=bytes.toString("utf8");
  if(!Buffer.from(text).equals(bytes)) throw new BackupError("Invalid backup manifest");
  return {text,manifest:parseManifest(text),fingerprint:hash(bytes)};
}
async function unchanged(store:BackupReader,text:string) {
  await checkCurrent(store,text);
  await requireIdle(store);
}

// The raw manifest identifies the selection, not the validity of the dump.
// Only emit bounded metadata. Do not forward arbitrary fields from storage.
function describe({manifest:m,fingerprint}:Awaited<ReturnType<typeof currentManifest>>) {
  if(typeof m.at!=="string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(m.at)
      || !Number.isFinite(Date.parse(m.at)) || new Date(m.at).toISOString()!==m.at) {
    throw new BackupError("Invalid backup timestamp");
  }
  return {fingerprint,createdAt:m.at,encryptedBytes:m.bytes,partCount:m.parts.length};
}

export async function describeCurrentBackup(store:BackupReader) {
  const selection=await currentManifest(store);
  const metadata=describe(selection);
  await unchanged(store,selection.text);
  return metadata;
}

async function verifySelection<T>(store:BackupReader,selection:Awaited<ReturnType<typeof currentManifest>>,
    restore:(payload:Buffer)=>Promise<T>):Promise<T> {
  await unchanged(store,selection.text);
  const payload=await readPayload(store,selection.manifest);
  await unchanged(store,selection.text);
  const result=await restore(payload);
  await unchanged(store,selection.text);
  return result;
}
export async function verifyPinnedBackup<T>(store:BackupReader,expected:string,restore:(payload:Buffer)=>Promise<T>) {
  if(!validFingerprint(expected)) throw new BackupError("Invalid backup fingerprint");
  const selection=await currentManifest(store);
  if(selection.fingerprint!==expected) throw new BackupError("Selected backup manifest changed");
  const metadata=describe(selection);
  const result=await verifySelection(store,selection,restore);
  return {selection:metadata,result};
}
export async function verifyCurrentBackup<T>(store:BackupReader,restore:(payload:Buffer)=>Promise<T>):Promise<T> {
  return verifySelection(store,await currentManifest(store),restore);
}

// A stopped manual rotation may have no usable previous generation. Inspect
// the staged archive without acquiring a claim, publishing or retiring anything.
// Writers must be paused: the repeated reads detect changes but are not a lock.
export async function inspectPendingBackup(
  store:BackupReader,expected:Run,restore:(payload:Buffer)=>Promise<unknown>,
) {
  const run=requireRun(expected.runId,expected.attempt);
  const bytes=await readManifest(store,PENDING);
  if(!bytes) throw new BackupError("Missing pending backup");
  const {before,after}=unpack(bytes);
  const next=parseManifest(after);
  matchRun(next,run);
  const current=await readManifest(store,LATEST,before===null);
  const published=current?.equals(Buffer.from(after))===true;
  if(!published && !(before===null ? current===null : current?.equals(Buffer.from(before)))) {
    throw new BackupError("Unexpected backup pointer during inspection");
  }
  const checkState=async()=>{
    await checkJournal(store,bytes);
    await checkCurrent(store,published ? after : before);
  };
  const payload=await readPayload(store,next);
  await checkState();
  await restore(payload);
  await checkState();
  return {interruptedBackupInspected:true,latestAtInspection:published ? "after" : before===null ? "absent" : "before"};
}

// Explicit recovery only. Never silently substitute an older restore point.
export async function downloadPreviousBackup(store:BackupStore):Promise<Buffer> {
  const bytes=await readManifest(store,PENDING);
  if(!bytes) throw new BackupError("Missing pending backup");
  const {before}=unpack(bytes);
  if(before===null) throw new BackupError("No previous backup in this rotation");
  return readPayload(store,parseManifest(before));
}
