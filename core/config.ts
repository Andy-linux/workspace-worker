import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { z } from "zod";

const WorkspaceEntrySchema = z.object({
  path: z.string().min(1),
  mode: z.enum(["readwrite", "readonly"]).default("readwrite"),
  allow_exec: z.boolean().default(true),
});

const SlackChannelEntrySchema = z.object({
  name: z.string().min(1),
  workspace: z.string().min(1).default("*"),
});

export const ConfigSchema = z.object({
  worker: z.object({
    name: z.string().min(1).default("worker"),
    control_host: z.string().default("127.0.0.1"),
    control_port: z.number().int().min(1024).max(65535).default(8788),
    max_parallel_steps: z.number().int().min(1).max(16).default(4),
    max_concurrent_requests: z.number().int().min(1).max(16).default(8),
    default_step_timeout_seconds: z.number().int().min(1).max(600).default(30),
    max_step_timeout_seconds: z.number().int().min(5).max(600).default(180),
    inline_wait_seconds: z.number().int().min(1).max(120).default(25),
  }),
  slack: z
    .object({
      enabled: z.boolean().default(true),
      workspace_domain: z.string().default(""),
      app_id: z.string().default(""),
      allowed_users: z.array(z.string().min(1)).default([]),
      max_wire_bytes: z.number().int().min(2000).max(10000).default(10000),
      inline_max_chars: z.number().int().min(1000).max(12000).default(3500),
      min_channel_write_gap_ms: z.number().int().min(100).default(1050),
      min_global_write_gap_ms: z.number().int().min(50).default(250),
      upload_blobs_to_slack: z.boolean().default(true),
      reply_in_thread: z.boolean().default(true),
      add_status_reactions: z.boolean().default(true),
      channels: z.record(SlackChannelEntrySchema).default({}),
    })
    .default({}),
  github: z.object({
    enabled: z.boolean().default(false),
    repository: z.string().regex(/^[^/]+\/[^/]+$/),
    repository_id: z.number().int().min(0).default(0),
    allowed_authors: z.array(z.string().min(1)).min(1),
    hot_interval_ms: z.number().int().min(1000).default(2000),
    hot_window_ms: z.number().int().min(5000).default(90000),
    active_interval_ms: z.number().int().min(1000).default(5000),
    active_window_ms: z.number().int().min(10000).default(600000),
    warm_interval_ms: z.number().int().min(2000).default(15000),
    warm_window_ms: z.number().int().min(30000).default(1800000),
    idle_interval_ms: z.number().int().min(5000).default(60000),
    min_write_gap_ms: z.number().int().min(100).default(1200),
    write_budget_warn_per_hour: z.number().int().min(10).default(250),
    write_budget_soft_cap_per_hour: z.number().int().min(10).default(300),
    max_turns_per_thread: z.number().int().min(1).default(12),
    max_thread_chars: z.number().int().min(4000).default(80000),
    max_comment_chars: z.number().int().min(4000).max(62000).default(45000),
    max_comment_bytes: z.number().int().min(4000).max(64000).default(56000),
  }),
  tools: z.object({
    adb_path: z.string().min(1),
    dotnet_path: z.string().min(1),
    python_path: z.string().min(1).optional(),
  }),
  policy: z.object({
    approval_mode: z.enum(["auto"]).default("auto"),
    f_drive_readonly_enabled: z.boolean().default(true),
    f_drive_root: z.string().default(path.resolve(".")),
    f_drive_max_glob_depth: z.number().int().min(1).max(10).default(4),
    f_drive_max_glob_entries: z.number().int().min(10).max(2000).default(200),
    allow_remote_workspace_register: z.boolean().default(false),
    sensitive_path_patterns: z.array(z.string()).default([]),
  }),
  blobs: z.object({
    dir: z.string().min(1),
    max_total_bytes: z.number().int().min(1024 * 1024).default(536870912),
    ttl_days: z.number().int().min(1).default(14),
    inline_step_max_chars: z.number().int().min(1000).default(18000),
  }),
  logging: z.object({
    state_dir: z.string().min(1),
    logs_dir: z.string().min(1),
    redact_secrets: z.boolean().default(true),
  }),
  workspaces: z.record(WorkspaceEntrySchema).default({}),
});

export type GwwConfig = z.infer<typeof ConfigSchema>;

export function loadConfig(configPath = path.resolve("config.toml")): GwwConfig {
  const raw = fs.readFileSync(configPath, "utf8");
  const parsed = parseToml(raw);
  const cfg = ConfigSchema.parse(parsed);
  fs.mkdirSync(cfg.logging.state_dir, { recursive: true });
  fs.mkdirSync(cfg.logging.logs_dir, { recursive: true });
  fs.mkdirSync(cfg.blobs.dir, { recursive: true });
  return cfg;
}

export function loadOrCreateLocalControlToken(stateDir: string): string {
  const tokenPath = path.join(stateDir, ".local-token");
  if (fs.existsSync(tokenPath)) {
    const existing = fs.readFileSync(tokenPath, "utf8").trim();
    if (existing.length >= 32) return existing;
  }
  const token = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(tokenPath, `${token}\n`, { encoding: "utf8", mode: 0o600 });
  return token;
}
