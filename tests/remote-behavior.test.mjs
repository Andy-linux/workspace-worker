
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { FileTextCache, makeFileSnapshot } from "../dist/core/file-text-cache.js";
import { Redactor } from "../dist/core/redactor.js";
import { sliceText, rawPageContent } from "../dist/core/text-slicer.js";
import { sha256Hex } from "../dist/shared/protocol.js";
test("source views preserve CRLF, BOM, ANSI and ordinary code; mask precise secrets without moving byte offsets",()=>{
  const r=new Redactor();
  const source=Buffer.from('\uFEFFauthorization = "Bearer test"\r\nsecret = value\r\napi_key = getKey()\r\n// \x1b[32mgreen\x1b[0m\r\n');
  const view=makeFileSnapshot(source,s=>r.redactSecretsLossless(s));
  assert.equal(view.kind,"text");
  assert.equal(view.redacted,false);
  assert.equal(view.source.decode(0,view.source.totalBytes),source.toString("utf8"));
  assert.equal(view.file_sha256,sha256Hex(source));assert.equal(view.view_sha256,view.file_sha256);
  const slack=["xox","b-","synthetic-","fixture-","1234567890"].join("");
  const dynamic=["fixture","秘密","token","2026"].join("-");
  r.registerSecret(dynamic);
  const raw=Buffer.from(source.toString()+"\r\n"+slack+"\r\n"+dynamic+"\r\n");
  const masked=makeFileSnapshot(raw,s=>r.redactSecretsLossless(s));
  assert.equal(masked.kind,"text");assert.equal(masked.redacted,true);
  const out=masked.source.decode(0,masked.source.totalBytes);
  assert.ok(!out.includes(slack)&&!out.includes(dynamic));
  assert.ok(out.startsWith(source.toString()));
  assert.equal(masked.source.totalBytes,raw.length);
  assert.equal(out.split("\r\n").length,raw.toString().split("\r\n").length);
  assert.notEqual(masked.file_sha256,masked.view_sha256);
  assert.equal(r.redactText('secret = value\r\n'),'secret = value\n');
});
test("UTF-16 BOM and binary file classification, invalid UTF-8 never silently replaced",()=>{
  const cases=[[Buffer.concat([Buffer.from([255,254]),Buffer.from("中文\r\n","utf16le")]),"utf-16le","unsupported_encoding"],[Buffer.from([254,255,0,65]),"utf-16be","unsupported_encoding"],[Buffer.from([65,0,66,0]),"binary","binary"],[Buffer.from([0xff,0x01]),"unknown","unsupported_encoding"]];
  for(const [b,encoding,kind] of cases){
    const v=makeFileSnapshot(b,s=>s);assert.equal(v.kind,kind);assert.equal(v.encoding,encoding);assert.equal(v.file_sha256,sha256Hex(b));assert.equal(v.size_bytes,b.length);
  }
});
test("5 MiB page reads reuse bounded snapshot and invalidate after external edits or secret registration",()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"gww-cache-"));
  try {
    const file=path.join(dir,"fixture.txt");
    const data=Buffer.alloc(5*1024*1024,65);
    for(let i=79;i<data.length;i+=80)data[i]=10;
    fs.writeFileSync(file,data);
    const cache=new FileTextCache(6),r=new Redactor();
    const pages=12, results=[];
    const run=warm=>{
      const t=performance.now();
      for(let i=0;i<pages;i++){
        if(!warm)cache.clear();
        const v=cache.read(file,r.sourceRevision,s=>r.redactSecretsLossless(s));
        assert.equal(v.kind,"text");
        const p=sliceText(v.source,{mode:"bytes",byte_offset:i*1024,max_bytes:1024},{maxWireBytes:10000,serialize:v=>JSON.stringify(v)});
        assert.deepEqual(Buffer.from(rawPageContent(p)),data.subarray(i*1024,i*1024+1024));
      }
      return performance.now()-t;
    };
    const cold=run(false),warm=run(true);
    console.log("5MiB snapshot paging: 12 cold pages "+cold.toFixed(2)+"ms; 12 cached pages "+warm.toFixed(2)+"ms; ratio "+(cold/warm).toFixed(2)+"x");
    const a=cache.read(file,r.sourceRevision,s=>r.redactSecretsLossless(s));
    assert.equal(cache.read(file,r.sourceRevision,s=>r.redactSecretsLossless(s)),a);
    fs.appendFileSync(file,"changed\n");
    const b=cache.read(file,r.sourceRevision,s=>r.redactSecretsLossless(s));
    assert.notEqual(b.file_sha256,a.file_sha256);
    r.registerSecret("AAAAAAAAAAAAAAAA");
    const c=cache.read(file,r.sourceRevision,s=>r.redactSecretsLossless(s));
    assert.equal(c.redacted,true);assert.notEqual(c.view_sha256,c.file_sha256);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

import http from "node:http";
test("Slack JSON wire preserves BOM after invisible-character filtering",async()=>{
  const {formatSlackResponseBlocks}=await import("../dist/core/slack-codec.js");
  const content="\uFEFFfirst\r\nsecond\r\n";
  const response={protocol:"gww/1.2",request_id:"fixture-bom",worker:"fixture",status:"succeeded",duration_ms:1,steps:[{id:"read",op:"fs.read",status:"succeeded",duration_ms:1,output:{content}}]};
  const reply=formatSlackResponseBlocks(response,{maxWireBytes:10000});
  assert.equal(reply.json.includes(String.fromCharCode(0xfeff)),false);
  assert.equal(JSON.parse(reply.json).steps[0].output.content,content);
});

test("trusted persisted UTF-8 retains NUL without weakening generic file detection or integrity",()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"gww-nul-"));
  try{
    const file=path.join(dir,"nul.txt"), cache=new FileTextCache();
    const raw=Buffer.from("log\\0entry".replace("\\0","\0"));
    fs.writeFileSync(file,raw);
    assert.equal(cache.read(file).kind,"binary");
    const trusted=cache.read(file,0,s=>s,true);
    assert.equal(trusted.kind,"text");
    assert.deepEqual(Buffer.from(trusted.source.bytes),raw);
    assert.equal(cache.read(file).kind,"binary");
    fs.writeFileSync(file,Buffer.from([0xff,0x00]));
    assert.equal(cache.read(file,0,s=>s,true).kind,"unsupported_encoding");
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
