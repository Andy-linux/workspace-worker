import { slackWirePayload, serializedSlackWire } from "./slack-codec.js";
import fs from "node:fs";
import path from "node:path";
import { SocketModeClient } from "@slack/socket-mode";
import type { KnownBlock } from "@slack/types";
import { WebClient, WebClientEvent } from "@slack/web-api";
import type {
  GwwNormalizedRequest,
  GwwResponse,
  GwwSlackFileSummary,
  SlackLifecycleState,
} from "../shared/protocol.js";
import { PROTOCOL_VERSION, classifyRequestSideEffect, sha256Hex } from "../shared/protocol.js";
import type { BlobStore } from "./blob-store.js";
import type { GwwConfig } from "./config.js";
import type { AuditLogger, Redactor } from "./redactor.js";
import {
  extractSlackGwwRequest,
  formatSlackResponseBlocks,
  type BlobMaterializer,
  type SlackBlock,
} from "./slack-codec.js";
import { loadSlackSecrets } from "./slack-secrets.js";
import type { StateDb } from "./state-db.js";

export type SlackStatusSnapshot = {
  enabled: boolean;
  connected: boolean;
  lifecycle: SlackLifecycleState;
  bot_user_id: string | null;
  team: string | null;
  ws_reconnects: number;
  last_event_at: number | null;
  last_downlink_ms: number | null;
  error: string | null;
};

export type SlackMessageEvent = {
  type?: string;
  subtype?: string;
  channel?: string;
  user?: string;
  bot_id?: string;
  text?: string;
  blocks?: SlackBlock[];
  ts?: string;
  thread_ts?: string;
};

export type SlackOutboxReplyPayload = {
  channel_id: string;
  channel_name: string;
  thread_ts?: string;
  message_ts?: string;
  response: GwwResponse;
  uploaded_files?: GwwSlackFileSummary[];
  attempted_upload_keys?: string[];
};

export type AdmittedSlackAction =
  | { action: "ignore" }
  | { action: "duplicate"; channelId: string; messageTs: string }
  | { action: "duplicate_request"; channelId: string; messageTs: string; threadTs: string; channelName:string; request:GwwNormalizedRequest }
  | { action: "unbound"; channelId: string; messageTs: string; threadTs: string }
  | { action: "invalid"; channelId: string; messageTs: string; threadTs: string; error: string }
  | { action: "paused"; channelId: string; messageTs: string; threadTs: string; requestId: string }
  | {
      action: "execute";
      request: GwwNormalizedRequest;
      channelId: string;
      channelName: string;
      messageTs: string;
      threadTs: string;
      downlinkDelayMs: number;
    };

export class SlackRateLimitError extends Error {
  readonly retryAfterMs: number;
  constructor(message: string, retryAfterSec: number) {
    super(message);
    this.name = "SlackRateLimitError";
    this.retryAfterMs = Math.max(1000, Math.ceil(retryAfterSec * 1000));
  }
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

function extractRetryAfterSec(err: unknown): number {
  if (!err || typeof err !== "object") return 0;
  const e = err as { retryAfter?: number; data?: { retry_after?: number }; headers?: Record<string, string> };
  const direct = Number(e.retryAfter ?? e.data?.retry_after ?? e.headers?.["retry-after"] ?? 0);
  return Number.isFinite(direct) && direct > 0 ? direct : 0;
}

export class SlackTransport {
  private readonly config: GwwConfig;
  private readonly db: StateDb;
  private readonly blobStore: BlobStore;
  private readonly redactor: Redactor;
  private readonly logger: AuditLogger;
  private readonly onRequest: (params: {
    request: GwwNormalizedRequest;
    channelId: string;
    channelName: string;
    messageTs: string;
    threadTs: string;
    downlinkDelayMs: number;
    alreadyAccepted?: boolean;
  }) => Promise<GwwResponse>;
  private readonly isPaused?: () => boolean;
  private readonly onConnected?: () => void;
  private readonly onStatusChanged?: () => void;

  private socketClient: SocketModeClient | null = null;
  private webClient: WebClient | null = null;

  private lifecycle: SlackLifecycleState = "disconnected";
  private botUserId: string | null = null;
  private teamName: string | null = null;
  private wsReconnects = 0;
  private hasConnectedOnce = false;
  private lastEventAt: number | null = null;
  private lastDownlinkMs: number | null = null;
  private lastError: string | null = null;
  private stopped = false;

  // Lightweight per-channel write serialization (respects Slack's 1 msg/sec per channel norm)
  private globalNextWriteAt = 0;
  private readonly channelNextWriteAt = new Map<string, number>();
  private readonly writeChains=new Map<string,Promise<void>>();
  private catchupTimer?:NodeJS.Timeout;
  private catchupAttempt=0;
  private catchupRunning?:Promise<number>;

  constructor(opts: {
    config: GwwConfig;
    db: StateDb;
    blobStore: BlobStore;
    redactor: Redactor;
    logger: AuditLogger;
    onRequest: SlackTransport["onRequest"];
    isPaused?: () => boolean;
    onConnected?: () => void;
    onStatusChanged?: () => void;
    webClient?: WebClient;
  }) {
    this.config = opts.config;
    this.db = opts.db;
    this.blobStore = opts.blobStore;
    this.redactor = opts.redactor;
    this.logger = opts.logger;
    this.onRequest = opts.onRequest;
    this.isPaused = opts.isPaused;
    this.onConnected = opts.onConnected;
    this.onStatusChanged = opts.onStatusChanged;
    if (opts.webClient) {
      this.webClient = opts.webClient;
    }
    this.lifecycle = this.config.slack.enabled ? "disconnected" : "disabled";
  }

  getStatus(): SlackStatusSnapshot {
    const wsActive = this.socketClient?.websocket ? this.socketClient.websocket.isActive() : true;
    const connected = this.lifecycle === "connected" && wsActive;
    return {
      enabled: this.config.slack.enabled,
      connected,
      lifecycle: this.lifecycle,
      bot_user_id: this.botUserId,
      team: this.teamName,
      ws_reconnects: this.wsReconnects,
      last_event_at: this.lastEventAt,
      last_downlink_ms: this.lastDownlinkMs,
      error: this.lastError,
    };
  }

  bootstrapChannels(): void {
    const now = Date.now();
    for (const [channelId, entry] of Object.entries(this.config.slack.channels)) {
      if (!this.db.getSlackChannel(channelId)) {
        this.db.upsertSlackChannel({
          channel_id: channelId,
          name: entry.name,
          workspace: entry.workspace,
          updated_at: now,
        });
      }
    }
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.bootstrapChannels();
    if (!this.config.slack.enabled) {
      this.lifecycle = "disabled";
      this.lastError = "Disabled in config.toml";
      this.onStatusChanged?.();
      return;
    }

    const secrets = await loadSlackSecrets(this.config.logging.state_dir);
    if (!secrets?.app_token || !secrets?.bot_token) {
      this.lifecycle = "disconnected";
      this.lastError = !secrets?.app_token
        ? "Missing Slack App-Level Token (xapp-); run scripts/set-slack-tokens.ps1"
        : "Missing Slack Bot OAuth Token (xoxb-); install app to workspace and run scripts/set-slack-tokens.ps1";
      this.logger.log("warn", `[SLACK] ${this.lastError}`);
      this.onStatusChanged?.();
      return;
    }

    this.redactor.registerSecret(secrets.app_token);
    this.redactor.registerSecret(secrets.bot_token);

    this.webClient = new WebClient(secrets.bot_token, {
      maxRequestConcurrency: 8, retryConfig: {retries:0},
      timeout:20000,rejectRateLimitedCalls:true,
    });
    this.webClient.on(WebClientEvent.RATE_LIMITED, (retryAfterSec: number) => {
      const waitSec = Number(retryAfterSec) || 1;
      const until = Date.now() + waitSec * 1000;
      this.globalNextWriteAt = Math.max(this.globalNextWriteAt, until);
      this.logger.log("warn", `[SLACK API] Rate limited (429); backing off ${waitSec}s per Retry-After`);
    });

    const auth = await this.webClient.auth.test();
    this.botUserId = typeof auth.user_id === "string" ? auth.user_id : null;
    this.teamName = typeof auth.team === "string" ? auth.team : this.config.slack.workspace_domain;
    this.logger.log("info", `[SLACK] Authenticated bot user_id=${this.botUserId} team=${this.teamName}`);

    // Rely strictly on official @slack/socket-mode v3 lifecycle (ping/pong, disconnect refresh, auto-reconnect)
    this.socketClient = new SocketModeClient({
      appToken: secrets.app_token,
      autoReconnectEnabled: true, clientPingTimeout:5000, serverPingTimeout:30000,
    });

    this.socketClient.on("connecting", () => {
      this.lifecycle = "connecting";
      this.onStatusChanged?.();
    });

    this.socketClient.on("connected", () => {
      const isReconnect = this.hasConnectedOnce;
      this.hasConnectedOnce = true;
      this.lifecycle = "connected";
      this.lastError = null;
      this.logger.log(
        "info",
        `[SLACK WSS] ${isReconnect ? "Reconnected" : "Connected"} to ${this.teamName} (bot=${this.botUserId})`,
      );
      this.onStatusChanged?.();
      this.onConnected?.();
      // Sweep missed messages on BOTH startup (if prior watermark exists) and reconnect
      void this.catchUpMissedMessages().catch((err) => {
        this.logger.log("warn", `[SLACK] Catch-up error: ${(err as Error).message}`);
      });
    });

    this.socketClient.on("reconnecting", () => {
      this.lifecycle = "reconnecting";
      this.wsReconnects++;
      this.logger.log("warn", `[SLACK WSS] Reconnecting (count=${this.wsReconnects})`);
      this.onStatusChanged?.();
    });

    this.socketClient.on("disconnecting", () => {
      this.lifecycle = "disconnecting";
      this.onStatusChanged?.();
    });

    this.socketClient.on("disconnected", () => {
      this.lifecycle = "disconnected";
      this.logger.log("warn", "[SLACK WSS] Disconnected");
      this.onStatusChanged?.();
    });

    this.socketClient.on("error", (err: Error) => {
      this.lastError = this.redactor.redactText(err?.message ?? String(err));
      this.logger.log("error", `[SLACK WSS] Error: ${this.lastError}`);
      this.onStatusChanged?.();
    });

    this.socketClient.on("message", async ({ event, body, ack }) => {
      const envelopeId = typeof body?.envelope_id === "string" ? body.envelope_id : null;
      const eventId = typeof body?.event_id === "string" ? body.event_id : null;
      // Persist-Before-ACK: synchronously validate & durably commit to SQLite Inbox (~1-2ms),
      // THEN ACK to Slack (<5ms << 3,000ms deadline), THEN execute asynchronously!
      let admitted: AdmittedSlackAction = { action: "ignore" };
      try {
        admitted = this.admitIncomingEvent(event as SlackMessageEvent, { envelopeId, eventId });
      } catch (err) {
        this.logger.log("error", `[SLACK] Admission error before ACK: ${(err as Error).message}`);
        return; // Do NOT ACK if SQLite persistence failed, so Slack can redeliver
      }
      try {
        await ack();
      } catch {}
      void this.dispatchAdmittedAction(admitted).catch((err) => {
        this.logger.log("error", `[SLACK] Dispatch error: ${(err as Error).message}`);
      });
    });

    await this.socketClient.start();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if(this.catchupTimer)clearTimeout(this.catchupTimer);
    this.catchupTimer=undefined;
    this.lifecycle = "disconnected";
    if (this.socketClient) {
      try {
        await this.socketClient.disconnect();
      } catch {}
      this.socketClient = null;
    }
    this.onStatusChanged?.();
  }

  async reconnect(): Promise<void> {
    await this.stop();
    await this.start();
  }

  async catchUpMissedMessages(): Promise<number> {
    if (this.stopped || !this.webClient || this.isPaused?.()) return 0;
    if(this.catchupRunning)return this.catchupRunning;
    const run=async()=>{
      let recovered=0,failed=false,rateLimitedMs=0;
      const now=Date.now();
      const cutoff=now-14*86400000;
      const threadCutoff=now-24*3600000;
      const low=(cutoff/1000).toFixed(6);
      const latest=(now/1000).toFixed(6);
      this.db.pruneSlackEvents(cutoff);
      let repliesScanned=0;
      outer: for (const ch of this.db.listSlackChannels()) {
        const channel=ch.channel_id;
        for (const root of [undefined,...this.db.listSlackTaskThreads(channel,threadCutoff,12)]) {
          if(this.stopped)break outer;
          const key=root ? `slack_thread_ts:${channel}:${root}` : `slack_last_ts:${channel}`;
          const previous=this.db.getMeta(key);
          try {
            if (!root && !previous) {
              const seed=await this.webClient!.conversations.history({channel,limit:1,latest});
              this.db.setMeta(key,seed.messages?.[0]?.ts??latest);
              continue;
            }
            if (root && repliesScanned > 0) await sleep(250);
            if (root) repliesScanned++;
            const oldest=previous&&Number(previous)>Number(low)?previous:low;
            let cursor:string|undefined;
            let boundary=latest;
            const pending:SlackMessageEvent[]=[];
            do {
              const args={channel,oldest,latest:boundary,inclusive:false,limit:100,cursor,signal:AbortSignal.timeout(20000)};
              const page=root ? await this.webClient!.conversations.replies({...args,ts:root}) : await this.webClient!.conversations.history(args);
              if(!page.ok)throw Error("Slack catch-up page was not acknowledged");
              const messages=page.messages??[];
              for(const m of messages)if(m.ts && m.ts!==root && typeof m.text==="string")
                pending.push({type:"message",subtype:(m as {subtype?:string}).subtype,channel,user:m.user,bot_id:m.bot_id,text:m.text,blocks:m.blocks as SlackBlock[]|undefined,ts:m.ts,thread_ts:m.thread_ts??root});
              cursor=page.response_metadata?.next_cursor||undefined;
              if(!cursor && page.has_more) {
                const next=messages.at(-1)?.ts;
                if(root||!next||Number(next)>=Number(boundary))throw Error("Incomplete Slack pagination");
                boundary=next;
              } else if(!cursor)break;
            }while(true);
            pending.sort((a,b)=>Number(a.ts)-Number(b.ts));
            for(const event of pending) {
              const admitted=this.admitIncomingEvent(event,{envelopeId:null,eventId:null});
              if(admitted.action==="execute")recovered++;
              void this.dispatchAdmittedAction(admitted).catch(err=>this.logger.log("warn",String(err)));
            }
            this.db.setMeta(key,latest);
          }catch(err){
            failed=true;
            const retrySec=extractRetryAfterSec(err);
            const msg=(err as Error).message ?? String(err);
            this.logger.log("warn",`[SLACK] Catch-up will retry for ${ch.name}: ${msg}`);
            if(retrySec>0 || /rate.?limit|429/i.test(msg)) {
              rateLimitedMs=Math.max(rateLimitedMs, retrySec>0 ? retrySec*1000 : 15000);
              break outer;
            }
          }
        }
      }
      if(failed&&!this.stopped&&!this.catchupTimer) {
        const backoff=Math.min(300000,2000*2**Math.min(8,this.catchupAttempt++));
        const delay=Math.max(rateLimitedMs,backoff);
        this.catchupTimer=setTimeout(()=>{this.catchupTimer=undefined;void this.catchUpMissedMessages();},delay+Math.floor(Math.random()*250));
        this.catchupTimer.unref();
      } else if(!failed)this.catchupAttempt=0;
      return recovered;
    };
    this.catchupRunning=run();
    try{return await this.catchupRunning;}finally{this.catchupRunning=undefined;}
  }

  private paceWrite<T>(
    channelId: string,
    fn: () => Promise<T>,
    onMetrics?: (m: { paceWaitMs: number; postMs: number }) => void,
  ): Promise<T> {
    const enqueuedAt = Date.now();
    const next = (this.writeChains.get(channelId)??Promise.resolve()).then(async () => {
      const now = Date.now();
      const chWait = (this.channelNextWriteAt.get(channelId) ?? 0) - now;
      const glWait = this.globalNextWriteAt - now;
      const waitMs = Math.max(0, chWait, glWait);
      if (waitMs > 0) await sleep(waitMs);
      const callStart = Date.now();
      try {
        const res = await fn();
        const doneAt = Date.now();
        onMetrics?.({ paceWaitMs: Math.max(0, callStart - enqueuedAt), postMs: Math.max(0, doneAt - callStart) });
        this.channelNextWriteAt.set(channelId, doneAt + this.config.slack.min_channel_write_gap_ms);
        this.globalNextWriteAt = doneAt + this.config.slack.min_global_write_gap_ms;
        return res;
      } catch (err: unknown) {
        const retryAfterSec = extractRetryAfterSec(err);
        if (retryAfterSec > 0) {
          const until = Date.now() + retryAfterSec * 1000;
          this.globalNextWriteAt = Math.max(this.globalNextWriteAt, until);
          this.channelNextWriteAt.set(channelId, Math.max(this.channelNextWriteAt.get(channelId) ?? 0, until));
          throw new SlackRateLimitError(`Slack HTTP 429 rate limited; retry after ${retryAfterSec}s`, retryAfterSec);
        }
        throw err;
      }
    });
    const link=next.then(()=>{},()=>{});
    this.writeChains.set(channelId,link);
    void link.then(()=>{if(this.writeChains.get(channelId)===link)this.writeChains.delete(channelId);});
    return next;
  }

  private async addReaction(channel: string, timestamp: string, name: string): Promise<void> {
    if (!this.webClient || !this.config.slack.add_status_reactions) return;
    try {
      await this.webClient.reactions.add({ channel, timestamp, name });
    } catch {}
  }

  private async removeReaction(channel: string, timestamp: string, name: string): Promise<void> {
    if (!this.webClient || !this.config.slack.add_status_reactions) return;
    try {
      await this.webClient.reactions.remove({ channel, timestamp, name });
    } catch {}
  }

  async postMessage(
    channel: string,
    text: string,
    threadTs?: string,
    blocks?: KnownBlock[],
    marker?:string,
    onMetrics?: (m: { paceWaitMs: number; postMs: number }) => void,
  ): Promise<{ ts: string | null }> {
    if (!this.webClient) throw new Error("Slack WebClient not initialized");
    const res = await this.paceWrite(channel, () =>
      this.webClient!.chat.postMessage({...slackWirePayload(channel,text,this.config.slack.reply_in_thread?threadTs:undefined,blocks),...(marker?{metadata:{event_type:"gww_receipt",event_payload:{id:marker}}}:{})}),
      onMetrics,
    );
    return { ts: typeof res.ts === "string" ? res.ts : null };
  }

  private uploadsInFlight = 0;
  private readonly uploadWaiters: Array<() => void> = [];

  private async reserveUpload(): Promise<boolean> {
    if (this.uploadsInFlight < 2) { this.uploadsInFlight++; return true; }
    if (this.uploadWaiters.length >= 24) return false;
    return new Promise<boolean>(resolve => {
      const wake = () => { clearTimeout(timer); resolve(true); };
      const timer = setTimeout(() => {
        const idx = this.uploadWaiters.indexOf(wake);
        if (idx !== -1) this.uploadWaiters.splice(idx,1);
        resolve(false);
      }, 45000);
      this.uploadWaiters.push(wake);
    });
  }

  private releaseUpload(): void {
    const next = this.uploadWaiters.shift();
    if (next) next();
    else this.uploadsInFlight--;
  }

  async uploadFileToThread(params: {
    channel: string;
    threadTs?: string;
    filePath: string;
    filename: string;
    title?: string;
    mimeType: string;
    sizeBytes: number;
    sha256: string;
    stepId?: string;
  }): Promise<GwwSlackFileSummary | null> {
    if (!this.webClient || !fs.existsSync(params.filePath)) return null;
    if (!await this.reserveUpload()) return null;
    try {
      const data=await fs.promises.readFile(params.filePath);
      if(data.length!==params.sizeBytes||sha256Hex(data)!==params.sha256)throw Error("Attachment checksum mismatch");
      let fileId:string|undefined;
      for(let attempt=0;attempt<2;attempt++){
        let completing=false;
        try {
          const allocated=await this.webClient.files.getUploadURLExternal({filename:params.filename,length:data.length});
          fileId=allocated.file_id;
          if(!fileId||!allocated.upload_url)throw Error("Slack file ticket incomplete");
          const uploadUrl=new URL(allocated.upload_url);
          if(uploadUrl.protocol!=="https:"||uploadUrl.hostname!=="files.slack.com")throw Error("Unexpected Slack upload host");
          const posted=await fetch(uploadUrl,{method:"POST",headers:{"Content-Type":"application/octet-stream"},body:new Uint8Array(data),signal:AbortSignal.timeout(20000),redirect:"error"});
          await posted.body?.cancel();
          if(!posted.ok)throw Error("Slack file transfer HTTP "+posted.status);
          completing=true;
          const tag=`[gww] ${params.stepId??"blob"} ${params.sha256.slice(0,16)}`;
          await this.paceWrite(params.channel,()=>this.webClient!.files.completeUploadExternal({
            files:[{id:fileId!,title:params.title??params.filename}],channel_id:params.channel,
            ...(this.config.slack.reply_in_thread&&params.threadTs?{thread_ts:params.threadTs}:{}),initial_comment:tag,
          }));
          return {file_id:fileId,filename:params.filename,mime_type:params.mimeType,size_bytes:params.sizeBytes,sha256:params.sha256,step_id:params.stepId};
        }catch(err){
          this.logger.log("warn",`[SLACK UPLOAD] ${params.filename}: ${(err as Error).message}`);
          if(completing&&fileId){
            // Finalization is non-repeatable. Retrieve the existing share; never replay blindly.
            try{
              const item=await this.webClient.files.info({file:fileId});
              const shared=item.file as unknown as {shares?:Record<string,Record<string,Array<{thread_ts?:string}>>>};
              if(Object.values(shared?.shares??{}).some(channels=>(channels[params.channel]??[]).some(record=>!this.config.slack.reply_in_thread||!params.threadTs||record.thread_ts===params.threadTs)))
                return {file_id:fileId,filename:params.filename,mime_type:params.mimeType,size_bytes:params.sizeBytes,sha256:params.sha256,step_id:params.stepId};
            }catch{}
            return null;
          }
          const rate=err instanceof SlackRateLimitError?err.retryAfterMs:extractRetryAfterSec(err)*1000;
          if(rate>2000)return null;
          if(!attempt)await sleep(Math.max(rate,2000));
        }
      }
      return null;
    } finally {
      this.releaseUpload();
    }
  }

  /**
   * Durably delivers a `slack_reply` Outbox payload:
   * 1. Uploads optional binary attachments via Slack external upload (persisting file IDs for retry safety).
   * 2. Formats symmetric native Block Kit (`rich_text_preformatted`) within configured max_wire_bytes,
   *    materializing any trimmed step output into `BlobStore` BEFORE trimming (B12 invariant).
   * 3. Posts via `chat.postMessage({ text, blocks })` (zero mrkdwn/URL/HTML-entity mutation — fixes B06/B11).
   */
  async deliverOutboxReply(
    outboxId: number,
    payload: SlackOutboxReplyPayload,
    revision=1, cardTs:string|null=null, attempts=0,
  ): Promise<{ ts: string | null }> {
    const deliverStart = Date.now();
    const response: GwwResponse = structuredClone(payload.response);
    const uploadedFiles: GwwSlackFileSummary[] = [...(payload.uploaded_files ?? [])];
    const uploadedShas = new Set(uploadedFiles.map((f) => `${f.step_id ?? ""}:${f.sha256}`));
    const attempted = new Set<string>(payload.attempted_upload_keys ?? []);
    const persistUploads = () => {
      const latest = this.db.getOutbox(outboxId);
      if (latest) this.db.updateOutboxPayload(outboxId, {
        ...JSON.parse(latest.payload_json),
        uploaded_files: uploadedFiles,
        attempted_upload_keys: [...attempted],
      }, latest.revision);
    };

    const uploadStart = Date.now();
    if (this.config.slack.upload_blobs_to_slack && response.blobs.length > 0) {
      for (const blob of response.blobs) {
        const key = `${blob.step_id}:${blob.sha256}`;
        if (uploadedShas.has(key) || attempted.has(key)) continue;
        if(blob.encoding!=="binary"||!["image/png","image/jpeg"].includes(blob.mime_type))continue;
        // Record intent before external finalization, so uncertain deliveries never blindly upload again.
        attempted.add(key);
        persistUploads();
        const uploaded = await this.uploadFileToThread({
          channel: payload.channel_id,
          threadTs: payload.thread_ts,
          filePath: blob.file_path,
          filename: path.basename(blob.file_path),
          title: `${response.request_id} · ${blob.step_id} (${blob.mime_type})`,
          mimeType: blob.mime_type,
          sizeBytes: blob.size_bytes,
          sha256: blob.sha256,
          stepId: blob.step_id,
        });
        if (uploaded) {
          uploadedFiles.push(uploaded);
          uploadedShas.add(key);
          persistUploads();
        }
      }
    }
    const uploadMs = Date.now() - uploadStart;

    if (uploadedFiles.length > 0) {
      response.slack_files = uploadedFiles;
    }

    // B12 invariant: materialize full output into BlobStore BEFORE any Slack response budget trimming!
    const packStart = Date.now();
    let materializedAnyBlob = false;
    const materializeBlob: BlobMaterializer = ({ requestId, stepId, text, mimeType }) => {
      materializedAnyBlob = true;
      return this.blobStore.saveText({ requestId, stepId, text, mimeType }).blob;
    };

    const formatted = formatSlackResponseBlocks(response, {
      channelName: payload.channel_name,
      maxWireBytes: this.config.slack.max_wire_bytes - 180,
      channelId: payload.channel_id,
      threadTs: this.config.slack.reply_in_thread?payload.thread_ts:undefined,
      materializeBlob,
    });

    if (materializedAnyBlob) {
      // Persist materialized blob references into Outbox payload so retries reuse the same blob IDs
      this.db.updateOutboxPayload(outboxId, {
        ...payload,
        response: formatted.response,
        uploaded_files: uploadedFiles.length > 0 ? uploadedFiles : undefined,
        attempted_upload_keys: [...attempted],
      },revision);
    }

    const wireBytes = Buffer.byteLength(serializedSlackWire(formatted,{channelId:payload.channel_id,threadTs:this.config.slack.reply_in_thread?payload.thread_ts:undefined}),"utf8");
    const packMs = Date.now() - packStart;
    if(wireBytes>this.config.slack.max_wire_bytes)throw new Error("Internal wire budget violation");
    // Reconcile a sent post whose response was lost before making any second post.
    const marker=`gww:${outboxId}:${payload.channel_id}`;
    if(!cardTs && this.db.getOutbox(outboxId)?.pending_post) {
      let cursor:string|undefined;
      do {
        const args={channel:payload.channel_id,cursor,include_all_metadata:true,signal:AbortSignal.timeout(20000)};
        const page=payload.thread_ts&&this.config.slack.reply_in_thread ?
          await this.webClient!.conversations.replies({...args,ts:payload.thread_ts}) :
          await this.webClient!.conversations.history({...args,oldest:payload.message_ts});
        const card=page.messages?.find(m=>m.metadata?.event_type==="gww_receipt" && (m.metadata.event_payload as {id?:string}|undefined)?.id===marker && (!this.botUserId||m.user===this.botUserId));
        if(card?.ts){cardTs=card.ts;break;}
        cursor=page.response_metadata?.next_cursor||undefined;
      }while(cursor);
      if(!cardTs && this.db.getOutbox(outboxId)?.pending_post)throw Error("POST_STARTED: delivery uncertain; no duplicate post attempted");
    }
    if(this.db.getOutbox(outboxId)?.revision!==undefined && this.db.getOutbox(outboxId)?.revision!==revision)return {ts:cardTs};
    let posted:{ts:string|null};
    let paceWaitMs = 0, postMs = 0;
    const recordMetrics = (m: { paceWaitMs: number; postMs: number }) => { paceWaitMs = m.paceWaitMs; postMs = m.postMs; };
    if(cardTs) {
      await this.paceWrite(payload.channel_id,()=>this.webClient!.chat.update({channel:payload.channel_id,ts:cardTs!,text:formatted.text,blocks:formatted.blocks}), recordMetrics);
      posted={ts:cardTs};
    } else {
      this.db.markSlackPostStarted(outboxId,revision);
      try {
        posted=await this.postMessage(payload.channel_id,formatted.text,payload.thread_ts,formatted.blocks,marker, recordMetrics);
      }catch(err){
        if(err instanceof SlackRateLimitError || ["ECONNREFUSED","ENOTFOUND","EAI_AGAIN"].includes((err as NodeJS.ErrnoException).code??"") || (err as {data?:{error?:string}}).data?.error) {
          this.db.clearSlackPostStarted(outboxId,revision); throw err;
        }
        throw new Error("POST_STARTED: "+(err as Error).message);
      }
    }

    if (payload.message_ts && response.status!=="running_async") {
      const msg=payload.message_ts;
      const doneEmoji=response.status==="succeeded"?"white_check_mark":response.status==="partial"?"warning":response.status==="interrupted"?"octagonal_sign":"x";
      void this.removeReaction(payload.channel_id,msg,"eyes").then(()=>this.addReaction(payload.channel_id,msg,doneEmoji));
    }

    this.logger.audit("slack.delivery.timing", {
      request_id: response.request_id,
      channel_id: payload.channel_id,
      revision,
      is_update: Boolean(cardTs),
      wire_bytes: wireBytes,
      upload_count: uploadedFiles.length,
      upload_ms: uploadMs,
      pack_ms: packMs,
      pace_wait_ms: paceWaitMs,
      post_ms: postMs,
      total_ms: Date.now() - deliverStart,
    });
    this.logger.log(
      "info",
      `[SLACK REPLY] ${payload.channel_name} req=${response.request_id} status=${response.status} json_chars=${formatted.json.length} files=${uploadedFiles.length} dur=${response.duration_ms}ms`,
    );
    return posted;
  }

  private isAllowedUser(userId: string | undefined): boolean {
    if (!userId) return false;
    return this.config.slack.allowed_users.includes(userId);
  }

  /**
   * Synchronous Persist-Before-ACK admission step (~1-2ms):
   * validates authorization, extracts structured `event.blocks` request, claims event dedupe key,
   * and atomically inserts valid requests into SQLite `requests` (`status = 'accepted'`) BEFORE `ack()`.
   */
  admitIncomingEvent(event:SlackMessageEvent,delivery:{envelopeId:string|null;eventId?:string|null}):AdmittedSlackAction {
    return this.db.transaction(()=>this.admitTransaction(event,delivery));
  }

  private admitTransaction(
    event: SlackMessageEvent,
    delivery: { envelopeId: string | null; eventId?: string | null },
  ): AdmittedSlackAction {
    if (this.stopped) return { action: "ignore" };
    if (!event || !event.channel || !event.ts || typeof event.text !== "string") return { action: "ignore" };

    // Strict anti-loop: ignore all bot messages and non-message subtypes
    if (event.bot_id || (this.botUserId && event.user === this.botUserId)) return { action: "ignore" };
    if (event.subtype && event.subtype !== "file_share") return { action: "ignore" };

    const now = Date.now();
    const eventMs = Math.round(Number.parseFloat(event.ts) * 1000);
    if (!Number.isFinite(eventMs)||now-eventMs>14*86400000) return {action:"ignore"};
    const downlinkDelayMs = Math.max(0, now - eventMs);
    this.lastEventAt = now;
    this.lastDownlinkMs = downlinkDelayMs;

    if (!this.isAllowedUser(event.user)) {
      this.logger.audit("security.slack_unauthorized_user", {
        channel: event.channel,
        user: event.user ?? "unknown",
        ts: event.ts,
      });
      return { action: "ignore" };
    }

    const channelBinding = this.db.getSlackChannel(event.channel);
    const channelName = channelBinding?.name ?? event.channel;
    const threadTs = event.thread_ts ?? event.ts;
    const rawHash = sha256Hex(event.blocks ? JSON.stringify(event.blocks) : event.text);

    const extracted = extractSlackGwwRequest(event.text, {
      channelId: event.channel,
      messageTs: event.ts,
      threadTs,
      boundWorkspace: channelBinding?.workspace,
      blocks: event.blocks,
    });

    if (extracted.kind === "none" || extracted.kind === "response") {
      return { action: "ignore" };
    }

    const claimed = this.db.claimSlackEvent({
      channel_id: event.channel,
      message_ts: event.ts,
      event_id: delivery.eventId ?? null,
      envelope_id: delivery.envelopeId,
      body_sha256: rawHash,
      request_id: extracted.kind === "request" ? extracted.request.request_id : null,
      disposition: extracted.kind,
    });
    if (!claimed) {
      this.logger.log("info", `[SLACK] Ignored duplicate Socket Mode delivery ${event.channel}:${event.ts}`);
      return { action: "duplicate", channelId: event.channel, messageTs: event.ts };
    }


    if (!channelBinding) {
      return { action: "unbound", channelId: event.channel, messageTs: event.ts, threadTs };
    }

    if (extracted.kind === "invalid") {
      return {
        action: "invalid",
        channelId: event.channel,
        messageTs: event.ts,
        threadTs,
        error: extracted.error,
      };
    }

    const req = extracted.request;
    if (req.worker.toLowerCase() !== this.config.worker.name.toLowerCase()) {
      return { action: "ignore" };
    }

    if (this.isPaused?.()) {
      return {
        action: "paused",
        channelId: event.channel,
        messageTs: event.ts,
        threadTs,
        requestId: req.request_id,
      };
    }

    // Durably persist request in SQLite BEFORE Socket Mode ACK!
    const sideEffect = classifyRequestSideEffect(req.steps);
    const admit = this.db.acceptRequest({
      request_id: req.request_id,
      session_id: req.session_id,
      transport: "slack",
      channel_id: event.channel,
      channel_name: channelName,
      thread_ts: threadTs,
      issue_number: 0,
      comment_id: null,
      body_sha256: req.body_sha256,
      side_effect_class: sideEffect,
      context_markdown: req.context_markdown,
      payload_json: JSON.stringify(req),
      discovered_delay_ms: downlinkDelayMs,
    });
    if (!admit.accepted) {
      this.logger.log("info", `[SLACK] Skipped duplicate request_id ${req.request_id} (${admit.existingStatus})`);
      return {action:"duplicate_request",channelId:event.channel,channelName,messageTs:event.ts,threadTs,request:req};
    }

    return {
      action: "execute",
      request: req,
      channelId: event.channel,
      channelName,
      messageTs: event.ts,
      threadTs,
      downlinkDelayMs,
    };
  }

  async dispatchAdmittedAction(admitted: AdmittedSlackAction): Promise<void> {
    if (admitted.action === "ignore" || admitted.action === "duplicate") return;
    if (admitted.action==="duplicate_request"){
      const req=admitted.request,row=this.db.getRequest(req.request_id);
      const conflict=!row||row.transport!=="slack"||row.channel_id!==admitted.channelId||row.body_sha256!==req.body_sha256;
      const response:GwwResponse=conflict||!row?.result_json?{protocol:PROTOCOL_VERSION,request_id:req.request_id,
        session_id:req.session_id,thread_issue:0,worker:this.config.worker.name,status:conflict?"rejected":"running_async",
        duration_ms:0,blobs:[],steps:conflict?[{id:"dedupe",op:"comm.ping",status:"rejected",duration_ms:0,error:"REQUEST_ID_CONFLICT"}]:[]}:
        JSON.parse(row.result_json) as GwwResponse;
      // A retry has its own Slack envelope but never re-runs the original operation.
      this.db.enqueueOutbox({dedupe_key:`slack-retry:${admitted.channelId}:${admitted.messageTs}`,request_id:null,issue_number:0,action:"slack_reply",
        payload:{channel_id:admitted.channelId,channel_name:admitted.channelName,thread_ts:admitted.threadTs,message_ts:admitted.messageTs,response:{...response,blobs:[]}}});
      this.onConnected?.();
      return;
    }

    if (admitted.action === "unbound") {
      await this.addReaction(admitted.channelId, admitted.messageTs, "no_entry_sign");
      await this.postMessage(
        admitted.channelId,
        `:no_entry_sign: Channel \`${admitted.channelId}\` is not bound in GWW. Bind it in local control CLI or optional Orca panel first.`,
        admitted.threadTs,
      );
      return;
    }

    if (admitted.action === "invalid") {
      await this.addReaction(admitted.channelId, admitted.messageTs, "x");
      await this.postMessage(
        admitted.channelId,
        `:x: *INVALID REQUEST* · ${this.redactor.redactText(admitted.error)}`,
        admitted.threadTs,
      );
      return;
    }

    if (admitted.action === "paused") {
      await this.addReaction(admitted.channelId, admitted.messageTs, "double_vertical_bar");
      await this.postMessage(
        admitted.channelId,
        `:double_vertical_bar: *PAUSED* · \`${admitted.requestId}\` · Worker is paused in local control CLI or optional Orca panel; resume it and re-submit.`,
        admitted.threadTs,
      );
      return;
    }

    const { request: req, channelId, channelName, messageTs, threadTs, downlinkDelayMs } = admitted;
    this.logger.log(
      "info",
      `[SLACK RECV] ${channelName} th=${threadTs} req=${req.request_id} (${req.steps.length} steps, downlink=${downlinkDelayMs}ms)`,
    );
    this.onStatusChanged?.();
    void this.addReaction(channelId, messageTs, "eyes");

    try {
      await this.onRequest({
        request: req,
        channelId,
        channelName,
        messageTs,
        threadTs,
        downlinkDelayMs,
        alreadyAccepted: true,
      });
    } catch (err) {
      await this.removeReaction(channelId, messageTs, "eyes");
      await this.addReaction(channelId, messageTs, "x");
      await this.postMessage(
        channelId,
        `:x: *WORKER ERROR* · \`${req.request_id}\` · ${this.redactor.redactText((err as Error).message)}`,
        threadTs,
      );
    }
  }

  /**
   * Combined Persist-Before-ACK + Dispatch entry point (used by catch-up and tests).
   */
  async handleIncomingMessage(
    event: SlackMessageEvent,
    delivery: { envelopeId: string | null; eventId?: string | null },
    ackFn?: () => Promise<void>,
  ): Promise<AdmittedSlackAction> {
    const admitted = this.admitIncomingEvent(event, delivery);
    if (ackFn) await ackFn();
    await this.dispatchAdmittedAction(admitted);
    return admitted;
  }
}
