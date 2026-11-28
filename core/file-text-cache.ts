import fs from "node:fs";
import { sha256Hex } from "../shared/protocol.js";
import { TextSource } from "./text-slicer.js";

type Metadata = { file_sha256: string; size_bytes: number; encoding: string; redacted: boolean };
export type FileSnapshot = Metadata & (
  | {kind: "text"; source: TextSource; view_sha256: string}
  | {kind: "binary" | "unsupported_encoding"; hint: string}
);
const stamp = (p:string) => {
  const s=fs.statSync(p,{bigint:true});
  if(!s.isFile())throw new Error("Not a regular file");
  return [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(":");
};
export function makeFileSnapshot(bytes:Buffer, redact:(s:string)=>string, trustUtf8=false):FileSnapshot {
  const common={file_sha256:sha256Hex(bytes),size_bytes:bytes.length,redacted:false};
  const head=bytes.subarray(0,8192);
  if(!trustUtf8&&head[0]===255&&head[1]===254)
    return {...common,kind:"unsupported_encoding",encoding:"utf-16le",hint:"UTF-16LE BOM; use an encoding-aware local reader; raw byte offsets are not UTF-8 offsets."};
  if(!trustUtf8&&head[0]===254&&head[1]===255)
    return {...common,kind:"unsupported_encoding",encoding:"utf-16be",hint:"UTF-16BE BOM; use an encoding-aware local reader."};
  if(!trustUtf8&&head.includes(0))return {...common,kind:"binary",encoding:"binary",hint:"Binary/NUL data; use an appropriate local tool."};
  let source:TextSource;
  try{source=new TextSource(bytes);}catch{
    return {...common,kind:"unsupported_encoding",encoding:"unknown",hint:"Not valid UTF-8; specify the encoding with a local reader."};
  }
  const text=source.decode(0,source.totalBytes),safe=redact(text);
  if(safe!==text)source=new TextSource(safe);
  return {...common,kind:"text",encoding:"utf-8",redacted:safe!==text,source,view_sha256:sha256Hex(Buffer.from(source.bytes))};
}

/** Tiny stat-validated cache, bounded by entry count AND retained memory. */
export class FileTextCache {
  private readonly entries=new Map<string,{stamp:string;value:FileSnapshot;weight:number}>();
  private weight=0;
  constructor(private readonly capacity=6,private readonly maxBytes=32*1024*1024){}
  clear(){this.entries.clear();this.weight=0;}
  delete(key:string){
    const old=this.entries.get(key);
    if(old){this.weight-=old.weight;this.entries.delete(key);}
  }
  read(file:string,revision=0,redact:(s:string)=>string=s=>s, trustUtf8=false):FileSnapshot {
    const suffix=":"+revision+":"+trustUtf8;
    const before=stamp(file)+suffix, old=this.entries.get(file);
    if(old?.stamp===before){this.entries.delete(file);this.entries.set(file,old);return old.value;}
    this.delete(file);
    const value=makeFileSnapshot(fs.readFileSync(file),redact,trustUtf8);
    if(stamp(file)+suffix!==before)throw Object.assign(new Error("File changed while reading; retry"),{code:"GWW_READ_CHANGED"});
    const weight=value.kind==="text"?value.source.totalBytes+value.source.totalLines*8:512;
    if(weight<=this.maxBytes){
      this.entries.set(file,{stamp:before,value,weight});this.weight+=weight;
      while(this.entries.size>this.capacity||this.weight>this.maxBytes)this.delete(this.entries.keys().next().value!);
    }
    return value;
  }
}
