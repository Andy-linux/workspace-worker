import {promisify} from "node:util";
import { crc32, deflate, deflateSync, inflateSync } from "node:zlib";
import { sha256Hex } from "../shared/protocol.js";

export const MAX_BUNDLE_BYTES=6*1024*1024;
export const MAX_CONTEXT_BYTES=48*1024;
export const MAX_CONTEXT_PAGES=8;
const MAX_PNG_BYTES=8*1024*1024, MAX_MANIFEST=64*1024;
const SIGNATURE=Buffer.from([137,80,78,71,13,10,26,10]);
const decoder=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true});
export type PngBundleMode="bundle"|"context_sheet";
export type BundleEntry={path:string;data:Buffer;file_sha256?:string;redacted?:boolean};
export type BundleItem={path:string;offset:number;size_bytes:number;sha256:string;file_sha256:string;redacted:boolean};
export type BundleManifest={version:1;mode:PngBundleMode;width:number;height:number;page_index:number;page_count:number;total_bytes:number;entries:BundleItem[]};
type PngChunk={type:string;data:Buffer;start:number;end:number};
function fail(message:string):never{throw new Error("PNG bundle: "+message);}
function parsePng(b:Buffer){
  if(b.length>MAX_PNG_BYTES||b.length<45||!b.subarray(0,8).equals(SIGNATURE))fail("invalid PNG signature or size");
  const chunks:PngChunk[]=[];let pos=8,ended=false;
  while(pos<b.length){
    if(chunks.length>=1024||pos+12>b.length)fail("truncated or excessive chunks");
    const n=b.readUInt32BE(pos),end=pos+12+n;
    if(n>MAX_PNG_BYTES||end>b.length)fail("truncated chunk");
    const type=b.toString("ascii",pos+4,pos+8);
    if(!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type))fail("invalid chunk name");
    const data=b.subarray(pos+8,end-4);
    if(crc32(b.subarray(pos+4,end-4))!==b.readUInt32BE(end-4))fail("CRC mismatch: "+type);
    chunks.push({type,data,start:pos,end});pos=end;
    if(type==="IEND"){if(n||pos!==b.length)fail("invalid IEND");ended=true;break;}
  }
  const ih=chunks[0];
  if(!ended||ih?.type!=="IHDR"||ih.data.length!==13||chunks.filter(c=>c.type==="IHDR").length!==1||!chunks.some(c=>c.type==="IDAT"))fail("invalid PNG structure");
  const width=ih.data.readUInt32BE(0),height=ih.data.readUInt32BE(4);
  if(!width||!height||width>4096||height>4096)fail("invalid dimensions");
  return {chunks,width,height};
}
function checkPage(mode:PngBundleMode,width:number,height:number,index:number,count:number){
  if(!Number.isSafeInteger(index)||!Number.isSafeInteger(count)||index<1||index>count||count>MAX_CONTEXT_PAGES)fail("invalid page coordinates");
  if(mode==="bundle"){if(width!==256||height!==96||index!==1||count!==1)fail("bundle cover must be 256x96");}
  else if(mode==="context_sheet"){if(width!==768||![1024,1536].includes(height))fail("context page must be 768x1024 or 768x1536");}
  else fail("invalid mode");
}
function checkPath(p:string){
  if(typeof p!=="string"||!p||Buffer.byteLength(p)>512||/[\x00-\x1f\\:]/.test(p)||p.split("/").some(x=>!x||x==="."||x===".."))fail("invalid relative entry path");
}
function checkHash(h:unknown):h is string{return typeof h==="string"&&/^[a-f0-9]{64}$/.test(h);}
function makeChunk(type:string,data:Buffer){
  const t=Buffer.from(type,"ascii"),b=Buffer.alloc(12+data.length);
  b.writeUInt32BE(data.length,0);t.copy(b,4);data.copy(b,8);
  b.writeUInt32BE(crc32(b.subarray(4,b.length-4)),b.length-4);return b;
}
function prepareEncoding(opts:{mode:PngBundleMode;cover:Buffer;entries:BundleEntry[];page_index?:number;page_count?:number}){
  const {chunks,width,height}=parsePng(opts.cover);
  if(chunks.some(c=>c.type==="gWWd"))fail("cover already contains bundle");
  const index=opts.page_index??1,count=opts.page_count??1;
  checkPage(opts.mode,width,height,index,count);
  if(!opts.entries.length||opts.entries.length>20)fail("requires 1..20 entries");
  let total=0;const names=new Set<string>();
  const entries=opts.entries.map(e=>{
    checkPath(e.path);const key=e.path.toLowerCase();if(names.has(key))fail("duplicate path");names.add(key);
    if(!Buffer.isBuffer(e.data))fail("entry must be bytes");
    decoder.decode(e.data);
    const sha256=sha256Hex(e.data),file_sha256=e.file_sha256??sha256,redacted=e.redacted??false;
    if(!checkHash(file_sha256)||(!redacted&&file_sha256!==sha256))fail("invalid source hash");
    const item={path:e.path,offset:total,size_bytes:e.data.length,sha256,file_sha256,redacted};
    total+=e.data.length;
    if(total>(opts.mode==="context_sheet"?MAX_CONTEXT_BYTES:MAX_BUNDLE_BYTES))fail("raw bytes exceed limit");
    return item;
  });
  const manifest:BundleManifest={version:1,mode:opts.mode,width,height,page_index:index,page_count:count,total_bytes:total,entries};
  const meta=Buffer.from(JSON.stringify(manifest),"utf8");
  if(meta.length>MAX_MANIFEST)fail("manifest exceeds limit");
  const n=Buffer.alloc(4);n.writeUInt32BE(meta.length);
  const raw=Buffer.concat([n,meta,...opts.entries.map(e=>e.data)]);
  const finish=(compressed:Buffer)=>{
  // Generated RGB covers use standard sRGB pixels. The attachment handoff
  // drops these three GDI+ metadata chunks; omit them before hashing/sending.
  const kept=chunks.slice(0,-1).filter(c=>!["sRGB","gAMA","pHYs"].includes(c.type));
  const last=chunks[chunks.length-1]!;
  const png=Buffer.concat([SIGNATURE,...kept.map(c=>opts.cover.subarray(c.start,c.end)),makeChunk("gWWd",compressed),opts.cover.subarray(last.start,last.end)]);
  if(png.length>MAX_PNG_BYTES)fail("PNG exceeds attachment limit");
  return {png,manifest,manifest_sha256:sha256Hex(meta)};
  };
  return {raw,finish};
}
export function encodePngBundle(opts:Parameters<typeof prepareEncoding>[0]){
  const {raw,finish}=prepareEncoding(opts);
  return finish(deflateSync(raw,{level:6}));
}
const deflateAsync=promisify(deflate);
export async function encodePngBundleAsync(opts:Parameters<typeof prepareEncoding>[0]){
  const {raw,finish}=prepareEncoding(opts);
  return finish(await deflateAsync(raw,{level:6}));
}
export function decodePngBundle(png:Buffer):{manifest:BundleManifest;entries:Array<BundleItem&{data:Buffer}>;manifest_sha256:string}{
  const {chunks,width,height}=parsePng(png);
  const found=chunks.filter(c=>c.type==="gWWd");
  if(found.length!==1)fail("expected exactly one gWWd chunk");
  const raw=inflateSync(found[0]!.data,{maxOutputLength:4+MAX_MANIFEST+MAX_BUNDLE_BYTES});
  if(raw.length<4)fail("truncated manifest length");
  const n=raw.readUInt32BE(0);
  if(!n||n>MAX_MANIFEST||4+n>raw.length)fail("invalid manifest length");
  const meta=raw.subarray(4,4+n),m=JSON.parse(decoder.decode(meta)) as BundleManifest;
  if(!m||m.version!==1||m.width!==width||m.height!==height||!Array.isArray(m.entries)||!m.entries.length||m.entries.length>20)fail("invalid manifest");
  checkPage(m.mode,width,height,m.page_index,m.page_count);
  const data=raw.subarray(4+n);
  if(data.length!==m.total_bytes||data.length>(m.mode==="context_sheet"?MAX_CONTEXT_BYTES:MAX_BUNDLE_BYTES))fail("invalid payload length");
  const names=new Set<string>();let offset=0;
  const entries=m.entries.map(e=>{
    if(!e||typeof e!=="object")fail("invalid entry");checkPath(e.path);
    const key=e.path.toLowerCase();if(names.has(key))fail("duplicate path");names.add(key);
    if(e.offset!==offset||!Number.isSafeInteger(e.size_bytes)||e.size_bytes<0||offset+e.size_bytes>data.length||!checkHash(e.sha256)||!checkHash(e.file_sha256)||typeof e.redacted!=="boolean"||(!e.redacted&&e.file_sha256!==e.sha256))fail("invalid entry metadata");
    const bytes=data.subarray(offset,offset+e.size_bytes);offset+=e.size_bytes;
    decoder.decode(bytes);if(sha256Hex(bytes)!==e.sha256)fail("entry digest mismatch");
    return {...e,data:bytes};
  });
  if(offset!==data.length)fail("unreferenced payload");
  return {manifest:m,entries,manifest_sha256:sha256Hex(meta)};
}
