import { windowsJobExecutable } from "./windows-job.js";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, execFileSync, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import type { StateDb } from "./state-db.js";
import type { PolicyEngine } from "./policy.js";

type JobState = "running" | "succeeded" | "failed" | "timeout" | "cancelled" | "interrupted";
type Cleanup = "not_needed" | "terminated" | "failed";
type Job = {
  id: string; workspace: string; child: ChildProcessByStdio<null, Readable, Readable>; log: string;
  state: JobState; code: number | null; complete: boolean; cleanup: Cleanup;
  stderr: string; output: string; bytesWritten: number; completion: Promise<void>; cancel: () => Promise<void>;
};
export type JobView = ReturnType<NativeRuntime["view"]>;

const SCAN_SKIP_DIRS = new Set([".git", "node_modules", ".venv", "venv", "__pycache__", "dist", "build", ".gradle", "bin", "obj"]);
const MAX_RETAINED_FINISHED_JOBS = 64;
const MAX_FULL_LOG_BYTES = 16 * 1024 * 1024;

const hash = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");
const tail = (s: string) => s.length > 131072 ? s.slice(-131072) : s;
const invalid = (s: string): never => { throw new Error("INVALID_ARGUMENT: " + s); };
export function integer(value: unknown, fallback: number, min: number, max: number, key: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) return invalid(`${key} must be an integer in [${min}, ${max}]`);
  return value;
}
function required(v: unknown, key: string): string {
  if (typeof v !== "string" || v.length === 0) return invalid(key + " is required");
  return v;
}
export function textStyle(body: string) {
  const pairs = body.includes("\r\n");
  if (/(?<!\r)\n/.test(body) && pairs || /\r(?!\n)/.test(body)) throw Error("MIXED_EOL");
  return { bom: body.startsWith("\uFEFF"), eol: pairs ? "\r\n" : "\n" };
}
export async function microRetry<T>(operation: () => T | Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await operation(); }
    catch (err) {
      if (i === 3 || !["EPERM", "EBUSY", "GWW_READ_CHANGED"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
      await delay([20, 50, 100][i]!);
    }
  }
}
function current(p: string): Buffer | undefined {
  try { return fs.readFileSync(p); }
  catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw err; }
}
export async function writeChecked(p: string, data: Buffer, before: Buffer | undefined, resolveAgain: () => string) {
  await fs.promises.mkdir(path.dirname(p), { recursive: true });
  const tmp = path.join(path.dirname(p), ".gww-" + crypto.randomUUID() + ".tmp");
  try {
    const fd = await fs.promises.open(tmp, "wx", before === undefined ? 0o666 : fs.statSync(p).mode);
    try { await fd.writeFile(data); await fd.sync(); } finally { await fd.close(); }
    await microRetry(() => {
      if (resolveAgain() !== p) throw Error("STALE_FILE_PATH");
      const live = current(p);
      if (before === undefined ? live !== undefined : !live?.equals(before)) throw Error("STALE_FILE_HASH: file changed before atomic replacement");
      fs.renameSync(tmp, p);
    });
  } finally { await fs.promises.rm(tmp, { force: true }); }
}

function bashExecutable() {
  if (process.env.GWW_BASH_PATH) return process.env.GWW_BASH_PATH;
  if (process.platform !== "win32") return "bash";
  let gitPaths: string[] = [];
  try { gitPaths = execFileSync("where.exe", ["git.exe"], { encoding: "utf8", timeout: 2000, windowsHide: true }).trim().split(/\r?\n/); } catch {}
  const roots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs")];
  const paths = gitPaths.flatMap(p => [path.join(path.dirname(p), "bash.exe"), path.join(path.dirname(p), "..", "bin", "bash.exe")])
    .concat(roots.filter((v): v is string => !!v).map(p => path.join(p, "Git", "bin", "bash.exe")));
  const found = paths.find(p => !/\\(?:system32|windowsapps)\\/i.test(p) && fs.existsSync(p));
  if (!found) throw Error("Git Bash not found; set GWW_BASH_PATH");
  return found;
}
async function killTree(pid: number | undefined): Promise<Cleanup> {
  if (!pid) return "not_needed";
  if (process.platform !== "win32") {
    try { process.kill(-pid, "SIGKILL"); return "terminated"; }
    catch (err) { return (err as NodeJS.ErrnoException).code === "ESRCH" ? "not_needed" : "failed"; }
  }
  return await new Promise(resolve => {
    const killer = spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 3000 });
    killer.once("error", () => resolve("failed"));
    killer.once("close", code => resolve(code === 0 ? "terminated" : "failed"));
  });
}

function pythonExecutable(configured?: string): string {
  const usable = (p: string) => {
    if (/(?:^|[\\\\/])WindowsApps(?:[\\\\/]|$)/i.test(p)) return false;
    try {
      fs.accessSync(p, process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
      return fs.statSync(p).isFile();
    } catch { return false; }
  };
  const explicit = process.env.GWW_PYTHON_PATH ?? configured;
  if (explicit !== undefined) {
    const resolved = path.resolve(explicit);
    if (!explicit || !usable(resolved)) throw Error("Invalid Python path in " + (process.env.GWW_PYTHON_PATH !== undefined ? "GWW_PYTHON_PATH" : "tools.python_path") + ": " + explicit);
    return resolved;
  }
  const names = process.platform === "win32" ? ["python.exe", "python3.exe"] : ["python3", "python"];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      const p = path.join(dir.replace(/^"|"$/g, ""), name);
      if (usable(p)) return p;
    }
  }
  if (process.platform === "win32") {
    const scan = (base: string, match: RegExp, suffixes: string[]) => {
      try {
        for (const name of fs.readdirSync(base).sort((a,b)=>b.localeCompare(a,undefined,{numeric:true})).filter(n=>match.test(n))) {
          for (const suffix of suffixes) {
            const p = path.join(base,name,suffix);
            if (usable(p)) return p;
          }
        }
      } catch {}
      return undefined;
    };
    const found = scan((process.env.SystemDrive ?? "C:") + "\\", /^Python/i, ["PCbuild/amd64/python.exe","python.exe"]) ??
      (process.env.LOCALAPPDATA && scan(path.join(process.env.LOCALAPPDATA,"Programs","Python"), /^Python/i, ["python.exe"]));
    if (found) return found;
  }
  throw Error("Python interpreter not found; configure tools.python_path or GWW_PYTHON_PATH");
}

export class NativeRuntime {
  private readonly jobs = new Map<string, Job>();
  private readonly listeners = new Set<(job: JobView) => void>();
  private readonly dir: string;
  private readonly supervisor?: string;
  get supervisorPath() { return this.supervisor; }
  constructor(private readonly opts: { db: StateDb; policy: PolicyEngine; stateDir: string; pythonPath?: string }) {
    this.dir = path.join(opts.stateDir, "jobs");
    fs.mkdirSync(this.dir, { recursive: true });
    if (process.platform === "win32") this.supervisor = windowsJobExecutable(this.dir);
  }

  onJobComplete(handler: (job: JobView) => void): () => void {
    this.listeners.add(handler);
    return () => this.listeners.delete(handler);
  }
  view(j: Job, tailLines?: number) {
    const output = tailLines === undefined ? j.output : j.output.match(/[^\n]*\n|[^\n]+$/g)?.slice(-tailLines).join("") ?? "";
    return { job_id: j.id, workspace_id: j.workspace, state: j.state, exit_code: j.code,
      output, stderr: j.stderr, output_complete: j.complete, cleanup_status: j.cleanup };
  }
  private find(id: unknown, scope: string | undefined) {
    const job = this.jobs.get(required(id, "job_id"));
    if (!job || (scope !== undefined && job.workspace !== scope)) throw Error("Unknown job_id");
    return job;
  }
  list(scope?: string) {
    return [...this.jobs.values()].filter(j => !scope || j.workspace === scope).map(j => {
      const { output: _out, stderr: _err, ...meta } = this.view(j);
      return meta;
    });
  }
  status(id: unknown, scope?: string, lines?: unknown) {
    return this.view(this.find(id, scope), lines === undefined ? undefined : integer(lines, 100, 1, 10000, "tail_lines"));
  }
  hasTruncatedOutput(id: string): boolean {
    const j = this.jobs.get(id);
    return Boolean(j && j.bytesWritten > 131072);
  }
  readFullOutput(id: string, maxBytes = MAX_FULL_LOG_BYTES): string | null {
    const j = this.jobs.get(id);
    if (!j || !fs.existsSync(j.log)) return null;
    try {
      const stat = fs.statSync(j.log);
      if (stat.size === 0) return "";
      if (stat.size <= maxBytes) return fs.readFileSync(j.log, "utf8");
      const fd = fs.openSync(j.log, "r");
      try {
        const headBytes = Math.min(64 * 1024, Math.floor(maxBytes / 4));
        const tailBytes = maxBytes - headBytes;
        const headBuf = Buffer.alloc(headBytes);
        const tailBuf = Buffer.alloc(tailBytes);
        fs.readSync(fd, headBuf, 0, headBytes, 0);
        fs.readSync(fd, tailBuf, 0, tailBytes, stat.size - tailBytes);
        return `${headBuf.toString("utf8")}\n...[omitted ${stat.size - maxBytes} bytes of ${stat.size}B job log]...\n${tailBuf.toString("utf8")}`;
      } finally { fs.closeSync(fd); }
    } catch { return null; }
  }
  private pruneFinishedJobs(maxRetained = MAX_RETAINED_FINISHED_JOBS) {
    const finished = [...this.jobs.values()].filter(j => j.state !== "running");
    const overflow = finished.length - maxRetained;
    for (let i = 0; i < overflow; i++) {
      const victim = finished[i]!;
      this.jobs.delete(victim.id);
      try { fs.rmSync(victim.log, { force: true }); } catch {}
    }
  }
  async wait(id: unknown, scope: string | undefined, ms: number, signal?: AbortSignal) {
    const j = this.find(id, scope);
    const timer = new AbortController();
    const abort = () => timer.abort();
    if (signal?.aborted) abort();
    signal?.addEventListener("abort", abort, { once: true });
    try { await Promise.race([j.completion, delay(ms, undefined, { signal: timer.signal }).catch(() => {})]); }
    finally { timer.abort(); signal?.removeEventListener("abort", abort); }
    return this.view(j);
  }
  async cancel(id: unknown, scope?: string) {
    const j = this.find(id, scope);
    await j.cancel();
    return this.view(j);
  }
  async cancelAllJobs() {
    await Promise.all([...this.jobs.values()].filter(j => j.state === "running").map(j => j.cancel()));
  }

  launch(kind: "bash" | "python", workspace: string, params: Record<string, unknown>, timeoutMs: number, signal: AbortSignal) {
    const ws = this.opts.db.getWorkspace(workspace);
    if (!ws || !ws.allow_exec || ws.mode !== "readwrite") throw Error("Execution forbidden on " + workspace);
    if (params.cwd !== undefined && (typeof params.cwd !== "string" || path.win32.isAbsolute(params.cwd) || /^[A-Za-z]:/.test(params.cwd))) return invalid("cwd must be relative");
    const cwd = this.opts.policy.resolveSafePath(ws.path, String(params.cwd ?? "."));
    if (!fs.statSync(cwd).isDirectory()) return invalid("cwd must be a directory");
    const code = required(kind === "bash" ? params.command : params.code, kind === "bash" ? "command" : "code");
    const exe = kind === "bash" ? bashExecutable() : pythonExecutable(this.opts.pythonPath);
    return this.launchProcess(workspace, exe, ["-c", code], cwd, timeoutMs, signal);
  }

  launchProcess(workspace: string, exe: string, args: string[], cwd: string, timeoutMs: number, signal: AbortSignal) {
    const ws = this.opts.db.getWorkspace(workspace);
    if (!ws || !ws.allow_exec || ws.mode !== "readwrite") throw Error("Execution forbidden on " + workspace);
    const id = crypto.randomUUID();
    const log = path.join(this.dir, id + ".log");
    const writer = fs.createWriteStream(log, { flags: "wx" });
    const cleanupFile = path.join(this.dir, id + ".cleanup");
    const command = this.supervisor ?? exe;
    const argv = this.supervisor ? [cleanupFile, exe, ...args] : args;
    const child = spawn(command, argv, { cwd, windowsHide: true, detached: process.platform !== "win32",
      env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" }, stdio: ["ignore", "pipe", "pipe"] });
    let settle!: () => void;
    const completion = new Promise<void>(resolve => { settle = resolve; });
    let forced: "timeout" | "cancelled" | undefined;
    let finished = false;
    let killing: Promise<Cleanup> | undefined;
    let grace: NodeJS.Timeout | undefined;
    let spawnError = false;
    const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
    const job: Job = { id, workspace, child, log, state: "running", code: null, complete: true,
      cleanup: "not_needed", output: "", stderr: "", bytesWritten: 0, completion, cancel: async () => { await stop("cancelled"); } };
    this.jobs.set(id, job);
    const feed = (kind: "stdout" | "stderr", value: string) => {
      if (!value) return;
      job.bytesWritten += Buffer.byteLength(value, "utf8");
      job.output = tail(job.output + value);
      if (kind === "stderr") job.stderr = tail(job.stderr + value);
      if (!writer.destroyed && !writer.write(value)) {
        child.stdout.pause(); child.stderr.pause();
        writer.once("drain", () => { if (!finished) { child.stdout.resume(); child.stderr.resume(); } });
      }
    };
    writer.on("error", err => {
      job.complete = false; job.stderr = tail(job.stderr + "\n" + err.message);
      child.stdout.resume(); child.stderr.resume();
    });
    const finish = async (incomplete = false) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (grace !== undefined) clearTimeout(grace);
      signal.removeEventListener("abort", abort);
      if (incomplete) {
        job.complete = false;
        killing ??= killTree(child.pid);
        child.stdout.destroy(); child.stderr.destroy();
      }
      if (killing) job.cleanup = await killing;
      if (this.supervisor && fs.existsSync(cleanupFile)) {
        const marker = fs.readFileSync(cleanupFile,"utf8");
        if (marker.startsWith("launch_error:")) {
          spawnError = true;
          job.code = null;
          job.stderr = tail(job.stderr || marker.slice("launch_error:".length));
        } else {
          job.complete = false; job.cleanup = "terminated";
        }
        fs.rmSync(cleanupFile,{force:true});
      }
      for (const kind of ["stdout", "stderr"] as const) feed(kind, decoders[kind].end());
      await new Promise<void>(resolve => {
        if (writer.destroyed) { resolve(); return; }
        writer.once("close", resolve); writer.end();
      });
      job.state = forced ?? (spawnError ? "failed" : job.code === 0 ? "succeeded" : "failed");
      settle();
      for (const listener of this.listeners) listener(this.view(job));
      this.pruneFinishedJobs();
    };
    const stop = async (reason: "timeout" | "cancelled") => {
      if (finished || forced) { await completion; return; }
      forced = reason;
      killing = killTree(child.pid);
      grace ??= globalThis.setTimeout(() => void finish(true), 2000);
      await completion;
    };
    const abort = () => void stop("cancelled");
    const timer = globalThis.setTimeout(() => void stop("timeout"), timeoutMs);
    for (const kind of ["stdout", "stderr"] as const) child[kind].on("data", (bytes: Buffer) => feed(kind, decoders[kind].write(bytes)));
    child.once("error", err => { spawnError = true; feed("stderr", err.message); void finish(); });
    child.once("exit", code => {
      job.code = code;
      clearTimeout(timer);
      grace ??= globalThis.setTimeout(() => void finish(true), 2000);
    });
    child.once("close", code => { job.code ??= code; void finish(); });
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    return this.view(job);
  }

  async modify(kind: "write" | "edit" | "multi_edit", workspace: string, args: Record<string, unknown>, lastRead?: string) {
    const ws = this.opts.db.getWorkspace(workspace);
    if (!ws || ws.mode !== "readwrite") throw Error("Workspace is read-only or not authorized");
    const relative = required(args.path ?? args.file_path, "path");
    const resolve = () => this.opts.policy.resolveSafePath(ws.path, relative);
    const target = resolve();
    const before = await microRetry(() => current(target));
    const original = before?.toString("utf8") ?? "";
    if (before?.includes(0) || (before && !Buffer.from(original).equals(before))) throw Error("Unsupported file encoding");
    const expected = args.expected_sha256 ?? lastRead;
    if (expected !== undefined && (typeof expected !== "string" || !/^[a-f0-9]{64}$/i.test(expected))) return invalid("expected_sha256 must be 64 hexadecimal characters");
    if (expected !== undefined && (!before || expected.toLowerCase() !== hash(before))) throw Error("STALE_FILE_HASH: re-read before edit");
    const style = textStyle(original);
    let updated = style.bom ? original.slice(1) : original;
    if (kind === "write") {
      const input = args.content ?? args.text;
      if (typeof input !== "string") return invalid("content must be a string");
      updated = input;
    } else {
      const edits = kind === "multi_edit" ? args.edits : [args];
      if (!Array.isArray(edits) || !edits.length) return invalid("edits must be a nonempty array");
      const eol = (s: string) => s.replace(/\r?\n/g, style.eol);
      for (const raw of edits) {
        if (typeof raw !== "object" || raw === null) return invalid("Invalid edit");
        const e = raw as Record<string, unknown>;
        const old = eol(required(e.old ?? e.old_string, "old_string"));
        const replacement = e.new ?? e.new_string;
        if (typeof replacement !== "string") return invalid("new_string must be a string");
        const fresh = eol(replacement);
        const parts = updated.split(old);
        if (parts.length === 1) throw Error("Old text not found");
        if (parts.length > 2 && e.replace_all !== true) throw Error("Ambiguous edit: " + (parts.length - 1) + " matches");
        updated = e.replace_all === true ? parts.join(fresh) : updated.replace(old, () => fresh);
      }
      if (style.bom && !updated.startsWith("\uFEFF")) updated = "\uFEFF" + updated;
    }
    const data = Buffer.from(updated);
    if (!before?.equals(data)) await writeChecked(target, data, before, resolve);
    return { path: relative, bytes: data.length, sha256: hash(data), changed: !before?.equals(data) };
  }

  async scan(kind: "glob" | "tree", base: string, args: Record<string, unknown>, signal: AbortSignal) {
    const root = this.opts.policy.resolveSafePath(base, String(args.path ?? "."));
    const limit = integer(args.limit, 200, 1, 1000, "limit");
    const depth = integer(args.max_depth ?? args.depth, kind === "glob" ? 32 : 4, 0, 64, "max_depth");
    const pattern = String(args.pattern ?? args.glob ?? "**/*").replace(/\\/g, "/");
    const dirs: Array<[string, number]> = [[root, 0]];
    const matches: string[] = [];
    let count = 0;
    while (dirs.length && matches.length <= limit) {
      const [dir, level] = dirs.pop()!;
      const items = (await fs.promises.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      for (const item of items) {
        if (++count % 64 === 0) { signal.throwIfAborted(); await setImmediate(); }
        const full = path.join(dir, item.name);
        if (item.isSymbolicLink() || (item.isDirectory() && SCAN_SKIP_DIRS.has(item.name.toLowerCase())) || this.opts.policy.isSensitivePath(full)) continue;
        const rel = path.relative(root, full).split(path.sep).join("/");
        if (item.isDirectory() && level < depth) dirs.push([full, level + 1]);
        if (kind === "tree" || (item.isFile() && (path.matchesGlob(rel, pattern) || (pattern.startsWith("**/") && path.matchesGlob(rel, pattern.slice(3)))))) matches.push(rel + (item.isDirectory() ? "/" : ""));
        if (matches.length > limit) break;
      }
    }
    return { matches: matches.sort().slice(0, limit), count: Math.min(matches.length, limit), truncated: matches.length > limit };
  }
}
