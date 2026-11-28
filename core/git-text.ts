import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { textStyle, writeChecked } from "./native-runtime.js";
import type { PolicyEngine } from "./policy.js";

export async function capture(exe:string,args:string[],cwd:string,signal:AbortSignal,max=20*1024*1024, stdin?:Buffer) {
  return await new Promise<{out:Buffer;stderr:string;code:number|null}>((resolve,reject)=>{
    if(signal.aborted){reject(signal.reason);return;}
    const p=spawn(exe,args,{cwd,windowsHide:true,stdio:[stdin?"pipe":"ignore","pipe","pipe"],signal});
    const out:Buffer[]=[],err:Buffer[]=[];let size=0;
    p.stdout!.on("data",(b:Buffer)=>{if((size+=b.length)>max){p.kill();reject(Error("OUTPUT_TOO_LARGE"));}else out.push(b);});
    let errBytes=0;
    p.stderr!.on("data",(b:Buffer)=>{errBytes+=b.length;if(errBytes<=256*1024)err.push(b);});
    p.on("error",reject);
    p.on("close",code=>resolve({out:Buffer.concat(out),stderr:Buffer.concat(err).toString("utf8"),code}));
    p.stdin?.on("error",()=>{});
    if(stdin)p.stdin?.end(stdin);
  });
}

const oid=(bytes:Buffer,alg:"sha1"|"sha256")=>createHash(alg).update("blob "+bytes.length+"\0").update(bytes).digest("hex");
const verifiedBlobs=new Map<string,Buffer>();
export async function githubPatch(repository:string, object:unknown, cwd:string, signal:AbortSignal) {
  if(typeof object!=="string"||!/^[0-9a-f]{40}$/.test(object)) throw Error("INVALID_ARGUMENT: GitHub blob SHA-1");
  const key=repository+":"+object;
  const previous=verifiedBlobs.get(key);if(previous)return previous;
  for(let attempt=0;;attempt++){
    try {
      const result=await capture("gh",["api",`repos/${repository}/git/blobs/${object}`,"-H","Accept: application/vnd.github.raw+json"],cwd,AbortSignal.any([signal,AbortSignal.timeout(15000)]),1024*1024);
      if(result.code!==0)throw Error(`gh api exited ${result.code}: ${result.stderr}`);
      if(oid(result.out,"sha1")!==object)throw Error("GitHub blob integrity mismatch");
      if(verifiedBlobs.size>=64)verifiedBlobs.delete(verifiedBlobs.keys().next().value!);
      verifiedBlobs.set(key,result.out);return result.out;
    }catch(err) {
      if(signal.aborted||attempt>=2||/404|not logged in|403|ENOENT/.test(String(err)))throw err;
      await delay(150*2**attempt+Math.floor(Math.random()*100),undefined,{signal});
    }
  }
}
function validText(bytes:Buffer) {
  const text=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes);
  if(bytes.includes(0))throw Error("Binary patches and files are unsupported");
  return text;
}
function checkedPath(policy:PolicyEngine,workspace:string,cwd:string,relative:string) {
  const segments=relative.split("/");
  if(!relative||relative.includes("\\")||path.win32.isAbsolute(relative)||segments.some(x=>!x||x==="."||x===".."||/[\x00-\x1f:]/.test(x)||/[. ]$/.test(x)||/^\.git(?:modules)?$/i.test(x)||/^\.env(?:\.|$)/i.test(x)||/^config\.toml$/i.test(x)||/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(x)))throw Error("Path forbidden in patch/object: "+relative);
  let walk=cwd;
  for(const segment of segments){
    walk=path.join(walk,segment);
    try { if(fs.lstatSync(walk).isSymbolicLink())throw Error("Symbolic links forbidden in patch/object: "+relative); }
    catch(err){if((err as NodeJS.ErrnoException).code!=="ENOENT")throw err;}
  }
  return policy.resolveSafePath(workspace,walk);
}

export async function applyTextPatch(opts:{policy:PolicyEngine;workspace:string;cwd:string;patch:Buffer;check:boolean;signal:AbortSignal}) {
  const {policy,workspace,cwd,signal}=opts;
  if(opts.patch.length>1024*1024)throw Error("INVALID_ARGUMENT: patch exceeds 1 MiB");
  const patch=Buffer.from(validText(opts.patch).replace(/\r\n/g,"\n"));
  if(/^(?:GIT binary patch|Binary files |old mode |new mode |rename |copy |(?:new|deleted) file mode (?!100(?:644|755)$))/m.test(patch.toString()))throw Error("Only regular text patches without moves or mode changes are supported");
  const stats=await capture("git",["--no-optional-locks","-c","core.autocrlf=false","-c","core.eol=lf","apply","--numstat","-z","-"],cwd,signal,1024*1024,patch);
  if(stats.code!==0)return {exit_code:stats.code,stderr:stats.stderr,files:[] as string[]};
  const files=new TextDecoder("utf-8",{fatal:true}).decode(stats.out).split("\0").slice(0,-1).map(row=>{
    const m=/^\d+\t\d+\t(.+)$/s.exec(row);if(!m)throw Error("Unsupported patch record");return m[1]!;
  });
  if(!files.length||files.length>100||new Set(files.map(v=>process.platform==="win32"?v.toLowerCase():v)).size!==files.length)throw Error("INVALID_ARGUMENT: ambiguous or empty patch file list");
  const temp=await fs.promises.mkdtemp(path.join(os.tmpdir(),"gww-patch-"));
  try {
    const entries=files.map(file=>{
      const resolve=()=>checkedPath(policy,workspace,cwd,file);
      const target=resolve();const shadow=path.join(temp,...file.split("/"));
      let original:Buffer|undefined;
      try{original=fs.readFileSync(target);}catch(err){if((err as NodeJS.ErrnoException).code!=="ENOENT")throw err;}
      const text=original?validText(original):"";const style=textStyle(text);
      if(original){fs.mkdirSync(path.dirname(shadow),{recursive:true});fs.writeFileSync(shadow,(style.bom?text.slice(1):text).replace(/\r\n/g,"\n"));}
      return {target,shadow,original,style,resolve};
    });
    const result=await capture("git",["--no-optional-locks","-c","core.autocrlf=false","-c","core.eol=lf","apply",...(opts.check?["--check"]:[]),"-"],temp,signal,1024*1024,patch);
    if(result.code!==0||opts.check)return {exit_code:result.code,stderr:result.stderr,files};
    for(const e of entries) {
      if(e.resolve()!==e.target)throw Error("STALE_FILE_PATH");
      const now=fs.existsSync(e.target)?fs.readFileSync(e.target):undefined;
      if(e.original ? !now?.equals(e.original) : now)throw Error("STALE_FILE_HASH");
    }
    for(const e of entries){
      signal.throwIfAborted();
      if(!fs.existsSync(e.shadow)){
        if(!e.original||e.resolve()!==e.target||!fs.readFileSync(e.target).equals(e.original))throw Error("STALE_FILE_HASH");
        await fs.promises.unlink(e.target);continue;
      }
      const fresh=validText(fs.readFileSync(e.shadow)).replace(/\r\n/g,"\n").replace(/\n/g,e.style.eol);
      await writeChecked(e.target,Buffer.from((e.style.bom?"\uFEFF":"")+fresh),e.original,e.resolve);
    }
    return {exit_code:0,stderr:result.stderr,files};
  }finally{await fs.promises.rm(temp,{recursive:true,force:true});}
}

export async function authorizedGitObject(policy:PolicyEngine,workspace:string,cwd:string,params:Record<string,unknown>,signal:AbortSignal) {
  const ref=params.ref??"HEAD",file=params.path,object=params.oid;
  if(typeof ref!=="string"||!(/^[a-zA-Z0-9_][a-zA-Z0-9_./~^@{}+-]*$/.test(ref))||typeof file!=="string"||typeof object!=="string"||!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(object))throw Error("INVALID_ARGUMENT: git.cat_file requires full oid, path and optional ref");
  checkedPath(policy,workspace,cwd,file);
  const git=(args:string[],max?:number,stdin?:Buffer)=>capture("git",["--no-optional-locks",...args],cwd,signal,max,stdin);
  const result=await git(["--literal-pathspecs","ls-tree","-z",ref,"--",file],64*1024);
  const rows=result.out.toString("utf8").split("\0").filter(Boolean);
  if(result.code!==0||rows.length!==1||!rows[0]!.match(/^100(?:644|755) blob /)||rows[0]!.slice(rows[0]!.indexOf("\t")+1)!==file||rows[0]!.split("\t")[0]!.split(" ")[2]!==object)throw Error("Object is not associated with the authorized path/ref");
  const meta=await git(["cat-file","--batch-check"],1024,Buffer.from(object+"\n"));
  const match=/^[0-9a-f]+ blob (\d+)\n$/.exec(meta.out.toString());
  if(meta.code!==0||!match||Number(match[1])>16*1024*1024)throw Error("Object unavailable or exceeds 16 MiB");
  const bytes=await git(["cat-file","blob",object],Number(match[1]));
  if(bytes.code!==0||oid(bytes.out,object.length===40?"sha1":"sha256")!==object)throw Error("Git object integrity mismatch");
  return bytes.out;
}
