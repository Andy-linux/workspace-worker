import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TextSource, sliceText, sliceMany, rawPageContent, wireBytes, assertWireBudget, grepText, spillSummary, NON_SPILLABLE_OPS, WireBudgetError } from '../dist/core/text-slicer.js';
const sha = input => createHash('sha256').update(input).digest('hex');
// Representative complete Slack API body, including JSON escaping inside a native preformatted block.
// The production caller must substitute its actual final serializer and full response skeleton.
const budget = (maxWireBytes = 3500) => ({ maxWireBytes, serialize: output => JSON.stringify({
  channel: 'C0000000004', thread_ts: '1795745614.341639', mrkdwn: false, unfurl_links: false, unfurl_media: false,
  text: 'SUCCEEDED · behavior-fixture · 1/1 ok',
  blocks: [{type:'rich_text', elements: [{type:'rich_text_section',elements:[{type:'text',text:'SUCCEEDED · behavior-fixture'}]},
    {type:'rich_text_preformatted',elements:[{type:'text',text:JSON.stringify({protocol:'gww/1.2',request_id:'behavior-fixture',worker:'worker-fixture',status:'succeeded',steps:[{id:'read',op:'fs.read',status:'succeeded',output}],blobs:[]})}]}]}]
}) });
function fixture(size) {
  const pattern = Buffer.from('const p = "C:\\test\\name"; // 中文🚀 &lt; https://example.com/x?a=1&b=2\r\n\n');
  const count = Math.floor(size / pattern.length), remainder = size % pattern.length;
  return Buffer.concat([Buffer.from(pattern.toString().repeat(count)), Buffer.alloc(remainder, 97)]);
}
function reconstruct(input, mode, maxWireBytes, initialOptions = {}) {
  const s = new TextSource(input), b = budget(maxWireBytes);
  let cursor = 0, pages = 0, opts = {mode, ...initialOptions};
  const buffers = [];
  for (;;) {
    const p = sliceText(s, opts, b);
    assert.ok(wireBytes(b,p) <= maxWireBytes);
    assert.equal(p.start_byte,cursor);
    assert.ok(!('blob_id' in p));
    assert.ok(!p.content.includes('\uFFFD'));
    const raw = Buffer.from(rawPageContent(p));
    assert.equal(raw.length,p.content_bytes);
    assert.deepEqual(raw, Buffer.from(input).subarray(p.start_byte,p.end_byte_exclusive));
    buffers.push(raw); pages++;
    if (!p.has_more) { assert.equal(p.next_byte_offset,null); assert.equal(p.next_line,null); break; }
    assert.ok(p.end_byte_exclusive > cursor);
    cursor = p.end_byte_exclusive;
    opts = mode === 'bytes' ? {mode,byte_offset:p.next_byte_offset,...(initialOptions.max_bytes ? {max_bytes:initialOptions.max_bytes}:{})} : {mode,start_line:p.next_line,byte_offset:p.next_byte_offset,end_line:p.window_end_line,...(initialOptions.max_bytes ? {max_bytes:initialOptions.max_bytes}:{})};
    assert.ok(pages < 100000, 'cursor must terminate');
  }
  const recovered = Buffer.concat(buffers);
  assert.equal(recovered.length,input.length);
  assert.equal(sha(recovered),sha(input));
  return pages;
}
for (const size of [1024,10*1024,100*1024,1024*1024,5*1024*1024]) {
  test(`EOF and SHA-256: ${size} bytes, lines + bytes, 3500/10000 wire budgets`, () => {
    const input=fixture(size);
    for(const max of [3500,10000]) for(const mode of ['lines','bytes']) reconstruct(input,mode,max);
  });
}
test('100 KiB high-escaping single line: monotonic byte cursor, no nested Blob',()=>{
  const pattern='"\\\\n中文🚀'; const repeated=Buffer.from(pattern.repeat(10000));
  const source=new TextSource(repeated);
  const input=repeated.subarray(0,source.floorBoundary(100*1024));
  assert.equal(new TextSource(input).totalLines,1);
  for(const mode of ['lines','bytes']) reconstruct(input,mode,3500);
});
test('33 KiB / 36 lines JSON: long content field at line 9 is recoverable',()=>{
  const object={files:Array.from({length:4},(_,i)=>({path:`file-${i}.cs`,line_index_base:1,total_lines:231,offset:1,returned_lines:231,content:'const value = "\\foo中文🚀";\n'.repeat(220)}))};
  let input=Buffer.from(JSON.stringify(object,null,2));
  // Match the original shape: 36 physical lines and a 33 KiB payload, most bytes inside strings.
  const missing=33851-input.length;
  if(missing>=0){object.files[0].content+='a'.repeat(missing);input=Buffer.from(JSON.stringify(object,null,2));}
  assert.equal(input.length,33851);
  const s=new TextSource(input);assert.equal(s.totalLines,36);
  for(const mode of ['lines','bytes']) reconstruct(input,mode,3500);
  const first=sliceText(s,{start_line:9,end_line:9},budget());
  assert.equal(first.returned_start_line,9); assert.equal(first.truncated_line,true); assert.equal(first.next_line,9); assert.ok(first.next_byte_offset>0);
  const next=sliceText(s,{start_line:first.next_line,end_line:9,byte_offset:first.next_byte_offset},budget());
  assert.equal(next.start_byte,first.end_byte_exclusive);assert.ok(next.end_byte_exclusive>first.end_byte_exclusive);
});
test('UTF-8 4-byte emoji at cut; CRLF/BOM/prefix preservation and strict invalid cursor',()=>{
  const input=Buffer.from('\uFEFFabc🚀中文\r\n42 | literal prefix\n\n末尾🚀\n');
  for(const mode of ['lines','bytes']) reconstruct(input,mode,3500,{max_bytes:5});
  const s=new TextSource(input);
  assert.throws(()=>sliceText(s,{mode:'bytes',byte_offset:1},budget()),/UTF-8 boundary/);
  assert.throws(()=>new TextSource(Uint8Array.from([0xff])),/encoded data|encoding/i);
  assert.equal(s.totalLines,4); assert.equal(new TextSource('a\n').totalLines,1); assert.equal(new TextSource('a\n\n').totalLines,2); assert.equal(new TextSource('').totalLines,0);
});
test('around_line, tail_lines, closed interval, legacy aliases and coordinates',()=>{
  const s=new TextSource(Array.from({length:104},(_,i)=>`line ${i+1}\n`).join(''));
  const p=sliceText(s,{around_line:60,window_lines:12},budget());
  assert.equal(p.returned_start_line,58);assert.equal(p.returned_end_line,69);assert.equal(p.lines_above,57);assert.equal(p.lines_below,35);
  const tail=sliceText(s,{tail_lines:4},budget());assert.equal(tail.returned_start_line,101);assert.equal(tail.returned_end_line,104);assert.equal(tail.lines_below,0);
  assert.deepEqual(sliceText(s,{offset:1,limit:1},budget()),sliceText(s,{start_line:1,end_line:1},budget()));
  assert.deepEqual(sliceText(s,{offset_line:1,max_lines:1},budget()),sliceText(s,{start_line:1,end_line:1},budget()));
  assert.equal(sliceText(new TextSource(''),{},budget()).content,'');
});
test('read_many shared budget, deferred metadata, and single-file continuation',()=>{
  const sources=[{path:'one.cs',source:new TextSource(fixture(33*1024))},{path:'two.cs',source:new TextSource(fixture(21*1024))},{path:'three.cs',source:new TextSource('third\n')}];
  const b=budget();const p=sliceMany(sources,b);assertWireBudget(b,p);
  assert.equal(p.files[0].status,'ok');assert.equal(p.files[0].has_more,true);assert.equal(p.files[1].status,'deferred');assert.equal(p.files[2].status,'deferred');
  const next=sliceText(sources[0].source,{start_line:p.files[0].next_line,byte_offset:p.files[0].next_byte_offset},b);assert.equal(next.start_byte,p.files[0].end_byte_exclusive);
  assert.equal(sliceText(sources[2].source,{},b).content,'1 | third\n');
});
test('dynamic output fixture: original txt + separate meta, bounded head/tail and grep',()=>{
  const input=Buffer.from('HEAD marker\n'+('0123456789 中文🚀\n'.repeat(4000))+'TARGET UNIQUE LINE\nTAIL marker\n');
  assert.ok(input.length>50000);const s=new TextSource(input),b=budget();const folder=mkdtempSync(join(tmpdir(),'gww-v23-'));
  try{
    // Storage fixture only: real Worker must retain its existing authorized BlobStore lifecycle.
    writeFileSync(join(folder,'fixture.txt'),input);writeFileSync(join(folder,'fixture.meta.json'),JSON.stringify({sha256:sha(input),total_bytes:input.length,total_lines:s.totalLines}));
    const summary=spillSummary(s,'fixture',sha(input),b);assertWireBudget(b,summary);assert.ok(summary.head_preview.startsWith('HEAD marker'));assert.ok(summary.tail_preview.endsWith('TAIL marker\n'));assert.equal(sha(readFileSync(join(folder,'fixture.txt'))),summary.sha256);
    assert.ok(summary.head_end_line>=1 && summary.head_end_byte===Buffer.byteLength(summary.head_preview,'utf8'));
    assert.ok(summary.tail_start_line>summary.head_end_line && summary.tail_start_byte===input.length-Buffer.byteLength(summary.tail_preview,'utf8'));
    assert.equal(summary.omitted_bytes,summary.tail_start_byte-summary.head_end_byte);
    const contLines=sliceText(s,{start_line:summary.next_line,byte_offset:summary.next_byte_offset},b);
    assert.equal(contLines.start_byte,summary.head_end_byte);
    const contBytes=sliceText(s,{mode:'bytes',byte_offset:summary.head_end_byte},b);
    assert.equal(contBytes.start_byte,summary.head_end_byte);
    const hit=grepText(s,{pattern:'TARGET UNIQUE LINE',context_lines:2,max_matches:30},b);assertWireBudget(b,hit);assert.equal(hit.matches.length,1);assert.match(hit.matches[0].window.content,/TARGET UNIQUE LINE/);
    assert.deepEqual(readdirSync(folder).sort(),['fixture.meta.json','fixture.txt']);
  }finally{rmSync(folder,{recursive:true,force:true});}
});
test('grep pagination and explicit wire failure, non-spillable classification',()=>{
  const s=new TextSource('hit\nmiss\nhit\nmiss\nhit\n');const b=budget();
  const p=grepText(s,{pattern:'hit',context_lines:0,max_matches:1},b);assert.equal(p.matches[0].line,1);assert.equal(p.next_line,3);assert.equal(p.has_more,true);
  const q=grepText(s,{pattern:'hit',context_lines:0,max_matches:5,start_line:p.next_line},b);assert.deepEqual(q.matches.map(x=>x.line),[3,5]);assert.equal(q.has_more,false);
  for(const op of ['fs.read','fs.read_many','fs.grep','fs.grep_context','blob.read','blob.grep','blob.stat','blob.info']) assert.ok(NON_SPILLABLE_OPS.has(op));
  assert.ok(!NON_SPILLABLE_OPS.has('script.bash'));
  assert.throws(()=>sliceText(s,{},budget(10)),WireBudgetError);
});

// v2.3 production frame serializer: bounded read plans never materialize a Blob.
import { attachReadPlan, textReadPlan, manyReadPlan, MAX_WIRE_BYTES } from '../dist/core/read-wire.js';
import { formatSlackResponseBlocks, serializedSlackWire } from '../dist/core/slack-codec.js';
const route={channelId:'C0000000004',channelName:'#test',threadTs:'1795746900.123456',maxWireBytes:MAX_WIRE_BYTES};
function reply(steps){return {protocol:'gww/1.2',request_id:'v23-real-wire',session_id:'slack:C0000000004:1795746900.123456',thread_issue:0,worker:'worker-fixture',status:'succeeded',duration_ms:5,steps,blobs:[]};}
function step(id,op,plan){return attachReadPlan({id,op,status:'succeeded',duration_ms:1},plan);}
function pack(steps){const r=formatSlackResponseBlocks(reply(steps),{...route,materializeBlob:()=>{throw new Error('read materialized a blob')}});assert.ok(Buffer.byteLength(serializedSlackWire(r,route))<=MAX_WIRE_BYTES);assert.equal(r.response.blobs.length,0);return r.response.steps;}
test('production wire: 33 KB JSON and 100 KB escaped long line reach exact EOF',()=>{
 for(const input of [Buffer.from(JSON.stringify({files:[{content:'中文🚀 \\n"\\'.repeat(3000)}]},null,2)),Buffer.from('中文🚀"\\'.repeat(10000))]){
  const source=new TextSource(input);
  for(const mode of ['lines','bytes']){
   let opts={mode},pos=0,bufs=[];
   for(let pageNo=0;pageNo<10000;pageNo++){
    const p=pack([step('read','blob.read',textReadPlan(source,opts,{blob_id:'legacy-fixture'}))])[0].output;
    assert.equal(p.start_byte,pos);assert.ok(p.end_byte_exclusive>pos);assert.ok(!p.content.includes('\uFFFD'));
    bufs.push(Buffer.from(rawPageContent(p)));pos=p.end_byte_exclusive;
    if(!p.has_more)break;
    opts=mode==='bytes'?{mode,byte_offset:p.next_byte_offset}:{mode,start_line:p.next_line,byte_offset:p.next_byte_offset,end_line:p.window_end_line};
   }
   assert.equal(sha(Buffer.concat(bufs)),sha(input));
  }
 }
});
test('production wire: batch and many share actual frame budget, no recursive blobs',()=>{
 const source=new TextSource(fixture(100000));
 const many=manyReadPlan(['a.cs','b.cs','c.cs'].map(path=>({path,source})));
 const out=pack([step('many','fs.read_many',many),step('read','fs.read',textReadPlan(source,{start_line:10}))]);
 assert.equal(out[0].spillable,false);assert.equal(out[1].spillable,false);
 assert.equal(out[0].output.files.length,3);assert.ok(out[0].output.files.some(f=>f.status==='deferred'));
 assert.ok(out[1].output.content_bytes>0);assert.ok(out.every(s=>!s.blob_id));
});
test('production wire: unplanned oversized read fails rather than spilling',()=>{
 assert.throws(()=>formatSlackResponseBlocks(reply([{id:'r',op:'fs.read',status:'succeeded',duration_ms:1,output:'X'.repeat(20000)}]),{...route,materializeBlob:()=>{throw new Error('unexpected materialization')}}),WireBudgetError);
});
test('production wire: multi-step shrunk blob summary keeps exact continuation cursors',()=>{
 const big=Array.from({length:400},(_,i)=>`line-${i+1}-`+'中文🚀'.repeat(8)+'\n').join('');
 const src=new TextSource(big);
 const pre=spillSummary(src,'b1',sha(Buffer.from(big)),{maxWireBytes:5000,serialize:v=>JSON.stringify(v)});
 const makeBlob=(id,stepId)=>({blob_id:id,step_id:stepId,mime_type:'text/plain',encoding:'utf-8',size_bytes:src.totalBytes,total_lines:src.totalLines,sha256:sha(Buffer.from(big)),file_path:'x'});
 const resp=reply([
   {id:'s1',op:'script.python',status:'succeeded',duration_ms:1,blob_id:'b1',output:pre},
   {id:'s2',op:'script.python',status:'succeeded',duration_ms:1,blob_id:'b2',output:{...pre,blob_id:'b2'}},
 ]);
 resp.blobs=[makeBlob('b1','s1'),makeBlob('b2','s2')];
 const packed=formatSlackResponseBlocks(resp,{...route,maxWireBytes:4200}).response;
 for(const st of packed.steps){
   const o=st.output;
   assert.equal(o.head_end_byte,Buffer.byteLength(o.head_preview,'utf8'));
   assert.equal(o.tail_start_byte,src.totalBytes-Buffer.byteLength(o.tail_preview,'utf8'));
   assert.equal(o.omitted_bytes,o.tail_start_byte-o.head_end_byte);
   const cont=sliceText(src,{start_line:o.next_line,byte_offset:o.next_byte_offset},budget());
   assert.equal(cont.start_byte,o.head_end_byte);
   if(o.tail_start_line!==null)assert.equal(o.tail_start_line,src.lineAt(o.tail_start_byte));
 }
});
