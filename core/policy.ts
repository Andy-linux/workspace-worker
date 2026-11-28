import fs from "node:fs";
import path from "node:path";
import type { GwwOperation, GwwStep, GwwWorkspaceView } from "../shared/protocol.js";
import type { GwwConfig } from "./config.js";
import type { AuditLogger } from "./redactor.js";
import type { StateDb } from "./state-db.js";

const F_READ_ALLOWED_OPS = new Set<GwwOperation>([
  "fs.list",
  "fs.read",
  "fs.read_many",
  "fs.bundle_png",
  "context.render_png",
  "fs.glob",
  "fs.grep",
  "fs.grep_context",
  "fs.tree",
]);
const WRITE_FS_OPS = new Set<GwwOperation>(["fs.write", "fs.edit", "fs.multi_edit", "dev.edit_verify", "git.apply"]);
const EXEC_OPS = new Set<GwwOperation>([
  "dev.edit_verify",
  "git.status",
  "git.diff",
  "git.log",
  "git.command",
  "build.dotnet",
  "build.gradle",
  "script.bash",
  "script.python",
  "job.status",
  "job.wait",
  "job.cancel",
]);

const WORKSPACE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

export class PolicyEngine {
  private readonly config: GwwConfig;
  private readonly db: StateDb;
  private readonly logger: AuditLogger;

  constructor(opts: {
    config: GwwConfig;
    db: StateDb;
    logger: AuditLogger;
  }) {
    this.config = opts.config;
    this.db = opts.db;
    this.logger = opts.logger;
  }

  async bootstrapWorkspaces(): Promise<void> {
    const now = Date.now();
    for (const [id, entry] of Object.entries(this.config.workspaces)) {
      const existing = this.db.getWorkspace(id);
      if (!existing) {
        this.db.upsertWorkspace({
          workspace_id: id,
          path: entry.path,
          mode: entry.mode,
          allow_exec: entry.allow_exec,
          authorized_by: "config",
          created_at: now,
        });
      }

    }
  }

  isSensitivePath(targetPath: string): boolean {
    const normalized = targetPath.replace(/\//g, "\\").toLowerCase();
    for (const rawPattern of this.config.policy.sensitive_path_patterns) {
      const pat = rawPattern.toLowerCase();
      if (!pat) continue;
      if (pat.startsWith(".")) {
        // Match extension or hidden segment (e.g. .env, .pem, .key, .ssh, .kohakuterrarium)
        const base = path.win32.basename(normalized);
        if (
          base === pat ||
          base.endsWith(pat) ||
          normalized.includes(`\\${pat}\\`) ||
          normalized.endsWith(`\\${pat}`)
        ) {
          return true;
        }
      } else if (normalized.includes(pat)) {
        return true;
      }
    }
    return false;
  }

  resolveSafePath(baseDir: string, candidatePath: string): string {
    const baseReal = fs.realpathSync(baseDir);
    const joined = path.win32.isAbsolute(candidatePath)
      ? path.normalize(candidatePath)
      : path.resolve(baseReal, candidatePath);

    // Resolve realpath for existing path or nearest existing parent (for new file creation)
    let resolvedReal: string;
    if (fs.existsSync(joined)) {
      resolvedReal = fs.realpathSync(joined);
    } else {
      let cur = path.dirname(joined);
      const tail: string[] = [path.basename(joined)];
      while (!fs.existsSync(cur)) {
        const parent = path.dirname(cur);
        if (parent === cur) break;
        tail.unshift(path.basename(cur));
        cur = parent;
      }
      const realParent = fs.existsSync(cur) ? fs.realpathSync(cur) : cur;
      resolvedReal = path.join(realParent, ...tail);
    }

    const relative = path.relative(baseReal, resolvedReal);
    if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
      throw new Error(`Path escapes authorized root ${baseReal}: ${candidatePath}`);
    }
    if (this.isSensitivePath(resolvedReal)) {
      throw new Error(`Access blocked by sensitive-path policy: ${candidatePath}`);
    }
    return resolvedReal;
  }

  validateStep(step: GwwStep): { workspace?: GwwWorkspaceView; isFRead: boolean } {
    if (
      step.op === "comm.ping" ||
      step.op === "job.list" ||
      step.op === "job.status" ||
      step.op === "job.wait" ||
      step.op === "job.cancel" ||
      step.op === "comm.echo" ||
      step.op === "comm.probe_files" ||
      step.op === "workspace.list" ||
      step.op === "workspace.overview" ||
      step.op === "workspace.request_register" ||
      step.op === "channel.request_bind" ||
      step.op === "adb.probe" ||
      step.op === "adb.command" ||
      step.op === "blob.info" ||
      step.op === "blob.stat" ||
      step.op === "blob.read" ||
      step.op === "blob.grep" ||
      step.op === "blob.export_png" ||
      (step.op === "context.render_png" &&
        typeof step.params.text === "string" &&
        step.params.path === undefined &&
        step.params.file_path === undefined)
    ) {
      if (step.workspace) {
        if (step.workspace === "f-read" && step.op === "context.render_png") {
          if (!this.config.policy.f_drive_readonly_enabled) {
            throw new Error("F-drive read-only browsing ('f-read') is disabled in local policy");
          }
          return { isFRead: true };
        }
        const ws = this.db.getWorkspace(step.workspace);
        if (!ws) throw new Error(`Workspace '${step.workspace}' is not authorized locally`);
        return { workspace: ws, isFRead: false };
      }
      return { isFRead: false };
    }

    if (!step.workspace) {
      throw new Error(`Operation '${step.op}' requires a 'workspace' field`);
    }

    if (step.workspace === "f-read") {
      if (!this.config.policy.f_drive_readonly_enabled) {
        throw new Error("F-drive read-only browsing ('f-read') is disabled in local policy");
      }
      if (!F_READ_ALLOWED_OPS.has(step.op)) {
        throw new Error(
          `Operation '${step.op}' is forbidden on read-only workspace 'f-read'. Authorize a specific project workspace via local control CLI or optional Orca panel first.`,
        );
      }
      const p = step.params.path ?? step.params.file_path;
      if (typeof p === "string" && p.trim()) {
        this.resolveSafePath(this.config.policy.f_drive_root, p);
      }
      return { isFRead: true };
    }

    const ws = this.db.getWorkspace(step.workspace);
    if (!ws) {
      throw new Error(
        `Workspace '${step.workspace}' is not authorized locally. Add it in local control CLI or optional Orca panel or send workspace.request_register.`,
      );
    }

    if (WRITE_FS_OPS.has(step.op) && ws.mode !== "readwrite") {
      throw new Error(`Workspace '${ws.workspace_id}' is read-only; '${step.op}' denied`);
    }
    if (EXEC_OPS.has(step.op) && !ws.allow_exec) {
      throw new Error(`Execution disabled on workspace '${ws.workspace_id}'; '${step.op}' denied`);
    }

    // Check explicit path arguments against sensitive patterns & workspace root
    const pathParam = step.params.path ?? step.params.file_path;
    if (typeof pathParam === "string" && pathParam.trim()) {
      this.resolveSafePath(ws.path, pathParam);
    }

    return { workspace: ws, isFRead: false };
  }

  async authorizeWorkspaceLocal(params: {
    workspace_id: string;
    path: string;
    mode?: "readwrite" | "readonly";
    allow_exec?: boolean;
    authorized_by?: string;
  }): Promise<GwwWorkspaceView> {
    if (!WORKSPACE_NAME_RE.test(params.workspace_id)) {
      throw new Error(`Invalid workspace_id '${params.workspace_id}' (must match ${WORKSPACE_NAME_RE})`);
    }
    if (params.workspace_id === "f-read") {
      throw new Error("'f-read' is reserved for F-drive read-only browsing");
    }

    const resolved = fs.realpathSync(params.path);
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) {
      throw new Error(`Not a directory: ${params.path}`);
    }
    // Enforce subdir under F:\ (not the entire drive root itself)
    const fRoot = fs.realpathSync(this.config.policy.f_drive_root).toLowerCase().replace(/\\+$/, "");
    const resolvedLower = resolved.toLowerCase().replace(/\\+$/, "");
    if (!resolvedLower.startsWith(`${fRoot}\\`)) {
      throw new Error(`New workspace must be a subdirectory under ${this.config.policy.f_drive_root} (cannot register drive root or non-F paths)`);
    }
    if (this.isSensitivePath(resolved)) {
      throw new Error(`Sensitive path cannot be registered as workspace: ${resolved}`);
    }

    const ws: GwwWorkspaceView = {
      workspace_id: params.workspace_id,
      path: resolved,
      mode: params.mode ?? "readwrite",
      allow_exec: params.allow_exec ?? true,
      authorized_by: params.authorized_by ?? "local-control",
      created_at: Date.now(),
    };
    this.db.upsertWorkspace(ws);
    this.logger.audit("workspace.authorized", { ...ws });
    return ws;
  }

  async removeWorkspaceLocal(workspaceId: string): Promise<void> {
    const existing = this.db.getWorkspace(workspaceId);
    if (!existing) return;
    this.db.deleteWorkspace(workspaceId);
    this.logger.audit("workspace.removed", { workspace_id: workspaceId });
  }
}
