import path from "node:path";
import { BlobStore } from "./blob-store.js";
import { loadConfig, loadOrCreateLocalControlToken } from "./config.js";
import { GwwEngine } from "./engine.js";
import { StepExecutor } from "./executor.js";
import { RestGitHubClient } from "./github-client.js";
import { NativeRuntime } from "./native-runtime.js";
import { GlobalResourceLockManager } from "./lock-manager.js";
import { PolicyEngine } from "./policy.js";
import { AuditLogger, Redactor } from "./redactor.js";
import { ControlServer } from "./server.js";
import { SlackTransport } from "./slack-transport.js";
import { StateDb } from "./state-db.js";

function formatTerminalLine(level: "info" | "warn" | "error", ts: number, message: string): string {
  const time = new Date(ts).toISOString().slice(11, 19);
  const plain = `[${time}] [${level.toUpperCase()}] ${message}`;
  if (!process.stdout.isTTY) return `${plain}\n`;
  let color = "37";
  if (level === "error") color = "31";
  else if (level === "warn") color = "33";
  else if (message.includes("[SLACK RECV]")) color = "36";
  else if (message.includes("[SLACK REPLY]") || message.includes("[SLACK WSS] Connected")) color = "32";
  else if (message.includes("[SLACK UPLOAD]")) color = "35";
  return `\x1b[${color}m${plain}\x1b[0m\n`;
}

async function main(): Promise<void> {
  const configPath = process.env.GWW_CONFIG ?? path.resolve("config.toml");
  const config = loadConfig(configPath);
  const localToken = loadOrCreateLocalControlToken(config.logging.state_dir);

  const redactor = new Redactor();
  redactor.registerSecret(localToken);

  let engineRef: GwwEngine | null = null;
  let restartCore: () => void = () => {};
  const logger = new AuditLogger(config.logging.logs_dir, redactor, (level, ts, message) => {
    engineRef?.emitEvent({ type: "log", level, ts, message });
    process.stdout.write(formatTerminalLine(level, ts, message));
  });

  const db = new StateDb(path.join(config.logging.state_dir, "worker.db"));
  const policy = new PolicyEngine({ config, db, logger });
  const runtime = new NativeRuntime({ db, policy, stateDir: config.logging.state_dir, pythonPath: config.tools.python_path });
  if (runtime.supervisorPath) logger.log("info", `Windows Job Object supervisor ready: ${runtime.supervisorPath}`);
  const blobStore = new BlobStore({
    dir: config.blobs.dir,
    maxTotalBytes: config.blobs.max_total_bytes,
    ttlDays: config.blobs.ttl_days,
    inlineMaxChars: config.blobs.inline_step_max_chars,
    maxWireBytes: config.slack.max_wire_bytes,
    db,
    redactor,
    logger,
  });
  const github = new RestGitHubClient({ config, db, redactor, logger });
  const executor = new StepExecutor({
    config,
    db,
    runtime,
    policy,
    blobStore,
    redactor,
    logger,
    onWorkspacesChanged: () => {
      engineRef?.emitEvent({
        type: "workspaces_updated",
        workspaces: db.listWorkspaces(),
        pending: db.listPendingWorkspaceRequests(),
      });
    },
  });

  const globalLocks = new GlobalResourceLockManager();
  const engine = new GwwEngine({
    config,
    db,
    github,
    policy,
    blobStore,
    executor,
    redactor,
    logger,
    globalLocks,
    onRestart: process.env.GWW_SUPERVISED === "1" ? () => restartCore() : undefined,
  });
  engineRef = engine;

  const slack = new SlackTransport({
    config,
    db,
    blobStore,
    redactor,
    logger,
    onRequest: (params) => engine.executeSlackRequest(params),
    isPaused: () => engine.isPaused(),
    onConnected: () => {
      void engine.drainOutbox();
    },
    onStatusChanged: () => engine.emitEvent({ type: "telemetry", telemetry: engine.getTelemetry() }),
  });
  engine.attachSlack(slack);

  const server = new ControlServer({
    host: config.worker.control_host,
    port: config.worker.control_port,
    token: localToken,
    engine,
    db,
    policy,
    blobStore,
    logger,
  });

  let shuttingDown = false;
  const shutdown = async (sig: string, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.log("info", `Received ${sig}; shutting down GWW Core cleanly`);
    engine.stop();
    await runtime.cancelAllJobs();
    await server.close();
    db.close();
    process.exit(exitCode);
  };
  restartCore = () => void shutdown("worker.restart", 75);

  await server.start();
  await engine.start();
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("GWW Core fatal error:", err);
  process.exit(1);
});
