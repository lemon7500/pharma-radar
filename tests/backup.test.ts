import "./setup.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import {mkdir,mkdtemp,readFile,readdir,rmdir,writeFile} from "node:fs/promises";
import path from "node:path";
import {tmpdir} from "node:os";
import { randomBytes } from "node:crypto";
import { encryptBackup,decryptBackup,uploadBackup,downloadBackup,manualBackupRun,withTemporaryDump,type BackupStore } from "../deploy/backup-files.ts";
function memoryStore() {
  const files=new Map<string,Buffer>();
  let failPart=false;
  const store={
    async download(key:string) {return files.has(key) ? {data:new Blob([new Uint8Array(files.get(key)!)]),error:null} : {data:null,error:{statusCode:"404"}};},
    async upload(key:string,data:Buffer|string) {
      if(failPart && key.endsWith("part-001.enc")) return {error:new Error("network interruption")};
      const body=Buffer.from(data);
      assert.ok(body.length<50_000_000,"each object fits the free 50 MB file limit");
      files.set(key,body);
      return {error:null};
    },
    async remove(keys:string[]) {for(const key of keys) files.delete(key);return {error:null};},
  } as unknown as BackupStore;
  return {files,store,fail:()=>{failPart=true;}};
}
test("encrypted multipart backup survives cache loss and replaces only a complete previous copy",async()=>{
  const {files,store}=memoryStore();
  const key=randomBytes(32);
  const old=encryptBackup(Buffer.from("previous database"),key);
  await uploadBackup(store,old);
  const oldParts=JSON.parse(files.get("daily/latest.json")!.toString()).parts as string[];
  const dump=Buffer.alloc(41*1024*1024,0x61);
  const payload=encryptBackup(dump,key);
  await uploadBackup(store,payload);
  const restored=await downloadBackup(store);
  assert.deepEqual(decryptBackup(restored,key),dump);
  assert.ok(oldParts.every(part=>!files.has(part)));
  assert.equal(files.size,3,"two encrypted parts and the manifest");
  const part=JSON.parse(files.get("daily/latest.json")!.toString()).parts[0];
  files.get(part)![40]^=1;
  await assert.rejects(downloadBackup(store),/integrity/);
});
test("an interrupted part upload preserves the previous daily backup and removes partial objects",async()=>{
  const memory=memoryStore();
  const old=encryptBackup(Buffer.from("usable previous copy"),randomBytes(32));
  await uploadBackup(memory.store,old);
  const before=new Set(memory.files.keys());
  memory.fail();
  await assert.rejects(uploadBackup(memory.store,Buffer.alloc(41*1024*1024)),/part upload/);
  assert.deepEqual(new Set(memory.files.keys()),before);
  assert.deepEqual(await downloadBackup(memory.store),old);
});
test("backup authentication rejects a wrong key and tampered encrypted content",()=>{
  const key=randomBytes(32),data=encryptBackup(Buffer.from("private database"),key);
  assert.throws(()=>decryptBackup(data,randomBytes(32)));
  data[data.length-1]!^=1;
  assert.throws(()=>decryptBackup(data,key));
});
test("a lost manifest response cannot delete the newly published encrypted parts",async()=>{
  const memory=memoryStore();
  await uploadBackup(memory.store,encryptBackup(Buffer.from("previous"),randomBytes(32)));
  const upload=memory.store.upload.bind(memory.store);
  memory.store.upload=(async (...args:Parameters<BackupStore["upload"]>)=>{
    const result=await upload(...args);
    return args[0]==="daily/latest.json" ? {data:null,error:new Error("response lost")} : result;
  }) as BackupStore["upload"];
  const payload=encryptBackup(Buffer.from("complete current"),randomBytes(32));
  await assert.rejects(uploadBackup(memory.store,payload),/manifest upload/);
  assert.deepEqual(await downloadBackup(memory.store),payload);
});

const latest="daily/latest.json";
const sample=()=>encryptBackup(Buffer.from("synthetic"),randomBytes(32));
const manual={runId:"49123456789012345",attempt:"2"};

for(const fault of ["ack-only","stale","missing","timeout","wrong-bytes","oversized"]) {
  test("uncertain manifest keeps both generations: "+fault,async()=>{
    const {files,store}=memoryStore();
    const old=sample(),next=sample();
    await uploadBackup(store,old);
    const pointer=files.get(latest)!;
    const prior=JSON.parse(pointer.toString()).parts[0];
    const download=store.download.bind(store);
    const upload=store.upload.bind(store);
    let attempted=false;
    store.remove=(async()=>assert.fail("must not remove either generation")) as BackupStore["remove"];
    store.upload=(async(...args:Parameters<BackupStore["upload"]>)=>{
      if(args[0]===latest){
        attempted=true;
        if(fault==="ack-only") return {data:{},error:null};
      }
      return upload(...args);
    }) as BackupStore["upload"];
    store.download=(async(...args:Parameters<BackupStore["download"]>)=>{
      if(attempted && args[0]===latest){
        if(fault==="stale")return {data:new Blob([new Uint8Array(pointer)]),error:null};
        if(fault==="missing")return {data:null,error:{statusCode:"404"}};
        if(fault==="timeout")throw new Error("untrusted storage detail");
        if(fault==="wrong-bytes")return {data:new Blob([files.get(latest)!.toString()+" "]),error:null};
        if(fault==="oversized")return {data:new Blob([" ".repeat(4097)]),error:null};
      }
      return download(...args);
    }) as BackupStore["download"];
    await assert.rejects(uploadBackup(store,next),/^(Error: )?(Backup manifest readback mismatch|Cannot read backup manifest)$/);
    assert.ok(attempted);
    assert.deepEqual(files.get(prior),old);
    assert.equal(files.size,3);
    assert.ok([...files.values()].some(v=>v.equals(next)));
    store.download=download;
    assert.deepEqual(await downloadBackup(store),fault==="ack-only" ? old : next);
  });
}

test("a fresh matching pointer must be read before retirement without fetching ciphertext",async()=>{
  const {store,files}=memoryStore();
  await uploadBackup(store,sample());
  const previous=JSON.parse(files.get(latest)!.toString()).parts;
  const trace:string[]=[],nonces=new Set<string>();
  const download=store.download.bind(store),upload=store.upload.bind(store),remove=store.remove.bind(store);
  store.download=(async(...args:Parameters<BackupStore["download"]>)=>{
    assert.equal(args[0],latest);
    const nonce=args[1]?.cacheNonce;
    assert.ok(nonce);
    nonces.add(nonce);
    trace.push("read");
    return download(...args);
  }) as BackupStore["download"];
  store.upload=(async(...args:Parameters<BackupStore["upload"]>)=>{
    trace.push(args[0]===latest?"write":"part");
    if(args[0]===latest) assert.equal(args[2]?.cacheControl,"0");
    return upload(...args);
  }) as BackupStore["upload"];
  store.remove=(async(keys:string[])=>{
    trace.push("retire");
    assert.deepEqual(keys,previous);
    return remove(keys);
  }) as BackupStore["remove"];
  await uploadBackup(store,sample(),manual);
  assert.deepEqual(trace,["read","part","write","read","retire"]);
  assert.equal(nonces.size,2);
});

test("a failed initial readback also retains the newly referenced parts",async()=>{
  const {files,store}=memoryStore(),payload=sample();
  const read=store.download.bind(store);
  store.download=((..._args:Parameters<BackupStore["download"]>)=>read("missing.json")) as BackupStore["download"];
  await assert.rejects(uploadBackup(store,payload),/Cannot read backup manifest/);
  assert.equal(files.size,2);
  store.download=read;
  assert.deepEqual(await downloadBackup(store),payload);
});

test("invalid prior manifest aborts before writes without exposing the body",async()=>{
  const {files,store}=memoryStore();
  for(const invalid of ["{private-detail","null","{}", " ".repeat(4097)]) {
    files.set(latest,Buffer.from(invalid));
    await assert.rejects(uploadBackup(store,sample()),/^(Error: )?(Invalid backup manifest|Cannot read backup manifest)$/);
    assert.equal(files.size,1);
    assert.equal(files.get(latest)!.toString(),invalid);
  }
});

test("manual verification rejects stale, absent and mismatched run metadata before downloading any part",async()=>{
  const {files,store}=memoryStore(),payload=sample();
  await uploadBackup(store,payload);
  assert.deepEqual(await downloadBackup(store),payload);
  await assert.rejects(downloadBackup(store,manual),/not from this run/);
  await uploadBackup(store,payload,manual);
  assert.deepEqual(await downloadBackup(store,manual),payload);
  assert.deepEqual(await downloadBackup(store),payload);
  const original=JSON.parse(files.get(latest)!.toString());
  const read=store.download.bind(store);
  let parts=0;
  store.download=(async(...args:Parameters<BackupStore["download"]>)=>{
    if(args[0]!==latest)parts++;
    return read(...args);
  }) as BackupStore["download"];
  for(const run of [{...manual,attempt:"1"},{...manual,runId:"49123456789012344"},{runId:manual.runId},{attempt:manual.attempt},{},null,undefined]) {
    files.set(latest,Buffer.from(JSON.stringify({...original,run})));
    await assert.rejects(downloadBackup(store,manual),/not from this run/);
  }
  assert.equal(parts,0);
});

test("manual GitHub operations require exact string IDs, other entry points remain compatible",()=>{
  const gh={GITHUB_ACTIONS:"true",GITHUB_EVENT_NAME:"workflow_dispatch"};
  assert.deepEqual(manualBackupRun({...gh,GITHUB_RUN_ID:manual.runId,GITHUB_RUN_ATTEMPT:"2"}),manual);
  assert.equal(manualBackupRun({}),undefined);
  assert.equal(manualBackupRun({...gh,GITHUB_EVENT_NAME:"schedule"}),undefined);
  for(const [id,attempt] of [["",""],["1",""],["","1"],["3e2","1"],["1","0"],["1","01"],["1","1 "],["9".repeat(21),"2"]]) {
    assert.throws(()=>manualBackupRun({...gh,GITHUB_RUN_ID:id,GITHUB_RUN_ATTEMPT:attempt}),/identity/);
  }
});

test("overlapping dumps use independent private paths and errors clean partial files",async()=>{
  const root=await mkdtemp(path.join(tmpdir(),"backup-test-"));
  try {
    const out=await withTemporaryDump(root,async a=>{
      await writeFile(a,"one",{flag:"wx"});
      await assert.rejects(withTemporaryDump(root,async b=>{
        assert.notEqual(path.dirname(a),path.dirname(b));
        await writeFile(b,"two",{flag:"wx"});
        throw new Error("synthetic failure");
      }),/synthetic failure/);
      assert.deepEqual(await readdir(root),[path.basename(path.dirname(a))]);
      return readFile(a,"utf8");
    });
    assert.equal(out,"one");
    await assert.rejects(withTemporaryDump(root,async()=>{throw new Error("before write");}),/before write/);
    assert.deepEqual(await readdir(root),[]);
  } finally {await rmdir(root);}
});

test("cleanup errors fail closed and never erase an unexpected directory",async()=>{
  const root=await mkdtemp(path.join(tmpdir(),"backup-test-"));
  let unexpected="";
  try {
    await assert.rejects(withTemporaryDump(root,async file=>{
      unexpected=file;
      await mkdir(file);
      return true;
    }),/Temporary backup cleanup failed/);
    assert.deepEqual(await readdir(unexpected),[]);
  } finally {
    if(unexpected) {await rmdir(unexpected);await rmdir(path.dirname(unexpected));}
    await rmdir(root);
  }
});
