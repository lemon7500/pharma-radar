import "./setup.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import {mkdir,mkdtemp,readFile,readdir,rmdir,writeFile} from "node:fs/promises";
import path from "node:path";
import {tmpdir} from "node:os";
import { createHash,randomBytes } from "node:crypto";
import { encryptBackup,decryptBackup,uploadBackup,downloadBackup,downloadPreviousBackup,describeCurrentBackup,verifyPinnedBackup,verifyCurrentBackup,restoreTarget,verifyPendingBackup,verificationMode,inspectPendingBackup,manualBackupRun,withTemporaryDump,type BackupStore } from "../deploy/backup-files.ts";
function memoryStore() {
  const files=new Map<string,Buffer>();
  let failPart=false;
  const store={
    async download(key:string) {return files.has(key) ? {data:new Blob([new Uint8Array(files.get(key)!)]),error:null} : {data:null,error:{statusCode:"404"}};},
    async upload(key:string,data:Buffer|string,options?:{upsert?:boolean}) {
      if(files.has(key) && !options?.upsert) return {error:new Error("duplicate")};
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
test("an interrupted part upload preserves the previous backup and tracks partial objects",async()=>{
  const memory=memoryStore();
  const old=encryptBackup(Buffer.from("usable previous copy"),randomBytes(32));
  await uploadBackup(memory.store,old);
  const before=new Set(memory.files.keys());
  memory.fail();
  await assert.rejects(uploadBackup(memory.store,Buffer.alloc(41*1024*1024)),/part upload/);
  const j=JSON.parse(memory.files.get(pending)!.toString());
  const parts=JSON.parse(j.after).parts;
  assert.equal(parts.length,2);
  assert.deepEqual(new Set(memory.files.keys()),new Set([...before,pending,parts[0]]));
  await assert.rejects(uploadBackup(memory.store,sample()),/Unresolved/);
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

const latest="daily/latest.json",pending="daily/pending.json";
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
    assert.equal(files.size,4);
    assert.deepEqual(await downloadPreviousBackup(store),old);
    assert.ok([...files.values()].some(v=>v.equals(next)));
    store.download=download;
    assert.deepEqual(await downloadBackup(store),fault==="ack-only" ? old : next);
  });
}

test("manual rotation reads the exact run into a restore before publication and retirement",async()=>{
  const {files,store}=memoryStore();
  const old=sample(),next=sample();
  await uploadBackup(store,old);
  const original=files.get(latest)!;
  const prior=JSON.parse(original.toString()).parts[0];
  await uploadBackup(store,next,manual);
  assert.deepEqual(files.get(latest),original);
  assert.deepEqual(await downloadBackup(store),old);
  const read=store.download.bind(store),remove=store.remove.bind(store),upload=store.upload.bind(store);
  const nonces=new Set<string>();
  const trace:string[]=[];
  store.upload=(async(...args:Parameters<BackupStore["upload"]>)=>{
    assert.equal(args[2]?.cacheControl,"0");
    if(args[0].endsWith("/publishing.json")) {
      assert.equal(args[2]?.upsert,false);
      return upload(...args);
    }
    assert.equal(args[0],latest);
    trace.push("switch");
    return upload(...args);
  }) as BackupStore["upload"];
  store.download=(async(...args:Parameters<BackupStore["download"]>)=>{
    const n=args[1]?.cacheNonce;
    assert(n && !nonces.has(n));
    nonces.add(n);
    if(args[0].endsWith(".enc")) trace.push(args[0]===prior?"confirm-retired":"read");
    return read(...args);
  }) as BackupStore["download"];
  store.remove=(async(keys:string[])=>{
    if(keys.length===1 && keys[0]!.endsWith("/publishing.json")) return remove(keys);
    assert.deepEqual(keys,[trace.includes("retire") ? pending : prior]);
    trace.push(keys[0]===pending?"done":"retire");
    return remove(keys);
  }) as BackupStore["remove"];
  for(const other of [{...manual,attempt:"7"},{...manual,runId:"1"}]) {
    await assert.rejects(verifyPendingBackup(store,other,async()=>assert.fail()),/not from this run/);
  }
  assert.equal(trace.length,0);
  const result=await verifyPendingBackup(store,manual,async bytes=>{
    assert.deepEqual(bytes,next);
    assert.deepEqual(files.get(latest),original);
    trace.push("restore");
    return 5;
  });
  assert.equal(result,5);
  assert.deepEqual(trace,["read","restore","switch","read","retire","confirm-retired","done"]);
  assert.deepEqual(await downloadBackup(store,manual),next);
  assert.equal(files.size,2);
  await assert.rejects(verifyPendingBackup(store,manual,async()=>assert.fail()),/Cannot read/);
});

test("first rotation with failed pointer readback keeps every uploaded object",async()=>{
  const {files,store}=memoryStore(),payload=sample();
  const read=store.download.bind(store);
  store.download=((...args:Parameters<BackupStore["download"]>)=>{
    if(args[0]===latest && files.has(latest)) return read("missing.json");
    return read(...args);
  }) as BackupStore["download"];
  await assert.rejects(uploadBackup(store,payload),/Cannot read backup manifest/);
  assert.equal(files.size,3);
  store.download=read;
  assert.deepEqual(await downloadBackup(store),payload);
  await assert.rejects(downloadPreviousBackup(store),/No previous/);
});

for(const issue of ["missing","timeout","truncated","same-size","short-body","changed-pointer","changed-journal"]) {
  test("verified retirement refuses "+issue+" after a matching pointer",async()=>{
    const {files,store}=memoryStore(),old=sample(),next=sample();
    await uploadBackup(store,old);
    const previous=files.get(latest)!;
    const prior=JSON.parse(previous.toString()).parts[0];
    const read=store.download.bind(store);
    let affected=false;
    store.download=(async(...args:Parameters<BackupStore["download"]>)=>{
      const name=args[0];
      if(name.endsWith(".enc") && name!==prior) {
        affected=true;
        assert.notDeepEqual(files.get(latest),previous);
        if(issue==="missing") files.delete(name);
        if(issue==="timeout") throw new Error("private-detail");
        if(issue==="truncated") files.set(name,Buffer.from(next.subarray(1)));
        if(issue==="same-size") files.get(name)![0]^=1;
        if(issue==="short-body") return {data:{size:next.length,arrayBuffer:async()=>new ArrayBuffer(next.length-1)},error:null};
        if(issue==="changed-pointer") files.set(latest,previous);
        if(issue==="changed-journal") files.set(pending,Buffer.from("{}"));
      }
      return read(...args);
    }) as BackupStore["download"];
    await assert.rejects(uploadBackup(store,next),/^(Error: )?Backup (part download failed|integrity check failed|rotation changed|manifest readback mismatch)$/);
    store.download=read;
    assert(affected);
    assert.deepEqual(files.get(prior),old);
    if(issue!=="changed-journal") assert.deepEqual(await downloadPreviousBackup(store),old);
    const count=files.size;
    await assert.rejects(uploadBackup(store,sample()),/Unresolved/);
    assert.equal(files.size,count);
  });
}

test("failed manual restore and a competing writer cannot advance the pointer",async()=>{
  const {files,store}=memoryStore(),old=sample(),next=sample();
  await uploadBackup(store,old);
  await uploadBackup(store,next,manual);
  await assert.rejects(verifyPendingBackup(store,manual,async()=>{
    await assert.rejects(uploadBackup(store,sample()),/Unresolved/);
    throw new Error("isolated restore failure");
  }),/isolated restore failure/);
  assert.deepEqual(await downloadBackup(store),old);
  assert.deepEqual(await downloadPreviousBackup(store),old);
  const valid=files.get(latest)!;
  const other=Buffer.from(valid.toString()+" ");
  await assert.rejects(verifyPendingBackup(store,manual,async()=>{
    files.set(latest,other);
  }),/readback mismatch/);
  assert.deepEqual(files.get(latest),other);
  assert.deepEqual(await downloadBackup(store),old);
  assert.equal(files.size,4);
});

test("two competing writers do not upsert the pending record or remove one another's parts",async()=>{
  const {files,store}=memoryStore(),old=sample(),a=sample(),b=sample();
  await uploadBackup(store,old);
  const outcomes=await Promise.allSettled([uploadBackup(store,a,manual),uploadBackup(store,b,{...manual,attempt:"3"})]);
  assert.equal(outcomes.filter(x=>x.status==="fulfilled").length,1);
  assert.deepEqual(await downloadBackup(store),old);
  const first=outcomes[0].status==="fulfilled";
  await verifyPendingBackup(store,first ? manual : {...manual,attempt:"3"},async bytes=>assert.deepEqual(bytes,first?a:b));
  assert.deepEqual(await downloadBackup(store),first?a:b);
  assert.equal(files.size,2);
  await uploadBackup(store,sample());
  assert.equal(files.size,2);
});

test("a lost journal acknowledgement reserves the rotation without orphan parts",async()=>{
  const {files,store}=memoryStore(),old=sample();
  await uploadBackup(store,old);
  const upload=store.upload.bind(store);
  store.upload=(async(...args:Parameters<BackupStore["upload"]>)=>{
    const result=await upload(...args);
    if(args[0]===pending) throw new Error("private-detail");
    return result;
  }) as BackupStore["upload"];
  await assert.rejects(uploadBackup(store,sample()),/Backup rotation not confirmed/);
  assert.deepEqual(await downloadBackup(store),old);
  assert.deepEqual(await downloadPreviousBackup(store),old);
  assert.equal(files.size,3);
  await assert.rejects(uploadBackup(store,sample()),/Unresolved/);
});

test("failed upload does not delete anything if ownership may have changed",async()=>{
  for(const change of [latest,pending]) {
    const {files,store}=memoryStore(),old=sample();
    await uploadBackup(store,old);
    const upload=store.upload.bind(store);
    store.upload=(async(...args:Parameters<BackupStore["upload"]>)=>{
      const result=await upload(...args);
      if(args[0].endsWith(".enc")) {
        files.set(change,Buffer.concat([files.get(change)!,Buffer.from(" ")]));
        throw new Error("lost response");
      }
      return result;
    }) as BackupStore["upload"];
    await assert.rejects(uploadBackup(store,sample()),/Backup part upload failed/);
    assert.deepEqual(await downloadBackup(store),old);
    assert.equal(files.size,4);
  }
});

test("an upload that commits after failure stays accounted for and cannot trigger a new run",async()=>{
  const {files,store}=memoryStore(),old=sample(),next=sample();
  await uploadBackup(store,old);
  const upload=store.upload.bind(store);
  let delayed:Parameters<BackupStore["upload"]>|undefined;
  store.upload=(async(...args:Parameters<BackupStore["upload"]>)=>{
    if(!args[0].endsWith(".enc")) return upload(...args);
    delayed=args;
    throw Error("timeout");
  }) as BackupStore["upload"];
  await assert.rejects(uploadBackup(store,next),/Backup part upload failed/);
  assert(delayed);
  assert.equal(files.has(delayed[0]),false);
  await upload(...delayed);
  assert.deepEqual(JSON.parse(JSON.parse(files.get(pending)!.toString()).after).parts,[delayed[0]]);
  await assert.rejects(uploadBackup(store,sample()),/Unresolved/);
  assert.deepEqual(await downloadBackup(store),old);
});

test("a second verifier cannot republish after the first verifier reserves publication",async()=>{
  const {files,store}=memoryStore(),old=sample(),next=sample();
  await uploadBackup(store,old);
  await uploadBackup(store,next,manual);
  const upload=store.upload.bind(store);
  let switches=0;
  store.upload=(async(...args:Parameters<BackupStore["upload"]>)=>{
    if(args[0]===latest) {
      switches++;
      if(switches===1) await assert.rejects(verifyPendingBackup(store,manual,async()=>true),/rotation not confirmed/);
    }
    return upload(...args);
  }) as BackupStore["upload"];
  await verifyPendingBackup(store,manual,async()=>true);
  assert.equal(switches,1);
  assert.equal(files.size,2);
  assert.deepEqual(await downloadBackup(store),next);
  const after=sample();
  await uploadBackup(store,after);
  assert.deepEqual(await downloadBackup(store),after);
});

test("cleanup failure after checksum verification preserves the journal and stops rotation",async()=>{
  const {files,store}=memoryStore(),old=sample(),next=sample();
  await uploadBackup(store,old);
  store.remove=(async()=>{throw Error("private-detail")}) as BackupStore["remove"];
  await assert.rejects(uploadBackup(store,next),/^(Error: )?Backup cleanup failed\. Check private storage before retrying\.$/);
  assert.deepEqual(await downloadBackup(store),next);
  assert.deepEqual(await downloadPreviousBackup(store),old);
  assert.equal(files.size,4);
});

for(const fault of ["no-op","partial","400","timeout","ambiguous","403","503"]) {
  test("unconfirmed retirement keeps a recovery record: "+fault,async()=>{
    const {files,store}=memoryStore(),next=sample();
    await uploadBackup(store,fault==="partial" ? Buffer.alloc(41*1024*1024) : sample());
    const prior=JSON.parse(files.get(latest)!.toString()).parts as string[];
    const remove=store.remove.bind(store),download=store.download.bind(store);
    store.remove=(async(names:string[])=>{
      assert.deepEqual(names,prior);
      if(fault==="no-op") return {data:[],error:null};
      return remove(fault==="partial"?names.slice(0,1):names);
    }) as BackupStore["remove"];
    store.download=(async(...args:Parameters<BackupStore["download"]>)=>{
      if(prior.includes(args[0])) {
        if(fault==="403" || fault==="503") return {data:null,error:{status:Number(fault),statusCode:"404"}};
        if(fault==="400") return {data:null,error:{statusCode:"400"}};
        if(fault==="timeout") throw Error("private detail");
        if(fault==="ambiguous") return {data:null,error:null};
      }
      return download(...args);
    }) as BackupStore["download"];
    await assert.rejects(uploadBackup(store,next),/Backup retirement not confirmed/);
    assert.equal(prior.filter(k=>files.has(k)).length,["no-op","partial"].includes(fault)?1:0);
    assert.ok(files.has(pending));
    assert.deepEqual(await downloadBackup(store),next);
    await assert.rejects(uploadBackup(store,sample()),/Unresolved/);
  });
}

test("a missing-object code on a failed request never authorizes a new rotation",async()=>{
  for(const name of [pending,latest]) {
    const {files,store}=memoryStore();
    const read=store.download.bind(store);
    store.download=(async(...args:Parameters<BackupStore["download"]>)=>{
      if(args[0]===name) return {data:null,error:{status:503,statusCode:"404"}};
      return read(...args);
    }) as BackupStore["download"];
    await assert.rejects(uploadBackup(store,sample()),/Cannot read backup manifest/);
    assert.equal(files.size,0);
  }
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
  await verifyPendingBackup(store,manual,async bytes=>assert.deepEqual(bytes,payload));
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

test("standalone verification reads the current encrypted generation without writes",async()=>{
  const {files,store}=memoryStore();
  const payload=encryptBackup(Buffer.from("fixture"),randomBytes(32));
  await uploadBackup(store,payload);
  const before=new Map([...files].map(([k,v])=>[k,Buffer.from(v)] as const));
  const reader={download:store.download};
  const result=await verifyCurrentBackup(reader,async value=>{assert.deepEqual(value,payload);return "verified";});
  assert.equal(result,"verified");
  assert.deepEqual(files,before);
});

test("standalone verification rejects active or changed rotations and ambiguous storage failures",async()=>{
  const {files,store}=memoryStore();
  await uploadBackup(store,encryptBackup(Buffer.from("fixture"),randomBytes(32)));
  const reader={download:store.download};
  const pending="daily/pending.json", latest="daily/latest.json";
  let restores=0;
  files.set(pending,Buffer.from("busy"));
  await assert.rejects(verifyCurrentBackup(reader,async()=>{restores++;}),/Unresolved backup rotation/);
  assert.equal(restores,0);
  files.delete(pending);
  await assert.rejects(verifyCurrentBackup(reader,async()=>{files.set(pending,Buffer.from("busy"));}),/Unresolved backup rotation/);
  files.delete(pending);
  await assert.rejects(verifyCurrentBackup(reader,async()=>{files.set(latest,Buffer.from("replaced"));}),/manifest readback mismatch/);
  const unavailable={download:async()=>({data:null,error:{statusCode:"404",status:503}})} as unknown as Pick<BackupStore,"download">;
  await assert.rejects(verifyCurrentBackup(unavailable,async()=>{restores++;}),/Cannot read backup manifest/);
  assert.equal(restores,0);
});

test("restore preflight and pg_restore share a single explicit target",()=>{
  const local="postgres://"+"runner@";
  const db=restoreTarget(local+"127.0.0.1/pharma_restore");
  assert.equal(db.port,"5432");
  assert.equal(db.search,"?sslmode=require");
  const explicit="postgresql://"+"runner@localhost:55432/pharma_restore?sslmode=disable";
  assert.equal(restoreTarget(explicit).toString(),explicit);
  for(const suffix of ["?database=other","?user=other","?host=other","?sslmode=disable&sslmode=require","#other"]) {
    assert.throws(()=>restoreTarget(local+"localhost/pharma_restore"+suffix),/Invalid restore target/);
  }
  for(const input of ["postgres://localhost/pharma_restore",local+"host,other/db",local+"localhost:0/db",local+"localhost/db%3Dother","postgres://"+"runner%00@localhost/db"]) {
    assert.throws(()=>restoreTarget(input),/Invalid restore target/);
  }
});

test("incident inspection is explicit, local only and cannot fall through to manual publication",()=>{
  const args=["--inspect-pending",manual.runId,manual.attempt];
  const gh={GITHUB_ACTIONS:"true",GITHUB_EVENT_NAME:"workflow_dispatch",GITHUB_RUN_ID:manual.runId,GITHUB_RUN_ATTEMPT:manual.attempt};
  assert.deepEqual(verificationMode(args,{}),{kind:"inspect",run:manual});
  assert.deepEqual(verificationMode([],{}),{kind:"current"});
  assert.deepEqual(verificationMode([],gh),{kind:"publish",run:manual});
  assert.throws(()=>verificationMode([],{...gh,GITHUB_EVENT_NAME:"schedule"}),/identity/);
  for(const env of [gh,{CI:"true"}]) assert.throws(()=>verificationMode(args,env),/options/);
  for(const bad of [["--other","1","2"],args.slice(0,2),[...args,"extra"],[args[0],"01","2"],[args[0],"1","0"]]) {
    assert.throws(()=>verificationMode(bad,{}),/options|identity/);
  }
});

for(const [state,first] of [["absent",true],["before",false],["after",false],["after",true]] as const) {
  test("interrupted manual archive restores with download alone, pointer "+state+", first "+first,async()=>{
    const {files,store}=memoryStore();
    if(!first) await uploadBackup(store,sample());
    const key=randomBytes(32);
    await uploadBackup(store,encryptBackup(Buffer.from("staged"),key),manual);
    const journal=JSON.parse(files.get(pending)!.toString());
    if(journal.before) files.delete(JSON.parse(journal.before).parts[0]); // previous copy unusable
    if(state==="after") {
      files.set(latest,Buffer.from(journal.after));
      files.set(JSON.parse(journal.after).parts[0].replace("part-000.enc","publishing.json"),Buffer.from("owner"));
    }
    const before=new Map([...files].map(([k,v])=>[k,Buffer.from(v)] as const));
    let restores=0;
    const result=await inspectPendingBackup({download:store.download},manual,async data=>{
      restores++;
      assert.equal(decryptBackup(data,key).toString(),"staged");
      return {cloudBackupRestored:true};
    });
    assert.deepEqual(result,{interruptedBackupInspected:true,latestAtInspection:state});
    assert.equal(restores,1);
    await assert.rejects(uploadBackup(store,sample()),/Unresolved/);
    assert.deepEqual(files,before);
  });
}

test("incident inspection refuses mismatches, scheduled archives, partial uploads and failed restores",async()=>{
  const {files,store}=memoryStore();
  const reader={download:store.download};
  const never=async()=>assert.fail("must not restore");
  await assert.rejects(inspectPendingBackup(reader,manual,never),/manifest/);
  await uploadBackup(store,sample());
  await uploadBackup(store,sample(),manual);
  const journal=JSON.parse(files.get(pending)!.toString());
  const manifest=JSON.parse(journal.after);
  for(const expected of [{...manual,runId:"1"},{...manual,attempt:"3"}]) {
    await assert.rejects(inspectPendingBackup(reader,expected,never),/run and attempt/);
  }
  await assert.rejects(inspectPendingBackup(reader,manual,async data=>decryptBackup(data,randomBytes(32))),/authentication/);
  await assert.rejects(inspectPendingBackup(reader,manual,async()=>{throw new Error("restore failed");}),/restore failed/);
  assert.equal(files.get(latest)!.toString(),journal.before);
  const key=manifest.parts[0];
  files.get(key)![33]^=1;
  await assert.rejects(inspectPendingBackup(reader,manual,never),/integrity/);
  files.delete(key);
  await assert.rejects(inspectPendingBackup(reader,manual,never),/part download/);
  files.delete(latest);
  await assert.rejects(inspectPendingBackup(reader,manual,never),/manifest/);
  files.set(latest,Buffer.from("other"));
  await assert.rejects(inspectPendingBackup(reader,manual,never),/Unexpected backup pointer/);
  delete manifest.run;
  files.set(pending,Buffer.from(JSON.stringify({...journal,after:JSON.stringify(manifest)})));
  await assert.rejects(inspectPendingBackup(reader,manual,never),/run and attempt/);
});

for(const name of [pending,latest]) {
  test("incident inspection rejects changes during download and restore of "+name,async()=>{
    for(const duringDownload of [true,false]) {
      const {files,store}=memoryStore();
      await uploadBackup(store,sample(),manual);
      const change=()=>files.set(name,Buffer.from("changed"));
      const reader={download:async(key:string)=>{
        const response=await store.download(key);
        if(duringDownload && key.endsWith(".enc")) change();
        return response;
      }} as unknown as Pick<BackupStore,"download">;
      let restores=0;
      await assert.rejects(inspectPendingBackup(reader,manual,async()=>{
        restores++;
        change();
      }),/rotation changed|manifest readback/);
      assert.equal(restores,duringDownload ? 0 : 1);
    }
  });
}

test("incident inspection stops on ambiguous missing pointer even for a first generation",async()=>{
  const {store}=memoryStore();
  await uploadBackup(store,sample(),manual);
  const reader={download:async(key:string)=>key===latest
    ? {data:null,error:{statusCode:"404",status:503}} : store.download(key)} as unknown as Pick<BackupStore,"download">;
  await assert.rejects(inspectPendingBackup(reader,manual,async()=>assert.fail()),/Cannot read/);
});

test("selecting a current generation is explicit, local only and never a publish fallback",()=>{
  const fingerprint="a".repeat(64);
  const read=["--describe-current"],verify=["--verify-current",fingerprint];
  assert.deepEqual(verificationMode(read,{}),{kind:"describe"});
  assert.deepEqual(verificationMode(verify,{}),{kind:"pinned",fingerprint});
  for(const args of [read,verify]) {
    for(const env of [{CI:"true"},{CI:""},{GITHUB_ACTIONS:"true",GITHUB_EVENT_NAME:"workflow_dispatch",
      GITHUB_RUN_ID:"71",GITHUB_RUN_ATTEMPT:"2"}]) assert.throws(()=>verificationMode(args,env),/options/);
    assert.throws(()=>verificationMode([...args,"extra"],{}),/options/);
  }
  for(const value of ["",fingerprint.slice(1),fingerprint+"0",fingerprint.toUpperCase(),fingerprint+"\n","x".repeat(64)]) {
    assert.throws(()=>verificationMode(["--verify-current",value],{}),/options/);
  }
  assert.throws(()=>verificationMode(["--verify-current"],{}),/options/);
});

async function currentFixture() {
  const {files,store}=memoryStore();
  const key=randomBytes(32);
  await uploadBackup(store,encryptBackup(Buffer.from("synthetic data"),key));
  const latest="daily/latest.json",pending="daily/pending.json";
  const bytes=files.get(latest)!;
  const manifest=JSON.parse(bytes.toString());
  const part=manifest.parts[0] as string;
  const reader={download:store.download};
  const fingerprint=createHash("sha256").update(bytes).digest("hex");
  return {files,reader,latest,pending,part,key,manifest,bytes,fingerprint};
}

test("metadata only reads pointers and emits a stable minimal selection without inspecting ciphertext",async()=>{
  const {reader,files,latest,part,manifest,fingerprint,key}=await currentFixture();
  const before=new Map([...files].map(([k,v])=>[k,Buffer.from(v)] as const));
  const calls:string[]=[];
  const read={download:async(name:string)=>{calls.push(name);return reader.download(name);}} as typeof reader;
  const summary=await describeCurrentBackup(read);
  assert.deepEqual(summary,{fingerprint,createdAt:manifest.at,encryptedBytes:manifest.bytes,partCount:1});
  assert.equal(calls.filter(k=>k===latest).length,2);
  assert.ok(calls.every(k=>k===latest || k==="daily/pending.json"));
  const checked=await verifyPinnedBackup(read,fingerprint,async payload=>{
    assert.equal(decryptBackup(payload,key).toString(),"synthetic data");
    return true;
  });
  assert.deepEqual(checked,{selection:summary,result:true});
  assert.equal(calls.filter(k=>k===part).length,1);
  assert.deepEqual(files,before);
});

test("a changed selection blocks part downloads even with the same encrypted data",async()=>{
  const {reader,files,latest,bytes,manifest,fingerprint}=await currentFixture();
  let downloads=0,restores=0;
  const read={download:async(name:string)=>{
    if(name.endsWith(".enc")) downloads++;
    return reader.download(name);
  }} as typeof reader;
  for(const text of [bytes.toString()+" ",JSON.stringify({...manifest,at:"2000-01-01T00:00:00.000Z"}),
      JSON.stringify({...manifest,parts:["daily/"+"0".repeat(36)+"/part-000.enc"]})]) {
    files.set(latest,Buffer.from(text));
    await assert.rejects(verifyPinnedBackup(read,fingerprint,async()=>restores++),/Selected backup manifest changed/);
  }
  await assert.rejects(verifyPinnedBackup(read,"",async()=>restores++),/Invalid backup fingerprint/);
  assert.deepEqual([downloads,restores],[0,0]);
});

test("malformed or noncanonical timestamps and invalid UTF-8 cannot supply a selection",async()=>{
  const {files,reader,latest,manifest,bytes}=await currentFixture();
  let restored=0;
  const invalid=[null,123,"private-field","2026-02-29T03:00:00.000Z","2026-02-01T03:00:00+08:00"]
    .map(at=>Buffer.from(JSON.stringify({...manifest,at})));
  invalid.push(Buffer.concat([bytes.subarray(0,-1),Buffer.from(',"value":"'),Buffer.from([255]),Buffer.from('"}')]));
  for(const value of invalid) {
    files.set(latest,value);
    await assert.rejects(describeCurrentBackup(reader),/^Error: Invalid backup (manifest|timestamp)$/);
    const pin=createHash("sha256").update(value).digest("hex");
    await assert.rejects(verifyPinnedBackup(reader,pin,async()=>restored++),/Invalid backup/);
  }
  assert.equal(restored,0);
});

for(const change of ["journal","replacement","ambiguous"] as const) {
  for(const when of ["selection","download","restore"] as const) {
    test("pinned verification refuses "+change+" during "+when,async()=>{
      const {files,reader,latest,part,pending,bytes,fingerprint}=await currentFixture();
      let downloads=0,restores=0,changed=false;
      function rotate() {
        changed=true;
        if(change==="journal") files.set(pending,Buffer.from("busy"));
        if(change==="replacement") files.set(latest,Buffer.from(bytes.toString()+" "));
      }
      const read={download:async(name:string)=>{
        if(name===pending && changed && change==="ambiguous") return {data:null,error:{status:503,statusCode:"404"}};
        if(name===part) downloads++;
        const res=await reader.download(name);
        if(!changed && ((when==="selection" && name===latest) || (when==="download" && name===part))) rotate();
        return res;
      }} as typeof reader;
      const reason=change==="journal"?/Unresolved backup rotation/:change==="replacement"?/readback mismatch/:/Cannot read backup manifest/;
      await assert.rejects(verifyPinnedBackup(read,fingerprint,async()=>{
        restores++;
        if(when==="restore") rotate();
        return true;
      }),reason);
      assert.equal(downloads,when==="selection"?0:1);
      assert.equal(restores,when==="restore"?1:0);
    });
  }
}

test("a matching selection never bypasses decryption or the payload checksum",async()=>{
  const {files,reader,part,fingerprint}=await currentFixture();
  let restores=0;
  const restore=async(payload:Buffer)=>{restores++;decryptBackup(payload,randomBytes(32));};
  await assert.rejects(verifyPinnedBackup(reader,fingerprint,restore),/authentication failed/);
  files.get(part)![13]^=1;
  await assert.rejects(verifyPinnedBackup(reader,fingerprint,restore),/integrity check failed/);
  assert.equal(restores,1);
});
