import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { MAX_CONTEXT_BYTES, MAX_CONTEXT_PAGES, type PngBundleMode } from "./png-bundle.js";
const exec=promisify(execFile);
/** Windows GDI+ only; no browser, native package or external service. */
export async function renderPngPages(opts:{mode:PngBundleMode;text?:string;digest?:string;cover_lines?:string[]},signal?:AbortSignal):Promise<Buffer[]>{
  if(process.platform!=="win32")throw new Error("PNG text renderer requires Windows GDI+");
  if(Buffer.byteLength(opts.text??"","utf8")>MAX_CONTEXT_BYTES)throw new Error("Context exceeds byte limit");
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"gww-png-"));
  try{
    const input=path.join(tmp,"input.json");
    fs.writeFileSync(input,JSON.stringify(opts),"utf8");
    const script=fileURLToPath(new URL("../../scripts/render-context-png.ps1",import.meta.url));
    await exec("powershell.exe",["-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass","-File",script,"-Mode",opts.mode,"-InputPath",input,"-OutputDir",tmp],{windowsHide:true,timeout:30000,maxBuffer:128*1024,signal});
    const pages=fs.readdirSync(tmp).filter(x=>/^page-\d{2}\.png$/.test(x)).sort();
    if(!pages.length||pages.length>MAX_CONTEXT_PAGES||(opts.mode==="bundle"&&pages.length!==1))throw new Error("Unexpected rendered page count");
    return pages.map(x=>fs.readFileSync(path.join(tmp,x)));
  }finally{fs.rmSync(tmp,{recursive:true,force:true});}
}
