import http from "node:http";
import type { GwwControlEvent } from "../shared/protocol.js";
import type { BlobStore } from "./blob-store.js";
import type { GwwEngine } from "./engine.js";
import type { PolicyEngine } from "./policy.js";
import type { AuditLogger } from "./redactor.js";
import type { StateDb } from "./state-db.js";

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    if (chunks.reduce((sum, c) => sum + c.length, 0) > 1024 * 1024) {
      throw new Error("Body too large");
    }
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

export class ControlServer {
  private readonly host: string;
  private readonly port: number;
  private readonly token: string;
  private readonly engine: GwwEngine;
  private readonly db: StateDb;
  private readonly policy: PolicyEngine;
  private readonly blobStore: BlobStore;
  private readonly logger: AuditLogger;
  private readonly sseClients = new Set<http.ServerResponse>();
  private server: http.Server | null = null;

  constructor(opts: {
    host: string;
    port: number;
    token: string;
    engine: GwwEngine;
    db: StateDb;
    policy: PolicyEngine;
    blobStore: BlobStore;
    logger: AuditLogger;
  }) {
    this.host = opts.host;
    this.port = opts.port;
    this.token = opts.token;
    this.engine = opts.engine;
    this.db = opts.db;
    this.policy = opts.policy;
    this.blobStore = opts.blobStore;
    this.logger = opts.logger;

    this.engine.events.on("event", (ev: GwwControlEvent) => this.broadcast(ev));
  }

  private broadcast(ev: GwwControlEvent): void {
    const line = `data: ${JSON.stringify(ev)}\n\n`;
    for (const res of this.sseClients) {
      try {
        res.write(line);
      } catch {
        this.sseClients.delete(res);
      }
    }
  }

  private sendJson(res: http.ServerResponse, status: number, data: unknown): void {
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(JSON.stringify(data));
  }

  private isAuthorized(req: http.IncomingMessage): boolean {
    const auth = req.headers.authorization ?? "";
    return auth === `Bearer ${this.token}`;
  }

  async start(): Promise<void> {
    this.server = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? "/", `http://${this.host}:${this.port}`);
        const method = req.method ?? "GET";

        if (url.pathname === "/health" && method === "GET") {
          this.sendJson(res, 200, { ok: true, worker: this.engine.getTelemetry().worker_name });
          return;
        }

        if (!this.isAuthorized(req)) {
          this.sendJson(res, 401, { error: "Unauthorized" });
          return;
        }

        if (url.pathname === "/api/state" && method === "GET") {
          this.sendJson(res, 200, {
            telemetry: this.engine.getTelemetry(),
            requests: this.db.listRequests(50),
            workspaces: this.db.listWorkspaces(),
            pending_workspaces: this.db.listPendingWorkspaceRequests(),
            slack_channels: this.db.listSlackChannels(),
            pending_channels: this.db.listPendingChannelBindRequests(),
            threads: this.db.listOpenThreads(),
          });
          return;
        }

        if (url.pathname === "/api/events" && method === "GET") {
          res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache",
            connection: "keep-alive",
          });
          res.write(`data: ${JSON.stringify({ type: "snapshot", telemetry: this.engine.getTelemetry() })}\n\n`);
          this.sseClients.add(res);
          req.on("close", () => this.sseClients.delete(res));
          return;
        }

        if (url.pathname.startsWith("/api/requests/") && method === "GET") {
          const reqId = decodeURIComponent(url.pathname.slice("/api/requests/".length));
          const detail = this.db.getRequest(reqId);
          if (!detail) {
            this.sendJson(res, 404, { error: "Request not found" });
            return;
          }
          this.sendJson(res, 200, detail);
          return;
        }

        if (url.pathname.startsWith("/api/blobs/") && method === "GET") {
          const blobId = decodeURIComponent(url.pathname.slice("/api/blobs/".length));
          const info = this.blobStore.getInfo(blobId);
          if (!info) {
            this.sendJson(res, 404, { error: "Blob not found" });
            return;
          }
          const offset = Number(url.searchParams.get("offset") ?? "1");
          const lines = Number(url.searchParams.get("lines") ?? "150");
          if (info.encoding === "binary") {
            this.sendJson(res, 200, { info, slice: null });
          } else {
            const slice = this.blobStore.readTextSlice({ blobId, offsetLine: offset, maxLines: lines, maxChars: 12_000 });
            this.sendJson(res, 200, { info, slice });
          }
          return;
        }

        if (url.pathname === "/api/control/pause" && method === "POST") {
          this.engine.pause();
          this.sendJson(res, 200, { ok: true, telemetry: this.engine.getTelemetry() });
          return;
        }

        if (url.pathname === "/api/control/resume" && method === "POST") {
          this.engine.resume();
          this.sendJson(res, 200, { ok: true, telemetry: this.engine.getTelemetry() });
          return;
        }

        if (url.pathname === "/api/control/poll-now" && method === "POST") {
          this.engine.triggerPollNow();
          this.sendJson(res, 200, { ok: true, telemetry: this.engine.getTelemetry() });
          return;
        }

        if (url.pathname === "/api/control/kill" && method === "POST") {
          const body: Record<string, unknown> = await readJsonBody(req).catch(() => ({}));
          const targetId = typeof body.request_id === "string" ? body.request_id : undefined;
          const result = await this.engine.killCurrent(targetId);
          this.sendJson(res, 200, result);
          return;
        }

        if (url.pathname === "/api/slack/reconnect" && method === "POST") {
          await this.engine.reconnectSlack();
          this.sendJson(res, 200, { ok: true, telemetry: this.engine.getTelemetry() });
          return;
        }

        if (url.pathname === "/api/slack/channels/bind" && method === "POST") {
          const body = await readJsonBody(req);
          const channelId = String(body.channel_id ?? "").trim();
          const name = String(body.name ?? channelId).trim();
          const workspace = String(body.workspace ?? "*").trim();
          if (!channelId) {
            this.sendJson(res, 400, { error: "channel_id is required" });
            return;
          }
          if (workspace !== "*" && workspace !== "f-read" && !this.db.getWorkspace(workspace)) {
            this.sendJson(res, 400, { error: `Unknown workspace '${workspace}'` });
            return;
          }
          this.db.upsertSlackChannel({ channel_id: channelId, name, workspace, updated_at: Date.now() });
          this.broadcast({ type: "telemetry", telemetry: this.engine.getTelemetry() });
          this.sendJson(res, 200, { ok: true, slack_channels: this.db.listSlackChannels() });
          return;
        }

        if (url.pathname === "/api/slack/channels/remove" && method === "POST") {
          const body = await readJsonBody(req);
          this.db.deleteSlackChannel(String(body.channel_id ?? "").trim());
          this.broadcast({ type: "telemetry", telemetry: this.engine.getTelemetry() });
          this.sendJson(res, 200, { ok: true, slack_channels: this.db.listSlackChannels() });
          return;
        }

        if (url.pathname === "/api/slack/channels/resolve-pending" && method === "POST") {
          const body = await readJsonBody(req);
          const id = Number(body.id);
          const decision = body.approve === true ? "approved" : "denied";
          const row = this.db.resolvePendingChannelBindRequest(id, decision);
          if (!row) {
            this.sendJson(res, 404, { error: "Pending channel bind request not found" });
            return;
          }
          if (decision === "approved") {
            if (row.workspace !== "*" && row.workspace !== "f-read" && !this.db.getWorkspace(row.workspace)) {
              this.sendJson(res, 400, { error: `Unknown workspace '${row.workspace}'` });
              return;
            }
            this.db.upsertSlackChannel({
              channel_id: row.channel_id,
              name: row.name,
              workspace: row.workspace,
              updated_at: Date.now(),
            });
          }
          this.broadcast({
            type: "workspaces_updated",
            workspaces: this.db.listWorkspaces(),
            pending: this.db.listPendingWorkspaceRequests(),
          });
          this.sendJson(res, 200, {
            ok: true,
            slack_channels: this.db.listSlackChannels(),
            pending_channels: this.db.listPendingChannelBindRequests(),
          });
          return;
        }

        if (url.pathname === "/api/workspaces/add" && method === "POST") {
          const body = await readJsonBody(req);
          const ws = await this.policy.authorizeWorkspaceLocal({
            workspace_id: String(body.workspace_id ?? "").trim(),
            path: String(body.path ?? "").trim(),
            mode: body.mode === "readonly" ? "readonly" : "readwrite",
            allow_exec: body.allow_exec !== false,
            authorized_by: "local-control",
          });
          this.broadcast({
            type: "workspaces_updated",
            workspaces: this.db.listWorkspaces(),
            pending: this.db.listPendingWorkspaceRequests(),
          });
          this.sendJson(res, 200, { ok: true, workspace: ws });
          return;
        }

        if (url.pathname === "/api/workspaces/remove" && method === "POST") {
          const body = await readJsonBody(req);
          await this.policy.removeWorkspaceLocal(String(body.workspace_id ?? "").trim());
          this.broadcast({
            type: "workspaces_updated",
            workspaces: this.db.listWorkspaces(),
            pending: this.db.listPendingWorkspaceRequests(),
          });
          this.sendJson(res, 200, { ok: true });
          return;
        }

        if (url.pathname === "/api/workspaces/resolve-pending" && method === "POST") {
          const body = await readJsonBody(req);
          const id = Number(body.id);
          const decision = body.approve === true ? "approved" : "denied";
          const row = this.db.resolvePendingWorkspaceRequest(id, decision);
          if (!row) {
            this.sendJson(res, 404, { error: "Pending request not found" });
            return;
          }
          let ws = null;
          if (decision === "approved") {
            ws = await this.policy.authorizeWorkspaceLocal({
              workspace_id: row.workspace_id,
              path: row.path,
              authorized_by: "local-approval",
            });
          }
          this.broadcast({
            type: "workspaces_updated",
            workspaces: this.db.listWorkspaces(),
            pending: this.db.listPendingWorkspaceRequests(),
          });
          this.sendJson(res, 200, { ok: true, workspace: ws });
          return;
        }

        this.sendJson(res, 404, { error: "Not found" });
      } catch (err) {
        this.logger.log("error", `Control API error: ${(err as Error).message}`);
        this.sendJson(res, 400, { error: (err as Error).message });
      }
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.port, this.host, () => resolve());
    });
    this.logger.log("info", `Control API listening on http://${this.host}:${this.port}`);
  }

  async close(): Promise<void> {
    for (const res of this.sseClients) {
      try {
        res.end();
      } catch {}
    }
    this.sseClients.clear();
    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = null;
    }
  }
}
