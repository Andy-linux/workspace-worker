import { getStepLockPlan } from "../shared/protocol.js";
import { formatCompactCatalog } from "../shared/tool-catalog.js";
import { applyTextPatch, authorizedGitObject, githubPatch } from "./git-text.js";
import { encodePngBundleAsync, MAX_BUNDLE_BYTES, MAX_CONTEXT_BYTES, type BundleEntry } from "./png-bundle.js";
import { renderPngPages } from "./png-render.js";
import { FileTextCache, makeFileSnapshot, type FileSnapshot } from "./file-text-cache.js";
import type { GwwResponse } from "../shared/protocol.js";
import { formatSlackResponseBlocks } from "./slack-codec.js";
import { TextSource, NON_SPILLABLE_OPS, spillSummary, WireBudgetError, type SliceOptions, type ReadManyInput } from "./text-slicer.js";
import { attachReadPlan, textReadPlan, manyReadPlan, blobGrepPlan, searchReadPlan, type ReadPlan } from "./read-wire.js";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
const workerVersion: string = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import type { GwwBlobSummary, GwwStep, GwwStepResult, GwwWorkspaceView } from "../shared/protocol.js";
import { sha256Hex, splitLinesExact } from "../shared/protocol.js";
import type { BlobStore } from "./blob-store.js";
import type { GwwConfig } from "./config.js";
import { NativeRuntime, integer, microRetry, type JobView } from "./native-runtime.js";
import { setImmediate } from "node:timers/promises";
import type { PolicyEngine } from "./policy.js";
import type { AuditLogger, Redactor } from "./redactor.js";
import type { StateDb } from "./state-db.js";

const execFileAsync = promisify(execFile);

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function createSyntheticTestPng(width = 64, height = 64): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * 4 + 1);
    raw[rowStart] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const p = rowStart + 1 + x * 4;
      raw[p] = (x * 4) & 0xff;
      raw[p + 1] = (y * 4) & 0xff;
      raw[p + 2] = 0xa0;
      raw[p + 3] = 0xff;
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([sig, makePngChunk("IHDR", ihdr), makePngChunk("IDAT", idat), makePngChunk("IEND", Buffer.alloc(0))]);
}

const IMAGE_EXTENSIONS: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

function killProcessTreeWindows(pid: number | undefined): void {
  if (!pid) return;
  try {
    spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  } catch {}
}

async function runProcessKillable(opts: {
  command: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
  signal: AbortSignal;
}): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; aborted: boolean }> {
  return await new Promise((resolve, reject) => {
    const child = spawn(opts.command, opts.args, {
      cwd: opts.cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let timedOut = false;
    let aborted = false;

    child.stdout?.on("data", (d: Buffer) => outChunks.push(d));
    child.stderr?.on("data", (d: Buffer) => errChunks.push(d));

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTreeWindows(child.pid);
    }, opts.timeoutMs);

    const onAbort = () => {
      aborted = true;
      killProcessTreeWindows(child.pid);
    };
    opts.signal.addEventListener("abort", onAbort, { once: true });

    child.on("error", (err) => {
      clearTimeout(timer);
      opts.signal.removeEventListener("abort", onAbort);
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      opts.signal.removeEventListener("abort", onAbort);
      resolve({
        exitCode: code,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
        timedOut,
        aborted,
      });
    });
  });
}

export class StepExecutor {
  private readonly config: GwwConfig;
  private readonly db: StateDb;
  readonly runtime: NativeRuntime;
  private readonly policy: PolicyEngine;
  private readonly blobStore: BlobStore;
  private readonly redactor: Redactor;
  private readonly logger: AuditLogger;
  private readonly readEvidence = new Map<string, string>();
  private readonly fileCache = new FileTextCache(64);
  private readonly onWorkspacesChanged?: () => void;

  constructor(opts: {
    config: GwwConfig;
    db: StateDb;
    runtime?: NativeRuntime;
    policy: PolicyEngine;
    blobStore: BlobStore;
    redactor: Redactor;
    logger: AuditLogger;
    onWorkspacesChanged?: () => void;
  }) {
    this.config = opts.config;
    this.db = opts.db;
    this.runtime = opts.runtime ?? new NativeRuntime({ db: opts.db, policy: opts.policy, stateDir: opts.config.logging.state_dir });
    this.policy = opts.policy;
    this.blobStore = opts.blobStore;
    this.redactor = opts.redactor;
    this.logger = opts.logger;
    this.onWorkspacesChanged = opts.onWorkspacesChanged;
  }

  async cancelActiveJobs() { await this.runtime.cancelAllJobs(); }

  private readonly prefetched = new WeakMap<GwwStep, Buffer>();

  async prepareStep(step:GwwStep,signal:AbortSignal) {
    if(step.op!=="git.apply"||step.params.github_blob_sha===undefined)return;
    const {workspace}=this.policy.validateStep(step);
    if(!workspace)throw Error("Workspace not authorized");
    if(step.params.patch!==undefined)throw Error("INVALID_ARGUMENT: choose one patch input");
    this.prefetched.set(step,await githubPatch(this.config.github.repository,step.params.github_blob_sha,this.cwd(workspace,step.params.cwd),signal));
  }

  lockPlan(step: GwwStep) {
    const ws = step.workspace ? this.db.getWorkspace(step.workspace) : undefined;
    if (!ws) return getStepLockPlan(step);
    const pick = step.params.cwd;
    const target = step.params.path ?? step.params.file_path;
    let dir = pick === undefined ? (typeof target === "string" ? path.dirname(target) : ".") : pick;
    if (typeof dir !== "string") return getStepLockPlan(step, ".");
    try {
      const base = fs.realpathSync.native(ws.path);
      const resolved = this.policy.resolveSafePath(base,dir);
      let at = resolved;
      for (;;) {
        const marker = path.join(at,".git");
        if (fs.existsSync(marker)) {
          const stat = fs.statSync(marker);
          if (stat.isDirectory() || (stat.isFile() && /^gitdir:\s*.+/m.test(fs.readFileSync(marker,"utf8")))) {
            return getStepLockPlan(step,path.relative(base,at) || ".");
          }
        }
        if (at === base) break;
        const parent = path.dirname(at);
        if (parent === at || path.relative(base,parent).startsWith("..")) break;
        at = parent;
      }
      return getStepLockPlan(step,path.relative(base,resolved) || ".");
    } catch {
      // The executor will report path errors; plan invalid paths at the workspace root.
      return getStepLockPlan(step,".");
    }
  }

  async executeStep(requestId: string, step: GwwStep, signal: AbortSignal, releaseSnapshot?:()=>void): Promise<GwwStepResult> {
    const start = Date.now();
    try {
      const { workspace, isFRead } = this.policy.validateStep(step);
      const timeoutMs = integer(step.timeout_seconds, this.config.worker.default_step_timeout_seconds, 1, this.config.worker.max_step_timeout_seconds, "timeout_seconds") * 1000;

      // Stage-1 pure communication probes (zero workspace side effects)
      if (step.op === "comm.ping") {
        const includeCatalog = step.params.include_catalog === true;
        return this.ok(step, start, {
          pong: true,
          worker: this.config.worker.name,
          server_time_iso: new Date().toISOString(),
          server_time_ms: Date.now(),
          runtime:"native",version:workerVersion,capabilities:["job.list","job.status","fs.bundle_png","git.apply","git.cat_file","github_blob_sha","tool_catalog","build.async",...(process.env.GWW_SUPERVISED === "1" ? ["worker.restart"] : [])],
          ...(includeCatalog ? { catalog: formatCompactCatalog(step.params.group) } : {}),
        });
      }

      if (step.op === "comm.echo") {
        const text = typeof step.params.text === "string" ? step.params.text : JSON.stringify(step.params);
        const lines = text.split("\n");
        const buf = Buffer.from(text, "utf8");
        return this.ok(step, start, {
          text,
          char_length: text.length,
          utf8_bytes: buf.length,
          line_count: lines.length,
          sha256: sha256Hex(buf),
        });
      }

      if (step.op === "comm.probe_files") {
        const includePng = step.params.include_png !== false;
        const logMb = integer(step.params.log_mb,0,0,8,"log_mb");
        const blobs: GwwBlobSummary[] = [];
        if (includePng) {
          const pngBuf = createSyntheticTestPng(128, 128);
          blobs.push(
            this.blobStore.saveBinary({
              requestId,
              stepId: step.id,
              data: pngBuf,
              mimeType: "image/png",
            }),
          );
        }
        if (logMb > 0) {
          const targetBytes = Math.round(logMb * 1024 * 1024);
          const lineUnit = "GWW-SYNTHETIC-LOG-LINE-0123456789-abcdef-测试中文-<>[]{}|&~\n";
          const lineBytes = Buffer.byteLength(lineUnit, "utf8");
          const count = Math.max(1, Math.ceil(targetBytes / lineBytes));
          const chunks: string[] = [];
          for (let i = 1; i <= count; i++) {
            chunks.push(`${String(i).padStart(6, "0")} ${lineUnit}`);
          }
          const saved = this.blobStore.saveText({
            requestId,
            stepId: step.id,
            text: chunks.join(""),
            mimeType: "text/plain",
          });
          blobs.push(saved.blob);
        }
        return this.ok(
          step,
          start,
          { generated_count: blobs.length, blobs },
          { blob_id: blobs[0]?.blob_id, blobs },
        );
      }

      if (step.op === "workspace.list") {
        const list = this.db.listWorkspaces();
        return this.ok(step, start, {
          workspaces: list,
          f_drive_readonly_enabled: this.config.policy.f_drive_readonly_enabled,
          f_drive_root: this.config.policy.f_drive_root,
        });
      }

      if (step.op === "workspace.request_register") {
        const targetName = String(step.params.name ?? step.params.workspace_id ?? "").trim();
        const targetPath = String(step.params.path ?? "").trim();
        if (!targetName || !targetPath) {
          return this.fail(step, start, "rejected", "workspace.request_register requires 'name' and 'path'");
        }
        if (this.config.policy.allow_remote_workspace_register) {
          const ws = await this.policy.authorizeWorkspaceLocal({
            workspace_id: targetName,
            path: targetPath,
            authorized_by: `remote:${requestId}`,
          });
          this.onWorkspacesChanged?.();
          return this.ok(step, start, { registered: true, workspace: ws });
        }
        const pending = this.db.createPendingWorkspaceRequest(targetName, targetPath, requestId);
        this.onWorkspacesChanged?.();
        return this.fail(
          step,
          start,
          "rejected",
          `New workspace '${targetName}' (${targetPath}) queued for one-time local authorization in local control CLI or optional Orca panel (pending #${pending.id}).`,
        );
      }

      if (step.op === "channel.request_bind") {
        const channelId = String(step.params.channel_id ?? "").trim();
        const channelName = String(step.params.name ?? channelId).trim() || channelId;
        const targetWorkspace = String(step.params.workspace ?? "").trim();
        if (!channelId || !/^[CG][A-Z0-9]{6,}$/i.test(channelId)) {
          return this.fail(step, start, "rejected", "channel.request_bind requires a valid Slack channel_id (e.g. C0...)");
        }
        if (!targetWorkspace) {
          return this.fail(step, start, "rejected", "channel.request_bind requires params.workspace");
        }
        if (targetWorkspace !== "*" && targetWorkspace !== "f-read" && !this.db.getWorkspace(targetWorkspace)) {
          return this.fail(
            step,
            start,
            "rejected",
            `Target workspace '${targetWorkspace}' is not authorized locally. Authorize it first before requesting a channel binding.`,
          );
        }
        const pending = this.db.createPendingChannelBindRequest(channelId, channelName, targetWorkspace, requestId);
        this.onWorkspacesChanged?.();
        return this.fail(
          step,
          start,
          "rejected",
          `Slack channel '${channelName}' (${channelId}) -> '${targetWorkspace}' queued for one-time local approval in local control CLI or optional Orca panel (pending #${pending.id}).`,
        );
      }

      if (step.op === "blob.info" || step.op === "blob.stat") {
        const id=String(step.params.blob_id ?? "");
        const info=this.blobStore.getInfo(id);
        if(!info) return this.fail(step,start,"failed","Blob not found: "+id);
        const totalLines=info.encoding==="binary"?undefined:this.blobStore.loadTextSource(id).source.totalLines;
        return {...this.ok(step,start,{...info,total_lines:totalLines,total_bytes:info.size_bytes}),spillable:false};
      }
      if (step.op === "blob.read" || step.op === "blob.grep") {
        const id=String(step.params.blob_id ?? "");
        const {row,source}=this.blobStore.loadTextSource(id);
        const extra={blob_id:id,mime_type:row.mime_type,sha256:row.sha256};
        if(step.op==="blob.read")
          return this.planned(step,start,textReadPlan(source,step.params as SliceOptions,extra));
        return this.planned(step,start,blobGrepPlan(source,{
          pattern:String(step.params.pattern ?? ""),
          context_lines:Number(step.params.context_lines ?? 2),
          max_matches:Number(step.params.max_matches ?? 30),
          start_line:Number(step.params.start_line ?? 1),
          ignore_case:step.params.ignore_case===true || String(step.params.flags ?? "").includes("i"),
        },extra));
      }
      if (step.op === "blob.export_png") {
        return await this.runPngChannel(requestId, step, undefined, start, signal);
      }

      if (step.op==="fs.read" || step.op==="fs.read_many" || step.op==="fs.grep" || step.op==="fs.grep_context" || step.op==="fs.bundle_png" || step.op==="context.render_png") {
        const base=isFRead?this.config.policy.f_drive_root:workspace?.path;
        if(step.op==="context.render_png" && typeof step.params.text==="string" && step.params.path===undefined && step.params.file_path===undefined) {
          return await this.runPngChannel(requestId, step, base, start, signal);
        }
        if(!base) return this.fail(step,start,"rejected","Resolved workspace missing");
        if(step.op==="fs.bundle_png"||step.op==="context.render_png")return await this.runPngChannel(requestId,step,base,start,signal,releaseSnapshot);
        if(step.op==="fs.read") return this.runReadPage(requestId,step,base,start);
        if(step.op==="fs.read_many") return this.runReadMany(requestId,step,base,start);
        return this.runGrepContext(requestId,step,base,start,signal);
      }

      if (step.op === "adb.probe") {
        return await this.runAdbProbe(step, timeoutMs, signal, start);
      }

      if (step.op === "adb.command") {
        return await this.runAdbCommand(requestId, step, timeoutMs, signal, start);
      }

      if (step.op === "job.list") return this.ok(step, start, this.runtime.list(workspace?.workspace_id));
      if (step.op === "job.status" || step.op === "job.wait" || step.op === "job.cancel") {
        const id = step.params.job_id, scope = workspace?.workspace_id;
        if (step.op === "job.status") return this.packageJob(requestId,step,start,this.runtime.status(id,scope,step.params.tail_lines));
        if (step.op === "job.wait") return this.packageJob(requestId,step,start,await this.runtime.wait(id,scope,integer(step.params.timeout,1,1,60,"timeout") * 1000,signal));
        return this.packageJob(requestId,step,start,await this.runtime.cancel(id,scope));
      }
      if (step.op === "fs.glob" || step.op === "fs.tree") {
        const root = isFRead ? this.config.policy.f_drive_root : workspace?.path;
        if (!root) return this.fail(step,start,"rejected","Workspace not authorized");
        if (!isFRead) return this.ok(step,start,await this.runtime.scan(step.op === "fs.glob" ? "glob" : "tree",root,step.params,signal));
      }
      if (isFRead) {
        return await this.runFReadOp(requestId, step, start);
      }

      if (step.op === "workspace.overview") return this.ok(step,start,this.db.listWorkspaces().map(ws=>({workspace_id:ws.workspace_id,mode:ws.mode,allow_exec:ws.allow_exec,exists:fs.existsSync(ws.path)})));
      if (!workspace) {
        return this.fail(step, start, "rejected", "Resolved workspace missing");
      }


      if (step.op === "git.apply") {
        if(step.params.github_blob_sha!==undefined&&!this.prefetched.has(step))throw Error("GitHub blob must be prefetched before lock acquisition");
        const patch=this.prefetched.get(step)??(typeof step.params.patch==="string"?Buffer.from(step.params.patch):undefined);
        if(!patch)throw Error("INVALID_ARGUMENT: patch or github_blob_sha required");
        this.prefetched.delete(step);
        const g=await applyTextPatch({policy:this.policy,workspace:workspace.path,cwd:this.cwd(workspace,step.params.cwd),patch,check:step.params.check===true,signal});
        const status=g.exit_code===0?"succeeded":"failed";
        return {...this.ok(step,start,{files:g.files},{exit_code:g.exit_code}),status,...(status==="failed"?{error:"Git patch rejected",error_detail:{stderr:this.redactor.redactSecretsLossless(g.stderr),exit_code:g.exit_code}}:{})};
      }
      if (step.op === "git.cat_file") {
        const bytes=await authorizedGitObject(this.policy,workspace.path,this.cwd(workspace,step.params.cwd),step.params,signal);
        const view=makeFileSnapshot(bytes,text=>this.redactor.redactSecretsLossless(text));
        const meta={path:step.params.path,oid:step.params.oid,...this.snapshotMeta(view)};
        return view.kind==="text"?this.planned(step,start,textReadPlan(view.source,step.params as SliceOptions,meta)):{...this.ok(step,start,meta),spillable:false};
      }
      if (step.op === "workspace.status") {
        return await this.runWorkspaceStatus(step, workspace, timeoutMs, signal, start);
      }

      if (step.op === "git.status" || step.op === "git.diff" || step.op === "git.log" || step.op === "git.command") {
        return await this.runGitOp(requestId, step, workspace, timeoutMs, signal, start);
      }

      if (step.op === "build.dotnet" || step.op === "build.gradle") {
        return await this.runBuildOp(requestId, step, workspace, timeoutMs, signal, start);
      }

      if (step.op === "fs.list") {
        return await this.runDirList(step, workspace.path, start);
      }

      if (step.op === "dev.edit_verify") {
        return await this.runEditVerify(requestId, step, workspace, timeoutMs, signal, start);
      }

      if (step.op === "fs.write" || step.op === "fs.edit" || step.op === "fs.multi_edit") {
        const kind = step.op === "fs.write" ? "write" : step.op === "fs.edit" ? "edit" : "multi_edit";
        return this.ok(step,start,await this.modifyNative(kind,workspace,step.params));
      }
      if (step.op === "script.bash" || step.op === "script.python") return await this.runScript(requestId,step,workspace,timeoutMs,signal,start);
      return this.fail(step,start,"rejected","Unsupported operation: " + step.op);
    } catch (err) {
      const msg = this.redactor.redactText(err instanceof Error ? err.message : String(err));
      const isPolicyErr =
        msg.includes("not authorized") ||
        msg.includes("forbidden") ||
        msg.includes("sensitive-path") ||
        msg.includes("escapes authorized root") ||
        msg.includes("disabled");
      return this.fail(step, start, isPolicyErr ? "rejected" : "failed", msg);
    }
  }

  private ok(
    step: GwwStep,
    start: number,
    output: unknown,
    extra?: Partial<GwwStepResult>,
  ): GwwStepResult {
    return {
      id: step.id,
      op: step.op,
      workspace: step.workspace,
      status: "succeeded",
      duration_ms: Date.now() - start,
      timing_ms: {total:Date.now()-start},
      output: this.redactor.redactValue(output),
      ...extra,
    };
  }

  private fail(
    step: GwwStep,
    start: number,
    status: GwwStepResult["status"],
    error: string,
    extra?: Partial<GwwStepResult>,
  ): GwwStepResult {
    return {
      id: step.id,
      op: step.op,
      workspace: step.workspace,
      status,
      duration_ms: Date.now() - start,
      timing_ms: {total:Date.now()-start},
      error: this.redactor.redactText(error),
      ...extra,
    };
  }

  private packageTextResult(
    requestId: string,
    step: GwwStep,
    start: number,
    text: string,
    opts?: {
      mimeType?: "text/plain" | "application/json";
      exitCode?: number | null;
      status?: GwwStepResult["status"];
      error?: string;
      extraBlobs?: GwwBlobSummary[];
    },
  ): GwwStepResult {
    const safe = this.redactor.redactText(text);
    const blobs = [...(opts?.extraBlobs ?? [])];
    const needsBlob = Buffer.byteLength(JSON.stringify(safe), "utf8") > this.config.slack.max_wire_bytes;
    if(needsBlob && NON_SPILLABLE_OPS.has(step.op))throw new WireBudgetError("Non-spillable read exceeded budget");

    let preview: unknown = safe;
    let blobId: string | undefined;
    let truncated = false;

    if (needsBlob) {
      const saved = this.blobStore.saveText({
        requestId,
        stepId: step.id,
        text: safe,
        mimeType: opts?.mimeType ?? "text/plain",
      });
      blobs.push(saved.blob);
      blobId = saved.blob.blob_id;
      preview = spillSummary(new TextSource(safe), saved.blob.blob_id, saved.blob.sha256,{maxWireBytes:5000,serialize:v=>JSON.stringify(v)});
      truncated = true;
    }

    return {
      id: step.id,
      op: step.op,
      workspace: step.workspace,
      status: opts?.status ?? "succeeded",
      duration_ms: Date.now() - start,
      timing_ms: {total:Date.now()-start},
      exit_code: opts?.exitCode,
      output: preview,
      truncated,
      blob_id: blobId,
      blobs: blobs.length > 0 ? blobs : undefined,
      error: opts?.error ? this.redactor.redactText(opts.error) : undefined,
    };
  }

  private async runDirList(step: GwwStep, baseDir: string, start: number): Promise<GwwStepResult> {
    const rel = typeof step.params.path === "string" && step.params.path.trim() ? step.params.path : ".";
    const resolved = this.policy.resolveSafePath(baseDir, rel);
    const entries = fs.readdirSync(resolved, { withFileTypes: true }).slice(0, this.config.policy.f_drive_max_glob_entries);
    return this.ok(step, start, {
      path: resolved,
      entries: entries
        .filter((e) => !this.policy.isSensitivePath(path.win32.join(resolved, e.name)))
        .map((e) => ({
          name: e.name,
          kind: e.isDirectory() ? "dir" : e.isFile() ? "file" : "other",
        })),
    });
  }

  private async runFReadOp(requestId: string, step: GwwStep, start: number): Promise<GwwStepResult> {
    const fRoot = this.config.policy.f_drive_root;
    if (step.op === "fs.list") {
      return await this.runDirList(step, fRoot, start);
    }


    if (step.op === "fs.tree" || step.op === "fs.glob") {
      const startRel = typeof step.params.path === "string" && step.params.path.trim() ? step.params.path : ".";
      const resolved = this.policy.resolveSafePath(fRoot, startRel);
      const maxDepth = Math.min(
        this.config.policy.f_drive_max_glob_depth,
        typeof step.params.max_depth === "number" ? step.params.max_depth : 2,
      );
      const maxEntries = this.config.policy.f_drive_max_glob_entries;
      const pattern = typeof step.params.pattern === "string" ? new RegExp(step.params.pattern, "i") : null;
      const results: string[] = [];

      const walk = (dir: string, depth: number) => {
        if (depth > maxDepth || results.length >= maxEntries) return;
        let items: fs.Dirent[];
        try {
          items = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const it of items) {
          if (results.length >= maxEntries) break;
          const full = path.win32.join(dir, it.name);
          if (this.policy.isSensitivePath(full)) continue;
          if (!pattern || pattern.test(full)) {
            results.push(it.isDirectory() ? `${full}\\` : full);
          }
          if (it.isDirectory() && depth < maxDepth) {
            walk(full, depth + 1);
          }
        }
      };
      walk(resolved, 0);
      return this.ok(step, start, { root: resolved, entries: results, truncated: results.length >= maxEntries });
    }


    return this.fail(step, start, "rejected", `Unsupported f-read op: ${step.op}`);
  }

  private async runWorkspaceStatus(
    step: GwwStep,
    ws: GwwWorkspaceView,
    timeoutMs: number,
    signal: AbortSignal,
    start: number,
  ): Promise<GwwStepResult> {
    const exists = fs.existsSync(ws.path);
    let gitBranch: string | null = null;
    let gitDirtyCount: number | null = null;
    if (exists && fs.existsSync(path.win32.join(ws.path, ".git"))) {
      try {
        const res = await runProcessKillable({
          command: "git",
          args: ["status", "--porcelain=v1", "-b"],
          cwd: ws.path,
          timeoutMs: Math.min(timeoutMs, 10_000),
          signal,
        });
        if (res.exitCode === 0) {
          const lines = res.stdout.trim().split(/\r?\n/).filter(Boolean);
          gitBranch = (lines[0] ?? "").replace(/^##\s*/, "");
          gitDirtyCount = Math.max(0, lines.length - 1);
        }
      } catch {}
    }
    return this.ok(step, start, {
      workspace_id: ws.workspace_id,
      path: ws.path,
      exists,
      mode: ws.mode,
      allow_exec: ws.allow_exec,
      git_branch: gitBranch,
      git_dirty_count: gitDirtyCount,
    });
  }

  private cwd(ws: GwwWorkspaceView, candidate: unknown): string {
    if (candidate !== undefined && (typeof candidate !== "string" || path.win32.isAbsolute(candidate) || /^[A-Za-z]:/.test(candidate))) throw Error("INVALID_ARGUMENT: cwd must be relative");
    const resolved = this.policy.resolveSafePath(ws.path, String(candidate ?? "."));
    if (!fs.statSync(resolved).isDirectory()) throw Error("INVALID_ARGUMENT: cwd must be a directory");
    return resolved;
  }

  private async runGitOp(
    requestId: string,
    step: GwwStep,
    ws: GwwWorkspaceView,
    timeoutMs: number,
    signal: AbortSignal,
    start: number,
  ): Promise<GwwStepResult> {
    let args: string[];
    if (step.op === "git.status") {
      args = ["status", "--short", "--branch"];
    } else if (step.op === "git.diff") {
      args = ["diff","--no-ext-diff","--no-textconv", ...(step.params.staged ? ["--staged"] : []), ...(step.params.full_index===true?["--full-index"]:[])];
      for(const ref of [step.params.base_ref,step.params.commit]){
        if(ref===undefined)continue;
        if(typeof ref!=="string"||!/^[a-zA-Z0-9_][a-zA-Z0-9_./~^@{}+-]*$/.test(ref))throw Error("INVALID_ARGUMENT: invalid Git ref");
        args.push(ref);
      }
      if (typeof step.params.path === "string" && step.params.path.trim()) {
        args.push("--", step.params.path.trim());
      }
    } else if (step.op === "git.log") {
      const limit = integer(step.params.limit,10,1,100,"limit");
      args = ["log", `-n`, String(limit), "--oneline", "--decorate"];
    } else {
      args = Array.isArray(step.params.args) ? step.params.args.map(String) : [];
      if (args.length === 0) return this.fail(step, start, "failed", "git.command requires non-empty params.args");
      if (args[0] === "push" && step.params.allow_push !== true) {
        return this.fail(step, start, "rejected", "git push is blocked by default local policy");
      }
    }

    const res = await runProcessKillable({
      command: "git",
      args: step.op === "git.command" ? args : ["--no-optional-locks", ...args],
      cwd: this.cwd(ws,step.params.cwd),
      timeoutMs,
      signal,
    });
    const combined = [res.stdout, res.stderr ? `\n[stderr]\n${res.stderr}` : ""].join("");
    const status = res.aborted ? "cancelled" : res.timedOut ? "timeout" : res.exitCode === 0 ? "succeeded" : "failed";
    return this.packageTextResult(requestId, step, start, combined || "(empty output)", {
      exitCode: res.exitCode,
      status,
      error: status === "timeout" ? `git timed out after ${timeoutMs}ms` : undefined,
    });
  }

  private async runBuildOp(
    requestId: string,
    step: GwwStep,
    ws: GwwWorkspaceView,
    timeoutMs: number,
    signal: AbortSignal,
    start: number,
  ): Promise<GwwStepResult> {
    const args = Array.isArray(step.params.args) ? step.params.args.map(String) : [];
    const cwd = this.cwd(ws, step.params.cwd);
    const isGradle = step.op === "build.gradle";
    const exe = isGradle
      ? (process.platform === "win32" ? (process.env.ComSpec ?? "cmd.exe") : path.join(cwd, "gradlew"))
      : (fs.existsSync(this.config.tools.dotnet_path) ? this.config.tools.dotnet_path : "dotnet");
    const finalArgs = isGradle
      ? (process.platform === "win32" ? ["/d", "/c", path.join(cwd, "gradlew.bat"), ...(args.length > 0 ? args : ["assembleDebug"])] : (args.length > 0 ? args : ["assembleDebug"]))
      : (args.length > 0 ? args : ["build"]);

    const job = this.runtime.launchProcess(ws.workspace_id, exe, finalArgs, cwd, timeoutMs, signal);
    if (step.params.run_in_background === true) return this.packageJob(requestId, step, start, job);
    const waitMs = integer(step.wait_seconds, this.config.worker.inline_wait_seconds, 1, this.config.worker.max_step_timeout_seconds, "wait_seconds") * 1000;
    return this.packageJob(requestId, step, start, await this.runtime.wait(job.job_id, ws.workspace_id, waitMs, signal));
  }

  private async runAdbProbe(
    step: GwwStep,
    timeoutMs: number,
    signal: AbortSignal,
    start: number,
  ): Promise<GwwStepResult> {
    const adb = this.config.tools.adb_path;
    if (!fs.existsSync(adb)) {
      return this.fail(step, start, "failed", `ADB executable not found at ${adb}`);
    }
    const res = await runProcessKillable({
      command: adb,
      args: ["devices", "-l"],
      cwd: path.win32.dirname(adb),
      timeoutMs: Math.min(timeoutMs, 15_000),
      signal,
    });
    const devices = res.stdout
      .split(/\r?\n/)
      .slice(1)
      .map((l) => l.trim())
      .filter(Boolean);
    return this.ok(step, start, { adb_path: adb, devices, raw: res.stdout.trim() }, { exit_code: res.exitCode });
  }

  private async runAdbCommand(
    requestId: string,
    step: GwwStep,
    timeoutMs: number,
    signal: AbortSignal,
    start: number,
  ): Promise<GwwStepResult> {
    const adb = this.config.tools.adb_path;
    const rawArgs = Array.isArray(step.params.args) ? step.params.args.map(String) : [];
    if (rawArgs.length === 0) return this.fail(step, start, "failed", "adb.command requires non-empty params.args");
    const args = typeof step.params.serial === "string" && step.params.serial.trim()
      ? ["-s", step.params.serial.trim(), ...rawArgs]
      : rawArgs;
    const res = await runProcessKillable({
      command: adb,
      args,
      cwd: path.win32.dirname(adb),
      timeoutMs,
      signal,
    });
    const combined = [res.stdout, res.stderr ? `\n[stderr]\n${res.stderr}` : ""].join("");
    const status = res.aborted ? "cancelled" : res.timedOut ? "timeout" : res.exitCode === 0 ? "succeeded" : "failed";
    return this.packageTextResult(requestId, step, start, combined || "(empty adb output)", {
      exitCode: res.exitCode,
      status,
    });
  }

  private async runScript(requestId: string, step: GwwStep, ws: GwwWorkspaceView, timeoutMs: number, signal: AbortSignal, start: number) {
    const job = this.runtime.launch(step.op === "script.bash" ? "bash" : "python",ws.workspace_id,step.params,timeoutMs,signal);
    if (step.params.run_in_background === true) return this.packageJob(requestId,step,start,job);
    const waitMs = integer(step.wait_seconds,this.config.worker.inline_wait_seconds,1,this.config.worker.max_step_timeout_seconds,"wait_seconds") * 1000;
    return this.packageJob(requestId,step,start,await this.runtime.wait(job.job_id,ws.workspace_id,waitMs,signal));
  }

  packageJob(requestId: string,step: GwwStep,start: number,job: JobView): GwwStepResult {
    const state = job.state;
    const status = step.op === "job.status" || step.op === "job.cancel" || state === "succeeded" ? "succeeded" :
      state === "running" ? (step.op.startsWith("script.") || step.op.startsWith("build.") ? "promoted" : "succeeded") : state === "interrupted" ? "failed" : state;
    const {output,stderr,...meta} = job;
    const explicitTail = step.op === "job.status" && step.params.tail_lines !== undefined;
    const truncatedInMem = !explicitTail && this.runtime.hasTruncatedOutput(job.job_id);
    if (truncatedInMem || Buffer.byteLength(output) > this.config.blobs.inline_step_max_chars) {
      const fullText = (!explicitTail ? this.runtime.readFullOutput(job.job_id) : null) ?? output;
      const packed = this.packageTextResult(requestId,step,start,fullText,{status,exitCode:job.exit_code,error:status === "failed" ? `Exited with code ${job.exit_code}` : undefined});
      return {...packed,job_id:job.job_id};
    }
    return {...this.ok(step,start,{...meta,output:this.redactor.redactText(output),stderr:this.redactor.redactText(stderr)},{exit_code:job.exit_code}),status,job_id:job.job_id,
      ...(status === "failed" ? {error: `Exited with code ${job.exit_code}`} : {})};
  }

  prepareWireResponse(response:GwwResponse, route:{channelId?:string;channelName?:string;threadTs?:string}={}):GwwResponse {
    const imageKeys=new Set<string>();
    const placeholders=this.config.slack.upload_blobs_to_slack?response.blobs.filter(b=>{
      const key=b.step_id+":"+b.sha256;
      if(imageKeys.has(key)||b.encoding!=="binary"||!["image/png","image/jpeg"].includes(b.mime_type))return false;
      imageKeys.add(key);return true;
    }).map(b=>({file_id:"F"+"0".repeat(31),filename:path.basename(b.file_path),
      mime_type:b.mime_type,size_bytes:b.size_bytes,sha256:b.sha256,step_id:b.step_id})):[];
    const plannedResponse=placeholders.length?{...response,slack_files:placeholders}:response;
    // Keep original step object identity for the read-plan WeakMap.
    const packed=formatSlackResponseBlocks(plannedResponse,{
      ...route,maxWireBytes:this.config.slack.max_wire_bytes,
      materializeBlob:({requestId,stepId,text,mimeType})=>this.blobStore.saveText({requestId,stepId,text,mimeType}).blob,
    }).response;
    if(placeholders.length)delete packed.slack_files; // actual file IDs are added by the Outbox
    this.recordFinalReads(packed);
    return packed;
  }

  private planned(step:GwwStep,start:number,plan:ReadPlan):GwwStepResult {
    return attachReadPlan(this.ok(step,start,undefined),plan,this.config.slack.max_wire_bytes);
  }
  private evidenceKey(workspace:string,resolved:string):string {
    return workspace+"|"+path.win32.normalize(resolved).toLowerCase();
  }
  private rememberRead(step:Pick<GwwStepResult,"workspace">,resolved:string,hash:string):void {
    if (!step.workspace || step.workspace==="f-read") return;
    const key=this.evidenceKey(step.workspace,resolved);
    this.readEvidence.delete(key);
    this.readEvidence.set(key,hash);
    if(this.readEvidence.size>2048)this.readEvidence.delete(this.readEvidence.keys().next().value!);
  }
  private async modifyNative(kind: "write" | "edit" | "multi_edit", ws: GwwWorkspaceView, params: Record<string,unknown>) {
    const target = this.policy.resolveSafePath(ws.path,String(params.path ?? params.file_path ?? ""));
    const key = this.evidenceKey(ws.workspace_id,target);
    const result = await this.runtime.modify(kind,ws.workspace_id,params,this.readEvidence.get(key));
    this.readEvidence.delete(key);
    return result;
  }

  private async runPngChannel(requestId:string,step:GwwStep,baseDir:string|undefined,start:number,signal:AbortSignal,releaseSnapshot?:()=>void):Promise<GwwStepResult>{
    const mode=step.op==="context.render_png"?"context_sheet":"bundle";
    const limit=mode==="bundle"?MAX_BUNDLE_BYTES:MAX_CONTEXT_BYTES;
    const entries:BundleEntry[]=[];
    let bytes=0;
    const append=(entry:BundleEntry)=>{
      bytes+=entry.data.length;if(bytes>limit)throw new Error("PNG bundle input exceeds byte limit");
      entries.push(entry);
    };
    const appendFile=async(p:unknown)=>{
      if(!baseDir)throw new Error("Resolved workspace missing");
      if(typeof p!=="string"||!p)throw new Error("PNG bundle requires explicit file paths");
      const resolved=this.policy.resolveSafePath(baseDir,p);
      if(this.policy.isSensitivePath(resolved))throw new Error("Access blocked by sensitive-path policy");
      const name=path.win32.relative(fs.realpathSync(baseDir),resolved).replace(/\\/g,"/");
      if(this.redactor.redactSecretsLossless(name)!==name)throw new Error("Entry path contains a protected value");
      const stat=fs.statSync(resolved);
      if(!stat.isFile()||stat.size>limit-bytes)throw new Error("PNG bundle requires bounded regular text files");
      const v=await this.fileSnapshot(resolved);
      if(v.kind!=="text")throw new Error("PNG bundle requires UTF-8 text input: "+name);
      append({path:name,data:Buffer.from(v.source.bytes),file_sha256:v.file_sha256,redacted:v.redacted});
    };
    if(step.op==="blob.export_png"){
      const rawIds=Array.isArray(step.params.blob_ids)?step.params.blob_ids:step.params.blob_id!==undefined?[step.params.blob_id]:[];
      if(rawIds.length<1||rawIds.length>20)throw new Error("blob.export_png requires blob_id or 1..20 blob_ids");
      for(const rawId of rawIds){
        const id=String(rawId??"").trim();
        if(!id||!/^[A-Za-z0-9_.-]{1,128}$/.test(id))throw new Error("Invalid blob_id: "+id);
        const {row,source}=this.blobStore.loadTextSource(id);
        const rawText=source.decode(0,source.totalBytes);
        const safeText=this.redactor.redactSecretsLossless(rawText);
        const data=safeText===rawText?Buffer.from(source.bytes):Buffer.from(safeText,"utf8");
        append({path:`${id}.txt`,data,file_sha256:row.sha256,redacted:safeText!==rawText});
      }
    }else if(mode==="bundle"){
      const files=step.params.files;
      if(!Array.isArray(files)||files.length<1||files.length>20)throw new Error("fs.bundle_png requires 1..20 explicit files");
      for(const item of files)await appendFile(typeof item==="string"?item:(item&&typeof item==="object"?(item as Record<string,unknown>).path:undefined));
    }else{
      const text=step.params.text,p=step.params.path;
      if((typeof text==="string")===(typeof p==="string"))throw new Error("context.render_png requires exactly one of text or path");
      if(typeof p==="string")await appendFile(p);
      else{
        const raw=Buffer.from(text as string,"utf8");
        if(raw.length>limit)throw new Error("Context exceeds byte limit");
        const safe=this.redactor.redactSecretsLossless(text as string);
        append({path:"context.md",data:Buffer.from(safe,"utf8"),file_sha256:sha256Hex(raw),redacted:safe!==text});
      }
    }
    releaseSnapshot?.();
    const digest=sha256Hex(Buffer.concat(entries.map(e=>e.data)));
    const itemLabel=step.op==="blob.export_png"?"blobs":"files";
    const leadLabel=step.op==="blob.export_png"?"Blob: ":"File: ";
    const coverLines=[entries.length+" "+itemLabel+" | "+bytes+" B","PAYLOAD SHA256:",digest.slice(0,32),digest.slice(32),leadLabel+path.win32.basename(entries[0]!.path)+(entries.length>1?" +"+(entries.length-1):"")];
    const covers=mode==="bundle"?[createSyntheticTestPng(256,96)]:await renderPngPages({mode,cover_lines:coverLines,digest:digest.slice(0,16),text:mode==="context_sheet"?entries[0]!.data.toString("utf8"):undefined},signal);
    if(signal.aborted)throw new Error("PNG render cancelled");
    const results=await Promise.all(covers.map((cover,i)=>encodePngBundleAsync({mode,cover,entries,page_index:i+1,page_count:covers.length})));
    const blobs=results.map(r=>this.blobStore.saveBinary({requestId,stepId:step.id,data:r.png,mimeType:"image/png"}));
    const items=results[0]!.manifest.entries;
    const inline=Buffer.byteLength(JSON.stringify(items),"utf8")<=2300?items:undefined;
    const decoderPython=[
      'import struct,zlib,json,hashlib',
      'b=open("bundle.png","rb").read(); i=8',
      'while b[i+4:i+8]!=b"gWWd": i+=12+struct.unpack_from(">I",b,i)[0]',
      'v=zlib.decompress(b[i+8:i+8+struct.unpack_from(">I",b,i)[0]]); n=int.from_bytes(v[:4],"big"); m=json.loads(v[4:4+n]); d=v[4+n:]',
      'for e in m["entries"]: x=d[e["offset"]:e["offset"]+e["size_bytes"]]; assert hashlib.sha256(x).hexdigest()==e["sha256"]; print(e["path"],len(x))'
    ].join("\n");
    return this.ok(step,start,{kind:"png_bundle",mode,entry_count:items.length,total_bytes:bytes,payload_sha256:digest,redacted:items.some(e=>e.redacted),page_count:results.length,entries:inline,manifest_in_png:true,pages:results.map((r,i)=>({page_index:i+1,blob_id:blobs[i]!.blob_id,manifest_sha256:r.manifest_sha256})),decoder_python:decoderPython},{blob_id:blobs[0]!.blob_id,blobs});
  }

  private fileSnapshot(resolved:string):Promise<FileSnapshot> {
    return microRetry(()=>this.fileCache.read(resolved,this.redactor.sourceRevision,t=>this.redactor.redactSecretsLossless(t)));
  }
  private hashMatch(value:unknown,current:string){
    if(value===undefined)return false;
    if(typeof value!=="string"||!/^[0-9a-f]{64}$/i.test(value))throw Error("INVALID_ARGUMENT: if_sha256 must be a SHA-256");
    return current===value.toLowerCase();
  }
  private snapshotMeta(v:FileSnapshot):Record<string,unknown> {
    const {kind,encoding,redacted,file_sha256,size_bytes}=v;
    return {kind,encoding,redacted,file_sha256,size_bytes,
      ...(v.kind==="text"?(redacted?{view_sha256:v.view_sha256}:{}):{hint:v.hint})};
  }
  private recordFinalReads(response:GwwResponse):void {
    for(const step of response.steps){
      if(step.status!=="succeeded"||!step.workspace||step.workspace==="f-read")continue;
      const ws=this.db.getWorkspace(step.workspace);
      if(!ws)continue;
      const v=step.output as Record<string,unknown>|undefined;
      if(!v||typeof v!=="object")continue;
      const rows=step.op==="fs.read"?[v]:step.op==="fs.read_many"&&Array.isArray(v.files)?v.files.filter(f=>f.status==="ok"):[];
      for(const row of rows){
        if(row.kind!=="text"||typeof row.path!=="string"||typeof row.file_sha256!=="string")continue;
        try{this.rememberRead(step,this.policy.resolveSafePath(ws.path,row.path),row.file_sha256);}catch{/* file changed or removed after snapshot */}
      }
    }
  }
  private async runReadPage(requestId:string,step:GwwStep,baseDir:string,start:number):Promise<GwwStepResult> {
    const rawPath=String(step.params.path ?? step.params.file_path ?? "");
    if(!rawPath) return this.fail(step,start,"failed","fs.read requires params.path");
    const resolved=this.policy.resolveSafePath(baseDir,rawPath);
    const mime=IMAGE_EXTENSIONS[path.win32.extname(resolved).toLowerCase()];
    if(mime){
      const blob=this.blobStore.saveBinary({requestId,stepId:step.id,data:fs.readFileSync(resolved),mimeType:mime});
      return this.ok(step,start,{kind:"binary_image_blob",path:resolved,...blob},{blob_id:blob.blob_id,blobs:[blob]});
    }
    const v=await this.fileSnapshot(resolved),meta=this.snapshotMeta(v);
    if(this.hashMatch(step.params.if_sha256,v.file_sha256))return this.ok(step,start,{path:rawPath,status:"not_modified",...meta});
    if(v.kind!=="text")return {...this.ok(step,start,{path:rawPath,...meta}),spillable:false};
    return this.planned(step,start,textReadPlan(v.source,step.params as SliceOptions,{path:rawPath,...meta}));
  }
  private async runReadMany(_requestId:string,step:GwwStep,baseDir:string,start:number):Promise<GwwStepResult> {
    const files=Array.isArray(step.params.files)?step.params.files:[];
    if(!files.length||files.length>20)return this.fail(step,start,"failed","fs.read_many requires 1..20 files");
    const inputs:ReadManyInput[]=[];
    const metadata=new Map<string,Record<string,unknown>>();
    const errors:Record<string,unknown>[]=[];
    for(const entry of files){
      const spec=typeof entry==="string"?{path:entry}:entry as Record<string,unknown>;
      const p=String(spec.path??"");
      try{
        if(!p)throw new Error("path required");
        const resolved=this.policy.resolveSafePath(baseDir,p);
        const v=await this.fileSnapshot(resolved),meta=this.snapshotMeta(v);
        if(this.hashMatch(spec.if_sha256??step.params.if_sha256,v.file_sha256)){errors.push({path:p,status:"not_modified",...meta});continue;}
        if(v.kind!=="text"){errors.push({path:p,status:v.kind,...meta});continue;}
        metadata.set(p,meta);
        inputs.push({path:p,source:v.source,options:spec as SliceOptions});
      }catch(err){errors.push({path:p,status:"error",error:this.redactor.redactText(String(err))});}
    }
    return this.planned(step,start,manyReadPlan(inputs,errors,metadata));
  }

  private async runGrepContext(_requestId:string,step:GwwStep,baseDir:string,start:number,signal:AbortSignal):Promise<GwwStepResult> {
    const pattern=String(step.params.pattern??"");
    if(!pattern)return this.fail(step,start,"failed","grep requires params.pattern");
    const resolved=this.policy.resolveSafePath(baseDir,String(step.params.path??"."));
    const regex=new RegExp(pattern,step.params.ignore_case===false?"":"i");
    const context=step.op==="fs.grep"?0:integer(step.params.context_lines,2,0,10,"context_lines");
    const limit=integer(step.params.max_matches??step.params.limit,30,1,100,"max_matches");
    const ext=typeof step.params.ext==="string"?step.params.ext.toLowerCase():"";
    const glob=typeof step.params.glob==="string"?step.params.glob:"";
    const normalize=(v:string)=>v.replace(/\\/g,"/").toLowerCase();
    const fileName=(f:string)=>path.relative(baseDir,f).replace(/\\/g,"/")||f;
    const compare=(a:string,b:string)=>a<b?-1:a>b?1:0;
    const from=normalize(String(step.params.start_path??""));
    const fromLine=integer(step.params.start_line,1,1,Number.MAX_SAFE_INTEGER,"start_line");
    const hits:Record<string,unknown>[]=[];
    const skip=new Set([".git","node_modules","dist","build",".gradle","bin","obj"]);
    const files:string[]=[];
    let walked=0;
    const walk=async(d:string,depth:number)=>{
      if(depth>8)return;
      let entries:fs.Dirent[];
      try{entries=await fs.promises.readdir(d,{withFileTypes:true});}catch{return;}
      for(const e of entries){
        if (++walked % 64 === 0) {signal.throwIfAborted(); await setImmediate();}
        if(e.isDirectory()&&skip.has(e.name.toLowerCase()))continue;
        const f=path.join(d,e.name);
        if(this.policy.isSensitivePath(f))continue;
        if(e.isFile())files.push(f);else if(e.isDirectory())await walk(f,depth+1);
      }
    };
    if(fs.statSync(resolved).isFile())files.push(resolved);else await walk(resolved,0);
    files.sort((a,b)=>compare(normalize(fileName(a)),normalize(fileName(b))));
    const clip=(v:string,n:number,match?:RegExpExecArray)=>{
      const chars=Array.from(v.replace(/\r?\n$/,""));
      if(chars.length<=n)return chars.join("");
      const pos=match?Array.from(v.slice(0,match.index)).length:0;
      const width=match?Array.from(match[0]).length:0;
      const start=Math.max(0,Math.min(chars.length-n,pos-Math.max(0,Math.floor((n-width)/2))));
      return (start?"...":"")+chars.slice(start,start+n).join("")+(start+n<chars.length?"...":"");
    };
    for(const f of files){
      if (++walked % 16 === 0) {signal.throwIfAborted(); await setImmediate();}
      if(hits.length>limit)break;
      const file=fileName(f),key=normalize(file);
      if(from&&compare(key,from)<0)continue;
      if(ext&&!f.toLowerCase().endsWith(ext))continue;
      if(glob&&!path.matchesGlob(file,glob)&&!path.matchesGlob(path.basename(f),glob))continue;
      try{
        const safe=this.policy.resolveSafePath(baseDir,f);
        if(fs.statSync(safe).size>16*1024*1024)continue;
        const view=await this.fileSnapshot(safe);
        if(view.kind!=="text")continue;
        const source=view.source;
        for(let i=from&&key===from?fromLine:1;i<=source.totalLines&&hits.length<=limit;i++){
          const line=source.decode(source.lineStart(i),source.lineStart(i+1));
          const match=regex.exec(line);
          if(!match)continue;
          if(step.op==="fs.grep"){hits.push({file,line:i,text:clip(line,120,match)});continue;}
          const lo=Math.max(1,i-context),hi=Math.min(source.totalLines,i+context);
          const width=Math.min(120,Math.max(24,Math.floor(720/(hi-lo+1))));
          const snippet=Array.from({length:hi-lo+1},(_,k)=>{
            const n=lo+k;
            return n+" | "+clip(source.decode(source.lineStart(n),source.lineStart(n+1)),n===i?120:width,n===i?match:undefined);
          }).join("\n");
          hits.push({file,line:i,snippet});
        }
      }catch{}
    }
    return this.planned(step,start,searchReadPlan({root:resolved,pattern},step.op==="fs.grep"?"matches":"hits",hits,hits.length>limit,limit));
  }

  private async runEditVerify(
    requestId: string,
    step: GwwStep,
    ws: GwwWorkspaceView,
    timeoutMs: number,
    signal: AbortSignal,
    start: number,
  ): Promise<GwwStepResult> {
    const edit = await this.modifyNative(Array.isArray(step.params.edits) ? "multi_edit" : "edit",ws,step.params);
    let diffStat = "";
    if (fs.existsSync(path.win32.join(ws.path, ".git"))) {
      const diff = await runProcessKillable({
        command: "git",
        args: ["diff", "--stat", "--", String(step.params.path ?? ".")],
        cwd: ws.path,
        timeoutMs: 10_000,
        signal,
      }).catch(() => null);
      if (diff) diffStat = diff.stdout.trim();
    }

    let verifyOutput: unknown = null;
    let verifyOk = true;
    if (typeof step.params.verify_command === "string" && step.params.verify_command.trim()) {
      const vStep: GwwStep = {
        id: `${step.id}_verify`,
        op: "script.bash",
        workspace: ws.workspace_id,
        params: { command: step.params.verify_command },
        wait_seconds: step.wait_seconds ?? 30,
      };
      const vRes = await this.runScript(requestId, vStep, ws, timeoutMs, signal, Date.now());
      verifyOutput = vRes.output ?? vRes.error;
      verifyOk = vRes.status === "succeeded";
    }

    return {...this.ok(step,start,{edit,diff_stat:diffStat,verify_ok:verifyOk,verify_output:verifyOutput}),status:verifyOk ? "succeeded" : "failed"};
  }
}

export async function runExecFileQuick(cmd: string, args: string[], cwd?: string): Promise<string> {
  const { stdout } = await execFileAsync(cmd, args, { cwd, windowsHide: true, timeout: 15_000 });
  return stdout;
}
