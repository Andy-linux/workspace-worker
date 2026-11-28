import crypto from "node:crypto";
import path from "node:path";
import { z } from "zod";

export const PROTOCOL_VERSION = "gww/1.2" as const;

export const ALLOWED_OPS = [
  "comm.ping",
  "comm.echo",
  "comm.probe_files",
  "workspace.list",
  "workspace.overview",
  "worker.restart",
  "workspace.status",
  "workspace.request_register",
  "channel.request_bind",
  "fs.list",
  "fs.read",
  "fs.read_many",
  "fs.bundle_png",
  "context.render_png",
  "fs.glob",
  "fs.grep",
  "fs.grep_context",
  "fs.tree",
  "fs.write",
  "fs.edit",
  "fs.multi_edit",
  "dev.edit_verify",
  "git.status",
  "git.diff",
  "git.cat_file",
  "git.log",
  "git.command",
  "git.apply",
  "build.dotnet",
  "build.gradle",
  "adb.probe",
  "adb.command",
  "script.bash",
  "script.python",
  "job.list",
  "job.status",
  "job.wait",
  "job.cancel",
  "blob.info",
  "blob.stat",
  "blob.read",
  "blob.grep",
  "blob.export_png",
] as const;

export type GwwOperation = (typeof ALLOWED_OPS)[number];

export const READONLY_OPS = new Set<GwwOperation>([
  "comm.ping",
  "comm.echo",
  "comm.probe_files",
  "workspace.list",
  "workspace.overview",
  "workspace.status",
  "fs.list",
  "fs.read",
  "fs.read_many",
  "fs.bundle_png",
  "context.render_png",
  "fs.glob",
  "fs.grep",
  "fs.grep_context",
  "fs.tree",
  "git.status",
  "git.diff",
  "git.cat_file",
  "git.log",
  "adb.probe",
  "job.list",
  "job.status",
  "job.wait",
  "blob.info",
  "blob.stat",
  "blob.read",
  "blob.grep",
  "blob.export_png",
]);

export const GwwStepSchema = z.object({
  id: z.string().min(1).max(64),
  op: z.enum(ALLOWED_OPS),
  workspace: z.string().min(1).max(64).optional(),
  params: z.record(z.unknown()).default({}),
  timeout_seconds: z.number().int().min(1).max(600).optional(),
  wait_seconds: z.number().int().min(1).max(180).optional(),
});

export type GwwStep = z.infer<typeof GwwStepSchema>;

const LegacyV10RequestSchema = z.object({
  protocol: z.literal("gww/1.0"),
  request_id: z.string().min(1).max(128).optional(),
  session_id: z.string().min(1).max(128).optional(),
  worker: z.string().min(1).max(64),
  workspace: z.string().min(1).max(64).optional(),
  operation: z.string().min(1).max(64),
  parameters: z.record(z.unknown()).default({}),
  timeout_seconds: z.number().int().min(1).max(600).optional(),
});

const V12RequestSchema = z.object({
  protocol: z.enum(["gww/1.1", "gww/1.2"]),
  request_id: z.string().min(1).max(128).optional(),
  session_id: z.string().min(1).max(128).optional(),
  worker: z.string().min(1).max(64),
  parallel: z.boolean().default(false),
  stop_on_error: z.boolean().default(false),
  steps: z.array(GwwStepSchema).min(1).max(32),
});

export type GwwNormalizedRequest = {
  protocol: "gww/1.2";
  request_id: string;
  session_id: string;
  worker: string;
  parallel: boolean;
  stop_on_error: boolean;
  steps: GwwStep[];
  context_markdown: string;
  body_sha256: string;
};

export type SideEffectClass = "readonly" | "mutating";

export type ResourceLockMode = "shared" | "exclusive";

export type ResourceLock = {
  key: string;
  mode: ResourceLockMode;
};

export type GwwStepStatus =
  | "succeeded"
  | "failed"
  | "rejected"
  | "timeout"
  | "skipped"
  | "promoted"
  | "cancelled";

export type GwwBlobSummary = {
  blob_id: string;
  step_id: string;
  mime_type: string;
  encoding: string;
  size_bytes: number;
  total_lines?: number;
  sha256: string;
  file_path: string;
  width?: number;
  height?: number;
};

export type GwwStepResult = {
  id: string;
  op: GwwOperation;
  workspace?: string;
  status: GwwStepStatus;
  timing_ms?: {total:number};
  error_detail?: {stderr?:string;exit_code?:number|null;code?:string;owner_job_id?:string};
  duration_ms: number;
  exit_code?: number | null;
  spillable?: boolean;
  output?: unknown;
  preview?: string;
  truncated?: boolean;
  blob_id?: string;
  blobs?: GwwBlobSummary[];
  job_id?: string;
  error?: string;
};

export type GwwRequestStatus =
  | "pending"
  | "accepted"
  | "running"
  | "running_async"
  | "succeeded"
  | "partial"
  | "failed"
  | "rejected"
  | "timeout"
  | "interrupted"
  | "reported";

export type GwwNextThread = {
  issue_number: number;
  seq: number;
  reason: string;
  url?: string;
};

export type GwwSlackFileSummary = {
  file_id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  step_id?: string;
};

export type GwwResponse = {
  protocol: "gww/1.2";
  request_id: string;
  session_id: string;
  thread_issue: number;
  worker: string;
  status: "running_async" | "succeeded" | "partial" | "failed" | "rejected" | "timeout" | "interrupted";
  duration_ms: number;
  steps: GwwStepResult[];
  blobs: GwwBlobSummary[];
  slack_files?: GwwSlackFileSummary[];
  next_thread?: GwwNextThread;
  metrics?: {
    discovered_delay_ms?: number;
    steps_total: number;
    steps_succeeded: number;
    steps_failed: number;
  };
};

export type PollTier = "hot" | "active" | "warm" | "idle";

export type GwwSlackChannelBinding = {
  channel_id: string;
  name: string;
  workspace: string;
  updated_at: number;
};

export type SlackLifecycleState =
  | "disabled"
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "disconnecting";

export type GwwTelemetry = {
  worker_name: string;
  repository: string;
  repository_id: number;
  github_enabled: boolean;
  slack_enabled: boolean;
  slack_connected: boolean;
  slack_lifecycle: SlackLifecycleState;
  slack_bot_user_id: string | null;
  slack_team: string | null;
  slack_ws_reconnects: number;
  slack_last_event_at: number | null;
  slack_last_downlink_ms: number | null;
  slack_error: string | null;
  paused: boolean;
  running_request_id: string | null;
  running_started_at: number | null;
  active_requests_count: number;
  poll_tier: PollTier;
  effective_interval_ms: number;
  last_poll_at: number | null;
  next_poll_at: number | null;
  poll_total: number;
  poll_304_count: number;
  github_rate_remaining: number | null;
  github_rate_limit: number | null;
  github_rate_reset_at: number | null;
  github_backoff_until: number | null;
  write_count_1m: number;
  write_count_1h: number;
  write_budget_warn_1h: number;
  write_budget_cap_1h: number;
  outbox_pending: number;
  active_threads: number;
  requests_total: number;
};

export type GwwWorkspaceView = {
  workspace_id: string;
  path: string;
  mode: "readwrite" | "readonly";
  allow_exec: boolean;
  authorized_by: string;
  created_at: number;
};

export type GwwPendingWorkspaceRequest = {
  id: number;
  workspace_id: string;
  path: string;
  requested_by_request_id: string;
  status: "pending" | "approved" | "denied";
  created_at: number;
};

export type GwwPendingChannelBindRequest = {
  id: number;
  channel_id: string;
  name: string;
  workspace: string;
  requested_by_request_id: string;
  status: "pending" | "approved" | "denied";
  created_at: number;
};

export type GwwRequestRecordSummary = {
  request_id: string;
  session_id: string;
  transport: "slack" | "github";
  channel_id: string | null;
  channel_name: string | null;
  thread_ts: string | null;
  issue_number: number;
  comment_id: number | null;
  status: GwwRequestStatus;
  side_effect_class: SideEffectClass;
  steps_count: number;
  duration_ms: number | null;
  created_at: number;
  finished_at: number | null;
  summary_text: string;
  error_text: string | null;
};

export type GwwControlEvent =
  | { type: "snapshot"; telemetry: GwwTelemetry }
  | { type: "telemetry"; telemetry: GwwTelemetry }
  | { type: "request_updated"; request: GwwRequestRecordSummary }
  | { type: "step_event"; request_id: string; step: GwwStepResult }
  | { type: "workspaces_updated"; workspaces: GwwWorkspaceView[]; pending: GwwPendingWorkspaceRequest[] }
  | { type: "log"; level: "info" | "warn" | "error"; ts: number; message: string };

export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalizeJson(v)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalizeJson(v)}`).join(",")}}`;
}

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

/**
 * Splits text into lines matching standard POSIX/editor/KT-MCP semantics:
 * a single trailing newline terminates the last line instead of creating a phantom extra line.
 */
export function splitLinesExact(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

const LEGACY_OP_MAP: Record<string, GwwOperation> = {
  workspace_status: "workspace.status",
  git_status: "git.status",
  adb_probe: "adb.probe",
  build_debug: "build.gradle",
};

export type ExtractedRequest =
  | { kind: "none" }
  | { kind: "response" }
  | { kind: "invalid"; error: string; raw_block: string; body_sha256: string }
  | { kind: "request"; request: GwwNormalizedRequest };

export function parseGwwRequestPayload(
  rawJsonText: string,
  contextMd: string,
  fallbackIds: { issueNumber: number; commentId?: number | null },
): ExtractedRequest {
  const trimmed = rawJsonText.trim();
  const rawHash = sha256Hex(trimmed);
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(trimmed);
  } catch (err) {
    return {
      kind: "invalid",
      error: `Invalid JSON in gww-request block: ${(err as Error).message}`,
      raw_block: trimmed,
      body_sha256: rawHash,
    };
  }

  // Distinguish GWW response payloads structurally (responses always carry status + duration_ms)
  if (
    parsedJson &&
    typeof parsedJson === "object" &&
    !Array.isArray(parsedJson) &&
    "status" in parsedJson &&
    "duration_ms" in parsedJson
  ) {
    return { kind: "response" };
  }

  const canonicalHash = sha256Hex(canonicalizeJson(parsedJson));
  const defaultReqId = `issue-${fallbackIds.issueNumber}${fallbackIds.commentId ? `-c${fallbackIds.commentId}` : ""}-${canonicalHash.slice(0, 10)}`;
  const defaultSessionId = `issue-${fallbackIds.issueNumber}`;

  const v12 = V12RequestSchema.safeParse(parsedJson);
  if (v12.success) {
    return {
      kind: "request",
      request: {
        protocol: PROTOCOL_VERSION,
        request_id: v12.data.request_id ?? defaultReqId,
        session_id: v12.data.session_id ?? defaultSessionId,
        worker: v12.data.worker,
        parallel: v12.data.parallel,
        stop_on_error: v12.data.stop_on_error,
        steps: v12.data.steps,
        context_markdown: contextMd,
        body_sha256: canonicalHash,
      },
    };
  }

  const v10 = LegacyV10RequestSchema.safeParse(parsedJson);
  if (v10.success) {
    const mappedOp = LEGACY_OP_MAP[v10.data.operation] ?? (ALLOWED_OPS.includes(v10.data.operation as GwwOperation)
      ? (v10.data.operation as GwwOperation)
      : null);
    if (!mappedOp) {
      return {
        kind: "invalid",
        error: `Unsupported legacy operation: ${v10.data.operation}`,
        raw_block: trimmed,
        body_sha256: canonicalHash,
      };
    }
    return {
      kind: "request",
      request: {
        protocol: PROTOCOL_VERSION,
        request_id: v10.data.request_id ?? defaultReqId,
        session_id: v10.data.session_id ?? defaultSessionId,
        worker: v10.data.worker,
        parallel: false,
        stop_on_error: true,
        steps: [
          {
            id: "s1",
            op: mappedOp,
            workspace: v10.data.workspace,
            params: v10.data.parameters,
            timeout_seconds: v10.data.timeout_seconds,
          },
        ],
        context_markdown: contextMd,
        body_sha256: canonicalHash,
      },
    };
  }

  return {
    kind: "invalid",
    error: v12.error.issues.map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`).join("; "),
    raw_block: trimmed,
    body_sha256: canonicalHash,
  };
}

export function extractGwwRequest(
  body: string,
  fallbackIds: { issueNumber: number; commentId?: number | null },
): ExtractedRequest {
  const normalized = body.replace(/\r\n/g, "\n");
  if (/```gww-response\b/i.test(normalized)) {
    return { kind: "response" };
  }

  // Match standard ```json / ```gww-request blocks as well as Slack's newline-stripped ```{...}``` blocks
  const blockRegex = /```(?:(gww-request|json)\b[ \t]*\n?|\n?)([\s\S]*?)```/gi;
  let match: RegExpExecArray | null = null;
  let selectedBlock: { lang: string; content: string; index: number; end: number } | null = null;

  while ((match = blockRegex.exec(normalized)) !== null) {
    const lang = (match[1] ?? "").toLowerCase();
    const content = (match[2] ?? "").trim();
    if (lang === "gww-request") {
      selectedBlock = { lang, content, index: match.index, end: match.index + match[0].length };
      break;
    }
    if (!selectedBlock && content.startsWith("{") && content.includes('"protocol"') && content.includes("gww/")) {
      selectedBlock = { lang, content, index: match.index, end: match.index + match[0].length };
    }
  }

  // Also allow inline code `{...}` or pure JSON body without fences if it starts with { and contains "protocol": "gww/
  if (!selectedBlock) {
    const inlineRegex = /`(\{[\s\S]*?\})`/g;
    let im: RegExpExecArray | null = null;
    while ((im = inlineRegex.exec(normalized)) !== null) {
      const content = (im[1] ?? "").trim();
      if (content.includes('"protocol"') && content.includes("gww/")) {
        selectedBlock = { lang: "inline", content, index: im.index, end: im.index + im[0].length };
        break;
      }
    }
  }

  if (!selectedBlock) {
    const trimmed = normalized.trim();
    if (trimmed.startsWith("{") && trimmed.includes('"protocol"') && trimmed.includes("gww/")) {
      selectedBlock = { lang: "raw", content: trimmed, index: 0, end: trimmed.length };
    } else {
      return { kind: "none" };
    }
  }

  const contextMd = (
    normalized.slice(0, selectedBlock.index) +
    "\n" +
    normalized.slice(selectedBlock.end)
  ).trim();

  return parseGwwRequestPayload(selectedBlock.content, contextMd, fallbackIds);
}

export function classifyStepSideEffect(step: GwwStep): SideEffectClass {
  if (READONLY_OPS.has(step.op)) return "readonly";
  if (step.op === "git.command") {
    const args = Array.isArray(step.params.args) ? step.params.args.map(String) : [];
    const sub = (args[0] ?? "").toLowerCase();
    if (["status", "diff", "log", "show", "rev-parse", "branch", "tag", "grep", "ls-files"].includes(sub)) {
      return "readonly";
    }
  }
  if (step.op === "adb.command") {
    const args = Array.isArray(step.params.args) ? step.params.args.map(String) : [];
    const sub = (args[0] ?? "").toLowerCase();
    if (["devices", "get-state", "get-serialno", "version"].includes(sub)) {
      return "readonly";
    }
  }
  return "mutating";
}

export function classifyRequestSideEffect(steps: readonly GwwStep[]): SideEffectClass {
  return steps.some((s) => classifyStepSideEffect(s) === "mutating") ? "mutating" : "readonly";
}

function normalizePathKey(workspace: string | undefined, p: unknown): string | null {
  if (typeof p !== "string" || !p.trim()) return null;
  const cleaned = path.win32.normalize(p.trim()).toLowerCase();
  if (/^[a-z]:\\/.test(cleaned)) return `path:${cleaned}`;
  return `path:${(workspace ?? "_").toLowerCase()}/${cleaned}`;
}

export function getStepLockPlan(step: GwwStep, resolvedScope?: string): ResourceLock[] {
  const ws = (step.workspace ?? "_global").toLowerCase();
  const rawScope = resolvedScope ?? step.params.cwd ?? path.win32.dirname(String(step.params.path ?? step.params.file_path ?? "."));
  const parts = path.win32.normalize(String(rawScope)).split(/[\\/]+/).filter(x => x && x !== ".").map(x => x.toLowerCase());
  const scopes = parts.some(x => x === "..") ? [] : parts;
  const snap:ResourceLock={key:`fs_Snap:${ws}`,mode:"shared"};
  const prefix = `exec:${ws}/`;
  const exec:ResourceLock[] = [{key:prefix,mode:scopes.length ? "shared" : "exclusive"}];
  for (let i=0;i<scopes.length;i++) exec.push({
    key:prefix+scopes.slice(0,i+1).join("/"),
    mode:i+1===scopes.length ? "exclusive" : "shared",
  });
  const op=step.op;
  const locks:ResourceLock[]=[];
  if (["fs.read","fs.read_many","fs.bundle_png","fs.list","fs.glob","fs.grep","fs.grep_context","fs.tree","git.status","git.diff","git.log","git.cat_file"].includes(op) || op==="context.render_png" && step.params.path!==undefined) locks.push(snap);
  if (["fs.write","fs.edit","fs.multi_edit","dev.edit_verify","git.apply"].includes(op)) locks.push({...snap,mode:"exclusive"},...exec);
  if (/^(?:script|build)\./.test(op)||op==="git.command") locks.push(...exec);
  if (op==="adb.command") locks.push({key:"adb:"+String(step.params.serial??"default").toLowerCase(),mode:"exclusive"});
  if (typeof step.params.mutex==="string" && /^[a-zA-Z0-9_.:-]{1,120}$/.test(step.params.mutex)) locks.push({key:"mutex:"+step.params.mutex.toLowerCase(),mode:"exclusive"});
  return locks;
}

export function formatResponseComment(
  response: GwwResponse,
  limits: { maxChars: number; maxBytes: number },
): string {
  const statusBadge =
    response.status === "succeeded"
      ? "✅ SUCCEEDED"
      : response.status === "partial"
        ? "⚠️ PARTIAL"
        : response.status === "rejected"
          ? "🚫 REJECTED"
          : response.status === "interrupted"
            ? "🛑 INTERRUPTED"
            : "❌ FAILED";

  const lines: string[] = [
    `### ${statusBadge} · \`${response.request_id}\` (${response.duration_ms} ms)`,
    "",
    `- **Session**: \`${response.session_id}\` · **Thread**: #${response.thread_issue} · **Worker**: \`${response.worker}\``,
    `- **Steps**: ${response.steps.length} total (${response.steps.filter((s) => s.status === "succeeded").length} ok, ${response.steps.filter((s) => s.status !== "succeeded").length} non-ok)`,
  ];

  if (response.next_thread) {
    lines.push(
      `- **Thread Rotated → Continue in Issue #${response.next_thread.issue_number}** (${response.next_thread.reason})`,
    );
  }

  lines.push("", "| Step | Op | Workspace | Status | Duration | Notes |", "| --- | --- | --- | --- | ---: | --- |");
  for (const s of response.steps) {
    const notes: string[] = [];
    if (s.exit_code !== undefined && s.exit_code !== null) notes.push(`exit=${s.exit_code}`);
    if (s.blob_id) notes.push(`blob:\`${s.blob_id}\``);
    if (s.job_id) notes.push(`job:\`${s.job_id}\``);
    if (s.truncated) notes.push("truncated");
    if (s.error) notes.push(s.error.slice(0, 80).replace(/\|/g, "\\|").replace(/\n/g, " "));
    lines.push(
      `| \`${s.id}\` | \`${s.op}\` | \`${s.workspace ?? "-"}\` | \`${s.status}\` | ${s.duration_ms}ms | ${notes.join(", ") || "-"} |`,
    );
  }

  const headerMd = lines.join("\n");
  const buildWithPayload = (resp: GwwResponse) =>
    `${headerMd}\n\n\`\`\`gww-response\n${JSON.stringify(resp, null, 2)}\n\`\`\`\n`;

  let candidate = buildWithPayload(response);
  if (candidate.length <= limits.maxChars && Buffer.byteLength(candidate, "utf8") <= limits.maxBytes) {
    return candidate;
  }

  // Shrink step outputs progressively so JSON block stays valid and strictly inside GitHub limits.
  const cloned: GwwResponse = structuredClone(response);
  let perStepCap = Math.max(1200, Math.floor((limits.maxChars - headerMd.length - 4000) / Math.max(1, cloned.steps.length)));

  for (let round = 0; round < 5; round++) {
    for (const s of cloned.steps) {
      if (typeof s.preview === "string" && s.preview.length > perStepCap) {
        s.preview = `${s.preview.slice(0, Math.floor(perStepCap * 0.65))}\n...[trimmed to fit GitHub comment budget; use blob.read]...\n${s.preview.slice(-Math.floor(perStepCap * 0.25))}`;
        s.truncated = true;
      }
      if (s.output !== undefined) {
        const serialized = typeof s.output === "string" ? s.output : JSON.stringify(s.output);
        if (serialized.length > perStepCap) {
          s.output = `${serialized.slice(0, Math.floor(perStepCap * 0.65))}\n...[trimmed; use blob.read ${s.blob_id ?? ""}]...\n${serialized.slice(-Math.floor(perStepCap * 0.25))}`;
          s.truncated = true;
        }
      }
    }
    candidate = buildWithPayload(cloned);
    if (candidate.length <= limits.maxChars && Buffer.byteLength(candidate, "utf8") <= limits.maxBytes) {
      return candidate;
    }
    perStepCap = Math.max(256, Math.floor(perStepCap * 0.5));
  }

  // Final hard safeguard: strip inline output bodies while keeping full metadata & blob IDs.
  for (const s of cloned.steps) {
    if (s.output !== undefined) {
      s.output = s.blob_id ? `[stored in local blob ${s.blob_id}; call blob.read]` : "[omitted due to comment budget]";
      s.truncated = true;
    }
    if (s.preview && s.preview.length > 300) {
      s.preview = `${s.preview.slice(0, 300)}...`;
      s.truncated = true;
    }
  }
  return buildWithPayload(cloned);
}
