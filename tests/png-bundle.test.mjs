import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { createHash } from "node:crypto";
import { encodePngBundle, decodePngBundle, MAX_BUNDLE_BYTES } from "../dist/core/png-bundle.js";
import { renderPngPages } from "../dist/core/png-render.js";
const hash=b=>createHash("sha256").update(b).digest("hex");
const sig=Buffer.from([137,80,78,71,13,10,26,10]);
function chunk(t,d){
  const b=Buffer.alloc(12+d.length);b.writeUInt32BE(d.length);b.write(t,4,"ascii");d.copy(b,8);
  b.writeUInt32BE(crc32(b.subarray(4,-4)),b.length-4);return b;
}
function cover(w=256,h=96){
  const ih=Buffer.alloc(13);ih.writeUInt32BE(w);ih.writeUInt32BE(h,4);ih[8]=8;ih[9]=2;
  return Buffer.concat([sig,chunk("IHDR",ih),chunk("IDAT",deflateSync(Buffer.alloc((w*3+1)*h))),chunk("IEND",Buffer.alloc(0))]);
}
function locate(b,type){
  for(let i=8;i+12<=b.length;){
    const n=b.readUInt32BE(i),end=i+12+n;
    if(b.toString("ascii",i+4,i+8)===type)return {i,end,data:b.subarray(i+8,end-4)};
    i=end;
  }
  throw new Error("missing chunk");
}
test("PNG bundle multi-file SHA-256 roundtrip preserves original UTF-8 bytes",()=>{
  const entries=[{path:"src/Example.cs",data:Buffer.from("\uFEFF// 中文\r\nconst x = 42;\r\n")},{path:"log.txt",data:Buffer.from("line\0entry\nsecond\n")},{path:"data.json",data:Buffer.from('{"quote":"a\\\\b","n":1}\n')}];
  const {png,manifest,manifest_sha256}=encodePngBundle({mode:"bundle",cover:cover(),entries});
  const decoded=decodePngBundle(png);
  assert.deepEqual(decoded.manifest,manifest);
  assert.equal(decoded.manifest_sha256,manifest_sha256);
  for(let i=0;i<entries.length;i++){
    assert.equal(decoded.entries[i].path,entries[i].path);
    assert.deepEqual(decoded.entries[i].data,entries[i].data);
    assert.equal(decoded.entries[i].sha256,hash(entries[i].data));
  }
});
test("PNG bundle rejects truncation, CRC errors, duplicate chunks, payload mismatch and unsafe inputs",()=>{
  const data=Buffer.from("original\n");
  const png=encodePngBundle({mode:"bundle",cover:cover(),entries:[{path:"sample.txt",data}]}).png;
  const g=locate(png,"gWWd");
  assert.throws(()=>decodePngBundle(png.subarray(0,-1)),/truncated|IEND/);
  const broken=Buffer.from(png);broken[g.i+9]^=1;
  assert.throws(()=>decodePngBundle(broken),/CRC/);
  const duplicate=Buffer.concat([png.subarray(0,g.end),png.subarray(g.i,g.end),png.subarray(g.end)]);
  assert.throws(()=>decodePngBundle(duplicate),/exactly one/);
  const raw=inflateSync(g.data);raw[raw.length-2]^=1;
  const changed=Buffer.concat([png.subarray(0,g.i),chunk("gWWd",deflateSync(raw)),png.subarray(g.end)]);
  assert.throws(()=>decodePngBundle(changed),/digest mismatch/);
  assert.throws(()=>encodePngBundle({mode:"bundle",cover:cover(),entries:[{path:"../secret.txt",data}]}),/relative/);
  assert.throws(()=>encodePngBundle({mode:"bundle",cover:cover(),entries:[{path:"big.txt",data:Buffer.alloc(MAX_BUNDLE_BYTES+1,65)}]}),/limit/);
  assert.throws(()=>encodePngBundle({mode:"context_sheet",cover:cover(),entries:[{path:"context.md",data}]}),/768x/);
  const oversized=Buffer.concat([png.subarray(0,g.i),chunk("gWWd",deflateSync(Buffer.alloc(MAX_BUNDLE_BYTES+128*1024,65))),png.subarray(g.end)]);
  assert.throws(()=>decodePngBundle(oversized));
});
test("GDI+ cover and multi-page context sheet preserve 768px width and full original per page", {skip:process.platform!=="win32"}, async()=>{
  const bundleCovers=await renderPngPages({mode:"bundle",cover_lines:["2 files / 1024 B","PAYLOAD SHA256:","0123456789abcdef0123456789abcdef","0123456789abcdef0123456789abcdef","File: sample.txt +1"]});
  const one=encodePngBundle({mode:"bundle",cover:bundleCovers[0],entries:[{path:"sample.txt",data:Buffer.from("content\n")}]});
  assert.equal(decodePngBundle(one.png).manifest.width,256);
  assert.deepEqual(locate(one.png,"IDAT").data,locate(bundleCovers[0],"IDAT").data);
  for(const type of ["sRGB","gAMA","pHYs"])assert.throws(()=>locate(one.png,type),/missing chunk/);

  const text=Array.from({length:100},(_,i)=>"Line "+(i+1)+" | 中文交接内容 | path C:\\work\\src\\Example.cs").join("\r\n");
  const data=Buffer.from(text),pages=await renderPngPages({mode:"context_sheet",text,digest:hash(data).slice(0,16)});
  assert.ok(pages.length>=2&&pages.length<=8);
  for(const [i,cover] of pages.entries()){
    const r=decodePngBundle(encodePngBundle({mode:"context_sheet",cover,entries:[{path:"context.md",data}],page_index:i+1,page_count:pages.length}).png);
    assert.equal(r.manifest.width,768);assert.ok([1024,1536].includes(r.manifest.height));
    assert.equal(r.manifest.page_index,i+1);assert.equal(r.manifest.page_count,pages.length);
    assert.deepEqual(r.entries[0].data,data);assert.equal(r.entries[0].sha256,hash(data));
  }
});
