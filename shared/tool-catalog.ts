import { ALLOWED_OPS, READONLY_OPS, type GwwOperation, type SideEffectClass } from "./protocol.js";

export type ToolGroupId =
  | "read_search"
  | "edit_write"
  | "exec_build"
  | "job_control"
  | "data_control";

export type ToolGroupHeuristics = {
  id: ToolGroupId;
  title: string;
  suitable_for: string;
  advantages: string;
  tradeoffs: string;
  empirical: string;
};

export type ToolSpec = {
  op: GwwOperation;
  group: ToolGroupId;
  side_effect: SideEffectClass;
  summary: string;
  params: string;
  limits?: string;
  alternatives?: readonly GwwOperation[];
};

/**
 * Heuristic-guided Tool Interface (Single Source of Truth):
 * - Contract fields (`op`, `group`, `side_effect`, `params`, `limits`) are strict.
 * - Group heuristics & empirical profiles are objective references for model self-selection,
 *   NEVER rigid thresholds or forced workflows.
 */
export const TOOL_GROUPS: Record<ToolGroupId, ToolGroupHeuristics> = {
  read_search: {
    id: "read_search",
    title: "检索与文件读取",
    suitable_for: "定位符号、阅读局部源码/配置、核对修改前基线、批量读取小文件",
    advantages: "毫秒级直返（fs.read P50 ~1–2ms），内容直接进入推理上下文，支持行/字节双轴切片与 if_sha256",
    tradeoffs: "受单帧文本预算（默认 10KB）约束，大文件或大量完整文件连续翻页会产生多次中转往返",
    empirical: "v2.4/f960785: fs.read ~2ms, fs.grep_context ~18ms, 4并行只读单轮耗时 86ms; 文本帧上限待 Bench-Phy E0-B 验证",
  },
  edit_write: {
    id: "edit_write",
    title: "文件修改与 Git 补丁",
    suitable_for: "精确局部替换、单文件多处原子修改、跨文件统一 diff 补丁应用",
    advantages: "保留 CRLF/BOM、拒改混合换行、原子写前二次哈希校验；git.apply 支持 check 预检与 github_blob_sha 大补丁上行",
    tradeoffs: "fs.edit/git.apply 要求匹配精确上下文；高度规律的批量转换用 script.python 往往更紧凑",
    empirical: "v2.4/f960785: 100% 保留 BOM/CRLF，GitHub Blob 43KB 上行拉取实测 591ms；返工率待试点对照",
  },
  exec_build: {
    id: "exec_build",
    title: "脚本、命令、构建与设备",
    suitable_for: "程序化分析/转换、批量验证、Git 命令、.NET/Gradle 构建、ADB 调试",
    advantages: "script.* 与 build.* 统一经 NativeRuntime（Windows Job Object 防孤儿进程、UTF-8 输出、超 wait_seconds 自动转后台、>128KiB 完整日志进 Blob）",
    tradeoffs: "需编写脚本或命令；将未知探索与长耗时修改硬塞进单个大脚本可能延后关键反馈或引发返工",
    empirical: "v2.4/f960785: 短脚本 ~80–200ms；长构建/脚本超 wait_seconds 自动返回 RUNNING_ASYNC 并由 chat.update 刷新终态",
  },
  job_control: {
    id: "job_control",
    title: "后台任务控制",
    suitable_for: "查看运行中任务实时尾输出、等待完成、列举或取消失控进程",
    advantages: "走无锁控制快车道，运行中即可 via job.status(tail_lines) 读实时尾部日志；独立于长任务锁",
    tradeoffs: "Slack 插件仍需主动读线程获取 chat.update 终态；高频空轮询会增加无效往返",
    empirical: "v2.4/f960785: 控制面操作不占执行锁，与后台编译并发互不阻塞",
  },
  data_control: {
    id: "data_control",
    title: "大数据旁路（PNG/Blob）与系统控制",
    suitable_for: "多文件完整源码/超长日志无损送入沙盒分析、跨会话交接图、连通性与能力自检",
    advantages: "fs.bundle_png/blob.export_png 单附件最高承载 6 MiB 无损原文（gWWd 块 + SHA-256），消除连续文本分页",
    tradeoffs: "需要额外的 slack_read_file 附件交接与沙盒解包步骤，局部小段阅读时通常不如直接文本读取",
    empirical: "v2.4/f960785: bundle 封面纯 Node ~15ms，附件并发上限 2（排队不堵纯文本回执）；端到端交接拐点待 Bench-Phy C1 验证",
  },
};

export const TOOL_CATALOG: Record<GwwOperation, ToolSpec> = {
  "comm.ping": { op: "comm.ping", group: "data_control", side_effect: "readonly", summary: "检查连通性、版本、能力集及可选工具目录", params: "{ include_catalog?: boolean, group?: ToolGroupId }" },
  "comm.echo": { op: "comm.echo", group: "data_control", side_effect: "readonly", summary: "原样回显文本并返回字节数/行数/SHA-256", params: "{ text: string }" },
  "comm.probe_files": { op: "comm.probe_files", group: "data_control", side_effect: "readonly", summary: "生成合成测试 PNG 或大日志 Blob 验证附件与分片链路", params: "{ include_png?: boolean, log_mb?: 0..8 }" },
  "workspace.list": { op: "workspace.list", group: "data_control", side_effect: "readonly", summary: "列出已授权本地工作区及 f-read 配置", params: "{}" },
  "workspace.overview": { op: "workspace.overview", group: "data_control", side_effect: "readonly", summary: "返回各已授权工作区的模式与目录存在性概览", params: "{}" },
  "workspace.status": { op: "workspace.status", group: "data_control", side_effect: "readonly", summary: "查看指定工作区路径、权限与 Git 脏文件概况", params: "{}" },
  "workspace.request_register": { op: "workspace.request_register", group: "data_control", side_effect: "mutating", summary: "提交新工作区本地一次性授权申请", params: "{ name: string, path: string }" },
  "channel.request_bind": { op: "channel.request_bind", group: "data_control", side_effect: "mutating", summary: "提交 Slack 频道与工作区绑定申请（需本地审批）", params: "{ channel_id: string, name?: string, workspace: string }" },
  "worker.restart": { op: "worker.restart", group: "data_control", side_effect: "mutating", summary: "在回执送达后触发受监督 Core 热重启（exit 75）", params: "{} (must be sole step)" },

  "fs.list": { op: "fs.list", group: "read_search", side_effect: "readonly", summary: "列出单层目录项", params: "{ path?: string }", alternatives: ["fs.tree", "fs.glob"] },
  "fs.tree": { op: "fs.tree", group: "read_search", side_effect: "readonly", summary: "按深度列出目录树（自动跳过 .git/node_modules/.venv/build/obj 等）", params: "{ path?: string, max_depth?: 0..64, limit?: 1..1000 }", alternatives: ["fs.glob", "fs.list"] },
  "fs.glob": { op: "fs.glob", group: "read_search", side_effect: "readonly", summary: "按 glob 模式查找相对路径（自动跳过构建/依赖噪音目录）", params: "{ path?: string, pattern?: string, max_depth?: 0..64, limit?: 1..1000 }", alternatives: ["fs.tree", "fs.grep"] },
  "fs.read": { op: "fs.read", group: "read_search", side_effect: "readonly", summary: "双轴切片读取文件（或返回图片原生附件），支持 if_sha256 条件读取", params: "{ path: string, start_line?, end_line?, around_line?, window_lines?, tail_lines?, mode?: 'lines'|'bytes', byte_offset?, max_bytes?, if_sha256? }", alternatives: ["fs.read_many", "fs.grep_context", "fs.bundle_png"] },
  "fs.read_many": { op: "fs.read_many", group: "read_search", side_effect: "readonly", summary: "在共享帧预算内顺序批量读取最多 20 个文件，溢出项标 deferred", params: "{ files: (string | { path, ...sliceOpts, if_sha256? })[], if_sha256? }", limits: "1..20 files", alternatives: ["fs.read", "fs.bundle_png"] },
  "fs.grep": { op: "fs.grep", group: "read_search", side_effect: "readonly", summary: "跨文件正则搜索匹配行（排序稳定、支持续页游标）", params: "{ pattern: string, path?: string, ignore_case?: boolean, max_matches?: 1..100, ext?, glob?, start_path?, start_line? }", alternatives: ["fs.grep_context", "script.python"] },
  "fs.grep_context": { op: "fs.grep_context", group: "read_search", side_effect: "readonly", summary: "跨文件正则搜索并附带上下文行（支持 start_path/start_line 续搜）", params: "{ pattern: string, path?: string, context_lines?: 0..10, ignore_case?: boolean, max_matches?: 1..100, ext?, glob?, start_path?, start_line? }", alternatives: ["fs.grep", "fs.read"] },
  "git.status": { op: "git.status", group: "read_search", side_effect: "readonly", summary: "只读查看 Git 分支与工作树状态（--no-optional-locks）", params: "{ cwd?: string }" },
  "git.diff": { op: "git.diff", group: "read_search", side_effect: "readonly", summary: "只读查看工作树/暂存区/指定基线的 Git diff", params: "{ cwd?: string, staged?: boolean, base_ref?, commit?, path?, full_index?: boolean }" },
  "git.cat_file": { op: "git.cat_file", group: "read_search", side_effect: "readonly", summary: "按完整 OID+路径安全读取历史 Git 对象（受切片与无损脱敏保护）", params: "{ oid: string, path: string, ref?: string, cwd?: string, ...sliceOpts }" },
  "git.log": { op: "git.log", group: "read_search", side_effect: "readonly", summary: "只读查看最近提交历史", params: "{ cwd?: string, limit?: 1..100 }" },

  "fs.write": { op: "fs.write", group: "edit_write", side_effect: "mutating", summary: "原子写入完整 UTF-8 文件，支持 expected_sha256 乐观锁", params: "{ path: string, content: string, expected_sha256?: string }", alternatives: ["fs.edit", "git.apply", "script.python"] },
  "fs.edit": { op: "fs.edit", group: "edit_write", side_effect: "mutating", summary: "单处精确替换并保留 CRLF/BOM，支持 expected_sha256 与 replace_all", params: "{ path: string, old_string: string, new_string: string, replace_all?: boolean, expected_sha256?: string }", alternatives: ["fs.multi_edit", "dev.edit_verify", "script.python"] },
  "fs.multi_edit": { op: "fs.multi_edit", group: "edit_write", side_effect: "mutating", summary: "单文件多处全或无原子替换（任一失配不落盘）", params: "{ path: string, edits: { old_string, new_string, replace_all? }[], expected_sha256?: string }", alternatives: ["git.apply", "dev.edit_verify"] },
  "dev.edit_verify": { op: "dev.edit_verify", group: "edit_write", side_effect: "mutating", summary: "一步完成单/多处编辑 + git diff --stat + 可选验证命令", params: "{ path: string, old_string?/edits?, new_string?, verify_command?: string, expected_sha256?: string }", alternatives: ["fs.multi_edit", "script.python"] },
  "git.apply": { op: "git.apply", group: "edit_write", side_effect: "mutating", summary: "影子预检后应用文本补丁，保留 CRLF/BOM，支持 GitHub Blob 大补丁", params: "{ patch?: string, github_blob_sha?: string, check?: boolean, cwd?: string }", limits: "patch <= 1 MiB, <= 100 files", alternatives: ["fs.multi_edit", "script.python"] },

  "script.bash": { op: "script.bash", group: "exec_build", side_effect: "mutating", summary: "通过 Git Bash 执行命令（Windows Job Object 托管，支持后台升级与完整日志进 Blob）", params: "{ command: string, cwd?: string, run_in_background?: boolean, mutex?: string, lock_timeout_ms?: 1..600000 }", alternatives: ["script.python", "git.command"] },
  "script.python": { op: "script.python", group: "exec_build", side_effect: "mutating", summary: "执行原生 UTF-8 Python 脚本（支持计算下沉、结构化处理、后台升级与完整日志进 Blob）", params: "{ code: string, cwd?: string, run_in_background?: boolean, mutex?: string, lock_timeout_ms?: 1..600000 }", alternatives: ["script.bash", "fs.multi_edit"] },
  "git.command": { op: "git.command", group: "exec_build", side_effect: "mutating", summary: "执行任意 Git 子命令（push 默认受本地策略拦截）", params: "{ args: string[], cwd?: string, allow_push?: boolean }" },
  "build.dotnet": { op: "build.dotnet", group: "exec_build", side_effect: "mutating", summary: "执行 dotnet 构建/测试（统一走 NativeRuntime，支持 wait_seconds 自动转后台与完整日志进 Blob）", params: "{ args?: string[], cwd?: string, run_in_background?: boolean, mutex?: string, lock_timeout_ms?: number }", alternatives: ["script.bash"] },
  "build.gradle": { op: "build.gradle", group: "exec_build", side_effect: "mutating", summary: "执行 gradlew.bat 构建/测试（统一走 NativeRuntime，支持 wait_seconds 自动转后台与完整日志进 Blob）", params: "{ args?: string[], cwd?: string, run_in_background?: boolean, mutex?: string, lock_timeout_ms?: number }", alternatives: ["script.bash"] },
  "adb.probe": { op: "adb.probe", group: "exec_build", side_effect: "readonly", summary: "探测已连接 ADB 设备列表", params: "{}" },
  "adb.command": { op: "adb.command", group: "exec_build", side_effect: "mutating", summary: "按设备 serial 排他执行 ADB 命令", params: "{ args: string[], serial?: string }" },

  "job.list": { op: "job.list", group: "job_control", side_effect: "readonly", summary: "列出当前保留的后台任务元数据（不含大输出）", params: "{}" },
  "job.status": { op: "job.status", group: "job_control", side_effect: "readonly", summary: "查询任务状态并支持运行中读取 tail_lines 实时尾日志", params: "{ job_id: string, tail_lines?: 1..10000 }" },
  "job.wait": { op: "job.wait", group: "job_control", side_effect: "readonly", summary: "阻塞等待后台任务结束或超时（最多 60s）", params: "{ job_id: string, timeout?: 1..60 }" },
  "job.cancel": { op: "job.cancel", group: "job_control", side_effect: "mutating", summary: "取消后台任务并清理整个 Windows 进程树", params: "{ job_id: string }" },

  "fs.bundle_png": { op: "fs.bundle_png", group: "data_control", side_effect: "readonly", summary: "将 1..20 个 UTF-8 源码文件无损打包进 gWWd PNG 附件（≤6 MiB）", params: "{ files: (string | { path: string })[] }", limits: "1..20 files, <= 6 MiB", alternatives: ["fs.read_many", "fs.read"] },
  "context.render_png": { op: "context.render_png", group: "data_control", side_effect: "readonly", summary: "渲染 768px 高清等宽交接图且每页内嵌完整 gWWd 原文（text 模式免 workspace）", params: "{ text?: string, path?: string }", limits: "<= 48 KiB, <= 8 pages", alternatives: ["fs.bundle_png"] },
  "blob.info": { op: "blob.info", group: "data_control", side_effect: "readonly", summary: "blob.stat 兼容别名，返回 Blob 元数据与总行数", params: "{ blob_id: string }", alternatives: ["blob.stat"] },
  "blob.stat": { op: "blob.stat", group: "data_control", side_effect: "readonly", summary: "查询已落盘 Blob 的字节数、总行数与 SHA-256", params: "{ blob_id: string }" },
  "blob.read": { op: "blob.read", group: "data_control", side_effect: "readonly", summary: "按双轴行/字节切片读取大文本 Blob", params: "{ blob_id: string, start_line?, end_line?, around_line?, tail_lines?, mode?, byte_offset?, max_bytes? }", alternatives: ["blob.grep", "blob.export_png"] },
  "blob.grep": { op: "blob.grep", group: "data_control", side_effect: "readonly", summary: "在大文本 Blob 内按正则检索匹配及上下文", params: "{ blob_id: string, pattern: string, context_lines?, max_matches?, start_line?, ignore_case? }", alternatives: ["blob.read", "blob.export_png"] },
  "blob.export_png": { op: "blob.export_png", group: "data_control", side_effect: "readonly", summary: "将 1..20 个文本 Blob 无损打包为 gWWd PNG 附件（免 workspace）", params: "{ blob_id?: string, blob_ids?: string[] }", limits: "1..20 blobs, <= 6 MiB", alternatives: ["blob.read", "blob.grep"] },
};

export function formatCompactCatalog(group?: unknown) {
  const validGroup = typeof group === "string" && group in TOOL_GROUPS ? (group as ToolGroupId) : undefined;
  const groups = validGroup ? [TOOL_GROUPS[validGroup]] : Object.values(TOOL_GROUPS);
  return {
    principle: "Strict contract, objective heuristics, model autonomous selection",
    groups: groups.map((g) => ({
      ...g,
      ops: ALLOWED_OPS.filter((op) => TOOL_CATALOG[op].group === g.id).map((op) => {
        const s = TOOL_CATALOG[op];
        return validGroup
          ? { op: s.op, side_effect: s.side_effect, summary: s.summary, params: s.params, ...(s.limits ? { limits: s.limits } : {}), ...(s.alternatives ? { alternatives: s.alternatives } : {}) }
          : { op: s.op, side_effect: s.side_effect, params: s.params };
      }),
    })),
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
