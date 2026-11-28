import { ALLOWED_OPS, READONLY_OPS, type GwwOperation, type SideEffectClass } from "./protocol.js";

export type ToolGroupId =
  | "read_search"
  | "edit_write"
  | "exec_build"
  | "job_control"
  | "data_control";

export type ToolGroupInfo = {
  id: ToolGroupId;
  fit: string;
  cost: string;
};

export type ToolSpec = {
  op: GwwOperation;
  group: ToolGroupId;
  side_effect: SideEffectClass;
  params: string;
  limits?: string;
};

export const TOOL_GROUPS: Record<ToolGroupId, ToolGroupInfo> = {
  read_search: {
    id: "read_search",
    fit: "局部源码读取、符号检索、Git 差异与历史对象查看；直返推理上下文，支持双轴切片与 if_sha256",
    cost: "受单帧文本预算约束，大宗完整文件连续分页会增加往返",
  },
  edit_write: {
    id: "edit_write",
    fit: "单点/多处原子修改与 unified diff 补丁；保留 CRLF/BOM，拒改混合换行，支持 expected_sha256 与 github_blob_sha",
    cost: "需精确匹配上下文；规律性跨文件批量改写用 script.python 更紧凑",
  },
  exec_build: {
    id: "exec_build",
    fit: "Python/Bash 脚本、.NET/Gradle 构建、Git 与 ADB 命令；script.* 与 build.* 统一由 NativeRuntime 托管并支持后台升级及完整日志进 Blob",
    cost: "将未知探索与耗时修改硬塞进单个大脚本会延后关键反馈",
  },
  job_control: {
    id: "job_control",
    fit: "无锁快车道查看、等待、取消后台任务；job.status(tail_lines) 可在运行中读实时尾日志",
    cost: "需主动读线程获取终态更新，高频空轮询会增加往返",
  },
  data_control: {
    id: "data_control",
    fit: "PNG 无损大包下行（≤6 MiB gWWd）、交接图、大日志 Blob 读取与系统探针",
    cost: "PNG 需额外 slack_read_file 交接与沙盒解包，局部精读时通常不如文本直返",
  },
};

export const TOOL_CATALOG: Record<GwwOperation, ToolSpec> = {
  "comm.ping": { op: "comm.ping", group: "data_control", side_effect: "readonly", params: "{ include_catalog?, group? }" },
  "comm.echo": { op: "comm.echo", group: "data_control", side_effect: "readonly", params: "{ text }" },
  "comm.probe_files": { op: "comm.probe_files", group: "data_control", side_effect: "readonly", params: "{ include_png?, log_mb?: 0..8 }" },
  "workspace.list": { op: "workspace.list", group: "data_control", side_effect: "readonly", params: "{}" },
  "workspace.overview": { op: "workspace.overview", group: "data_control", side_effect: "readonly", params: "{}" },
  "workspace.status": { op: "workspace.status", group: "data_control", side_effect: "readonly", params: "{}" },
  "workspace.request_register": { op: "workspace.request_register", group: "data_control", side_effect: "mutating", params: "{ name, path }" },
  "channel.request_bind": { op: "channel.request_bind", group: "data_control", side_effect: "mutating", params: "{ channel_id, name?, workspace }" },
  "worker.restart": { op: "worker.restart", group: "data_control", side_effect: "mutating", params: "{}" },

  "fs.list": { op: "fs.list", group: "read_search", side_effect: "readonly", params: "{ path? }" },
  "fs.tree": { op: "fs.tree", group: "read_search", side_effect: "readonly", params: "{ path?, max_depth?: 0..64, limit?: 1..1000 }" },
  "fs.glob": { op: "fs.glob", group: "read_search", side_effect: "readonly", params: "{ path?, pattern?, max_depth?: 0..64, limit?: 1..1000 }" },
  "fs.read": { op: "fs.read", group: "read_search", side_effect: "readonly", params: "{ path, start_line?, end_line?, around_line?, tail_lines?, mode?, byte_offset?, max_bytes?, if_sha256? }" },
  "fs.read_many": { op: "fs.read_many", group: "read_search", side_effect: "readonly", params: "{ files: (string|{path,...})[], if_sha256? }", limits: "1..20 files" },
  "fs.grep": { op: "fs.grep", group: "read_search", side_effect: "readonly", params: "{ pattern, path?, ignore_case?, max_matches?: 1..100, ext?, glob?, start_path?, start_line? }" },
  "fs.grep_context": { op: "fs.grep_context", group: "read_search", side_effect: "readonly", params: "{ pattern, path?, context_lines?: 0..10, ignore_case?, max_matches?: 1..100, ext?, glob?, start_path?, start_line? }" },
  "git.status": { op: "git.status", group: "read_search", side_effect: "readonly", params: "{ cwd? }" },
  "git.diff": { op: "git.diff", group: "read_search", side_effect: "readonly", params: "{ cwd?, staged?, base_ref?, commit?, path?, full_index? }" },
  "git.cat_file": { op: "git.cat_file", group: "read_search", side_effect: "readonly", params: "{ oid, path, ref?, cwd?, ...slice }" },
  "git.log": { op: "git.log", group: "read_search", side_effect: "readonly", params: "{ cwd?, limit?: 1..100 }" },

  "fs.write": { op: "fs.write", group: "edit_write", side_effect: "mutating", params: "{ path, content, expected_sha256? }" },
  "fs.edit": { op: "fs.edit", group: "edit_write", side_effect: "mutating", params: "{ path, old_string, new_string, replace_all?, expected_sha256? }" },
  "fs.multi_edit": { op: "fs.multi_edit", group: "edit_write", side_effect: "mutating", params: "{ path, edits: {old_string,new_string,replace_all?}[], expected_sha256? }" },
  "dev.edit_verify": { op: "dev.edit_verify", group: "edit_write", side_effect: "mutating", params: "{ path, old_string?|edits?, new_string?, verify_command?, expected_sha256? }" },
  "git.apply": { op: "git.apply", group: "edit_write", side_effect: "mutating", params: "{ patch?|github_blob_sha?, check?, cwd? }", limits: "<=1 MiB, <=100 files" },

  "script.bash": { op: "script.bash", group: "exec_build", side_effect: "mutating", params: "{ command, cwd?, run_in_background?, mutex?, lock_timeout_ms? }" },
  "script.python": { op: "script.python", group: "exec_build", side_effect: "mutating", params: "{ code, cwd?, run_in_background?, mutex?, lock_timeout_ms? }" },
  "git.command": { op: "git.command", group: "exec_build", side_effect: "mutating", params: "{ args: string[], cwd?, allow_push? }" },
  "build.dotnet": { op: "build.dotnet", group: "exec_build", side_effect: "mutating", params: "{ args?, cwd?, run_in_background?, mutex?, lock_timeout_ms? }" },
  "build.gradle": { op: "build.gradle", group: "exec_build", side_effect: "mutating", params: "{ args?, cwd?, run_in_background?, mutex?, lock_timeout_ms? }" },
  "adb.probe": { op: "adb.probe", group: "exec_build", side_effect: "readonly", params: "{}" },
  "adb.command": { op: "adb.command", group: "exec_build", side_effect: "mutating", params: "{ args: string[], serial? }" },

  "job.list": { op: "job.list", group: "job_control", side_effect: "readonly", params: "{}" },
  "job.status": { op: "job.status", group: "job_control", side_effect: "readonly", params: "{ job_id, tail_lines?: 1..10000 }" },
  "job.wait": { op: "job.wait", group: "job_control", side_effect: "readonly", params: "{ job_id, timeout?: 1..60 }" },
  "job.cancel": { op: "job.cancel", group: "job_control", side_effect: "mutating", params: "{ job_id }" },

  "fs.bundle_png": { op: "fs.bundle_png", group: "data_control", side_effect: "readonly", params: "{ files: (string|{path})[] }", limits: "1..20 files, <=6 MiB" },
  "context.render_png": { op: "context.render_png", group: "data_control", side_effect: "readonly", params: "{ text?|path? }", limits: "<=48 KiB, <=8 pages" },
  "blob.info": { op: "blob.info", group: "data_control", side_effect: "readonly", params: "{ blob_id }" },
  "blob.stat": { op: "blob.stat", group: "data_control", side_effect: "readonly", params: "{ blob_id }" },
  "blob.read": { op: "blob.read", group: "data_control", side_effect: "readonly", params: "{ blob_id, ...slice }" },
  "blob.grep": { op: "blob.grep", group: "data_control", side_effect: "readonly", params: "{ blob_id, pattern, context_lines?, max_matches?, start_line?, ignore_case? }" },
  "blob.export_png": { op: "blob.export_png", group: "data_control", side_effect: "readonly", params: "{ blob_id?|blob_ids? }", limits: "1..20 blobs, <=6 MiB" },
};

export function formatCompactCatalog(group?: unknown) {
  const validGroup = typeof group === "string" && group in TOOL_GROUPS ? (group as ToolGroupId) : undefined;
  if (validGroup) {
    const g = TOOL_GROUPS[validGroup];
    return {
      group: g.id,
      fit: g.fit,
      cost: g.cost,
      ops: ALLOWED_OPS.filter((op) => TOOL_CATALOG[op].group === g.id).map((op) => {
        const s = TOOL_CATALOG[op];
        return { op: s.op, ro: s.side_effect === "readonly", params: s.params, ...(s.limits ? { limits: s.limits } : {}) };
      }),
    };
  }
  return {
    groups: Object.values(TOOL_GROUPS).map((g) => ({
      id: g.id,
      fit: g.fit,
      cost: g.cost,
      ops: ALLOWED_OPS.filter((op) => TOOL_CATALOG[op].group === g.id),
    })),
    detail_hint: "Pass group to comm.ping({include_catalog:true,group}) for exact params",
  };
}

export function verifyCatalogIntegrity(): { missing: string[]; extra: string[]; sideEffectMismatch: string[] } {
  const catalogKeys = new Set(Object.keys(TOOL_CATALOG));
  const allowedSet = new Set<string>(ALLOWED_OPS);
  const missing = ALLOWED_OPS.filter((op) => !catalogKeys.has(op));
  const extra = [...catalogKeys].filter((k) => !allowedSet.has(k));
  const sideEffectMismatch = ALLOWED_OPS.filter((op) => (TOOL_CATALOG[op].side_effect === "readonly") !== READONLY_OPS.has(op));
  return { missing, extra, sideEffectMismatch };
}
