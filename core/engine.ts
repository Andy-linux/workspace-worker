import EventEmitter from "node:events";
import type {
  GwwControlEvent,
  GwwNextThread,
  GwwNormalizedRequest,
  GwwResponse,
  GwwStepResult,
  GwwTelemetry,
  PollTier,
} from "../shared/protocol.js";
import {
  PROTOCOL_VERSION,
  classifyRequestSideEffect,
  extractGwwRequest,
  formatResponseComment,
  sha256Hex,
} from "../shared/protocol.js";
import type { BlobStore } from "./blob-store.js";
import type { GwwConfig } from "./config.js";
import type { StepExecutor } from "./executor.js";
import { GitHubRateLimitError, type GitHubComment, type GitHubIssue, type GitHubTransport } from "./github-client.js";
import { GlobalResourceLockManager } from "./lock-manager.js";
import type { PolicyEngine } from "./policy.js";
import type { AuditLogger, Redactor } from "./redactor.js";
import { runStepsWithConflictScheduler } from "./scheduler.js";
import { SlackRateLimitError, type SlackOutboxReplyPayload, type SlackTransport } from "./slack-transport.js";
import type { OutboxRow, StateDb } from "./state-db.js";

function subtractSecondsIso(iso: string, seconds: number): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  return new Date(Math.max(0, ms - seconds * 1000)).toISOString();
}

const STEP_FAILURES = new Set<string>(["failed", "timeout", "cancelled", "rejected"]);

export class GwwEngine {
  readonly events = new EventEmitter();

  private readonly config: GwwConfig;
  private readonly db: StateDb;
  private readonly github: GitHubTransport;
  private readonly policy: PolicyEngine;
  private readonly blobStore: BlobStore;
  private readonly executor: StepExecutor;
  private readonly redactor: Redactor;
  private readonly logger: AuditLogger;
  private readonly globalLocks: GlobalResourceLockManager;
  private slack: SlackTransport | null = null;

  private readonly onRestart?: () => void;
  private restartRequestId: string | undefined;
  private repoId: number;
  private paused = false;
  private stopped = false;
  private lastActivityAt = Date.now();
  private lastPollAt: number | null = null;
  private nextPollAt: number | null = null;
  private pollTotal = 0;
  private poll304Count = 0;

  private readonly activeRequests = new Map<string, { startedAt: number; abort: AbortController }>();

  private loopTimer: NodeJS.Timeout | null = null;
  private readonly attachmentDeliveries = new Set<number>();
  private outboxTimer: NodeJS.Timeout | null = null;
  private allowBackgroundTimers = true;
  private drainingOutbox = false;
  private redrainNeeded = false;
  private outboxAt = 0;
  private readonly asyncSlack = new Map<string,{payload:SlackOutboxReplyPayload;started:number}>();
  private busySlots=0;
  private readonly waitSlots:Array<()=>void>=[];
  private pollingNow = false;
  private wakeupResolve: (() => void) | null = null;

  constructor(opts: {
    config: GwwConfig;
    db: StateDb;
    github: GitHubTransport;
    policy: PolicyEngine;
    blobStore: BlobStore;
    executor: StepExecutor;
    redactor: Redactor;
    logger: AuditLogger;
    globalLocks?: GlobalResourceLockManager;
    onRestart?: () => void;
  }) {
    this.config = opts.config;
    this.onRestart = opts.onRestart;
    this.db = opts.db;
    this.github = opts.github;
    this.policy = opts.policy;
    this.blobStore = opts.blobStore;
    this.executor = opts.executor;
    this.redactor = opts.redactor;
    this.logger = opts.logger;
    this.globalLocks = opts.globalLocks ?? new GlobalResourceLockManager();
    this.repoId = opts.config.github.repository_id;
    this.paused = opts.db.getMeta("worker_paused") === "1";
    this.executor.runtime.onJobComplete(job => this.finishSlackJob(job.job_id));
  }

  attachSlack(slack: SlackTransport): void {
    this.slack = slack;
  }

  async reconnectSlack(): Promise<void> {
    if (this.slack) {
      await this.slack.reconnect();
      this.emitEvent({ type: "telemetry", telemetry: this.getTelemetry() });
    }
  }

  emitEvent(ev: GwwControlEvent): void {
    this.events.emit("event", ev);
  }

  getPollTier(now = Date.now()): { tier: PollTier; baseMs: number } {
    const idleFor = now - this.lastActivityAt;
    if (idleFor <= this.config.github.hot_window_ms) {
      return { tier: "hot", baseMs: this.config.github.hot_interval_ms };
    }
    if (idleFor <= this.config.github.active_window_ms) {
      return { tier: "active", baseMs: this.config.github.active_interval_ms };
    }
    if (idleFor <= this.config.github.warm_window_ms) {
      return { tier: "warm", baseMs: this.config.github.warm_interval_ms };
    }
    return { tier: "idle", baseMs: this.config.github.idle_interval_ms };
  }

  getEffectiveIntervalMs(now = Date.now()): number {
    const { baseMs } = this.getPollTier(now);
    const rate = this.github.getRateInfo();
    const serverFloor = rate.serverPollIntervalMs ?? 0;
    const backoffRemain = rate.backoffUntil && rate.backoffUntil > now ? rate.backoffUntil - now : 0;
    return Math.max(baseMs, serverFloor, backoffRemain);
  }

  isPaused(): boolean {
    return this.paused;
  }

  getTelemetry(): GwwTelemetry {
    const now = Date.now();
    const { tier } = this.getPollTier(now);
    const rate = this.github.getRateInfo();
    const writes = this.db.getWriteCounts(now);
    const slk = this.slack?.getStatus() ?? {
      enabled: this.config.slack.enabled,
      connected: false,
      lifecycle: this.config.slack.enabled ? ("disconnected" as const) : ("disabled" as const),
      bot_user_id: null,
      team: null,
      ws_reconnects: 0,
      last_event_at: null,
      last_downlink_ms: null,
      error: null,
    };
    const firstActive = this.activeRequests.entries().next().value as
      | [string, { startedAt: number; abort: AbortController }]
      | undefined;
    return {
      worker_name: this.config.worker.name,
      repository: this.config.github.repository,
      repository_id: this.repoId,
      github_enabled: this.config.github.enabled,
      slack_enabled: slk.enabled,
      slack_connected: slk.connected,
      slack_lifecycle: slk.lifecycle,
      slack_bot_user_id: slk.bot_user_id,
      slack_team: slk.team,
      slack_ws_reconnects: slk.ws_reconnects,
      slack_last_event_at: slk.last_event_at,
      slack_last_downlink_ms: slk.last_downlink_ms,
      slack_error: slk.error,
      paused: this.paused,
      running_request_id: firstActive ? firstActive[0] : null,
      running_started_at: firstActive ? firstActive[1].startedAt : null,
      active_requests_count: this.activeRequests.size,
      poll_tier: tier,
      effective_interval_ms: this.getEffectiveIntervalMs(now),
      last_poll_at: this.lastPollAt,
      next_poll_at: this.nextPollAt,
      poll_total: this.pollTotal,
      poll_304_count: this.poll304Count,
      github_rate_remaining: rate.remaining,
      github_rate_limit: rate.limit,
      github_rate_reset_at: rate.resetAt,
      github_backoff_until: rate.backoffUntil,
      write_count_1m: writes.last1m,
      write_count_1h: writes.last1h,
      write_budget_warn_1h: this.config.github.write_budget_warn_per_hour,
      write_budget_cap_1h: this.config.github.write_budget_soft_cap_per_hour,
      outbox_pending: this.db.countPendingOutbox(),
      active_threads: this.db.listOpenThreads().length,
      requests_total: this.db.countRequests(),
    };
  }

  async start(opts?: { skipVerify?: boolean; startLoop?: boolean }): Promise<void> {
    this.stopped = false;
    this.paused = this.db.getMeta("worker_paused") === "1";
    this.allowBackgroundTimers = opts?.startLoop !== false;
    await this.policy.bootstrapWorkspaces();

    if (this.config.github.enabled && !opts?.skipVerify) {
      const repo = await this.github.verifyRepository();
      this.repoId = repo.id;
      this.db.setMeta("repository_id", String(repo.id));
      this.logger.log("info", `Verified private repository ${repo.full_name} (id=${repo.id})`);
    } else if (!this.config.github.enabled) {
      this.logger.log("info", "[GITHUB] Standby mode (polling disabled; Slack is primary)");
    }

    // P0-05 startup recovery: report interrupted mutating runs without replaying, flush outbox first!
    const recovery = this.db.recoverOnStartup(this.config.worker.name);
    if (recovery.interruptedIds.length > 0 || recovery.pendingOutbox > 0 || recovery.acceptedIds.length > 0) {
      this.logger.log("warn", "Crash recovery on startup", recovery);
      this.logger.audit("engine.recovery", recovery);
    }

    if (this.slack && this.config.slack.enabled) {
      await this.slack.start();
    }

    if (this.config.github.enabled || recovery.pendingOutbox > 0) {
      await this.drainOutbox();
    }
    for (const reqId of recovery.acceptedIds) {
      const row = this.db.getRequest(reqId);
      if (!row) continue;
      const parsed = JSON.parse(row.payload_json) as GwwNormalizedRequest;
      if (row.transport === "slack") {
        if (!row.channel_id) continue;
        if (row.side_effect_class === "readonly") {
          // Persisted before ACK prior to crash: safe to automatically execute read-only request
          await this.executeSlackRequest({
            request: parsed,
            channelId: row.channel_id,
            channelName: row.channel_name ?? row.channel_id,
            messageTs: row.thread_ts ?? "",
            threadTs: row.thread_ts ?? "",
            downlinkDelayMs: row.discovered_delay_ms ?? 0,
            alreadyAccepted: true,
          });
        } else {
          // Mutating request persisted before crash: do NOT auto-execute; notify caller cleanly via Outbox
          const note =
            "Worker restarted after accepting a mutating Slack request prior to execution. Side effects were NOT started automatically; inspect local workspace state before re-submitting.";
          const resp: GwwResponse = {
            protocol: PROTOCOL_VERSION,
            request_id: row.request_id,
            session_id: row.session_id,
            thread_issue: 0,
            worker: this.config.worker.name,
            status: "interrupted",
            duration_ms: 0,
            steps: [],
            blobs: [],
          };
          this.db.commitSlackRequestCompletionWithOutbox({
            request_id: row.request_id,
            status: "interrupted",
            result_json: JSON.stringify(resp),
            response_markdown: `### 🛑 INTERRUPTED · \`${row.request_id}\`\n\n${note}`,
            error_text: note,
            duration_ms: 0,
            outbox_payload: {
              channel_id: row.channel_id,
              channel_name: row.channel_name ?? row.channel_id,
              thread_ts: row.thread_ts ?? undefined,
              message_ts: row.thread_ts ?? undefined,
              response: resp,
            },
          });
          await this.drainOutbox();
        }
        continue;
      }
      await this.executeAcceptedRequest(parsed, row.issue_number, row.discovered_delay_ms ?? undefined);
    }

    this.emitEvent({ type: "telemetry", telemetry: this.getTelemetry() });

    if (opts?.startLoop !== false && this.config.github.enabled) {
      this.scheduleLoop();
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    if (this.outboxTimer) {
      clearTimeout(this.outboxTimer);
      this.outboxTimer = null;
    }
    for (const active of this.activeRequests.values()) {
      active.abort.abort(new Error("Worker stopping"));
    }
    this.activeRequests.clear();
    void this.slack?.stop();
    this.wakeupResolve?.();
  }

  pause(): void {
    this.paused = true;
    this.db.setMeta("worker_paused", "1");
    this.logger.log("info", "Worker paused by operator");
    this.emitEvent({ type: "telemetry", telemetry: this.getTelemetry() });
  }

  resume(): void {
    this.paused = false;
    this.db.setMeta("worker_paused", "0");
    this.lastActivityAt = Date.now();
    this.logger.log("info", "Worker resumed by operator (Hot tier)");
    this.emitEvent({ type: "telemetry", telemetry: this.getTelemetry() });
    this.triggerPollNow();
  }

  triggerPollNow(): void {
    this.lastActivityAt = Date.now();
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    this.wakeupResolve?.();
    if (!this.stopped && !this.pollingNow) {
      void this.runLoopTick();
    }
  }

  async killCurrent(targetRequestId?: string): Promise<{ killed: boolean; request_id: string | null }> {
    if (this.activeRequests.size === 0) {
      return { killed: false, request_id: null };
    }
    if (targetRequestId) {
      const entry = this.activeRequests.get(targetRequestId);
      if (!entry) return { killed: false, request_id: null };
      this.logger.log("warn", `Operator triggered KILL on running request ${targetRequestId}`);
      entry.abort.abort(new Error("Killed by operator"));
      await this.executor.cancelActiveJobs();
      this.emitEvent({ type: "telemetry", telemetry: this.getTelemetry() });
      return { killed: true, request_id: targetRequestId };
    }
    const ids = [...this.activeRequests.keys()];
    this.logger.log("warn", `Operator triggered KILL on ${ids.length} running request(s): ${ids.join(", ")}`);
    for (const entry of this.activeRequests.values()) {
      entry.abort.abort(new Error("Killed by operator"));
    }
    await this.executor.cancelActiveJobs();
    this.emitEvent({ type: "telemetry", telemetry: this.getTelemetry() });
    return { killed: true, request_id: ids[0] ?? null };
  }

  private scheduleLoop(): void {
    if (this.stopped) return;
    const delayMs = this.getEffectiveIntervalMs();
    this.nextPollAt = Date.now() + delayMs;
    this.emitEvent({ type: "telemetry", telemetry: this.getTelemetry() });
    this.loopTimer = setTimeout(() => {
      this.loopTimer = null;
      void this.runLoopTick();
    }, delayMs);
  }

  private async runLoopTick(): Promise<void> {
    if (this.stopped || this.pollingNow) return;
    this.pollingNow = true;
    try {
      await this.pollOnce();
    } catch (err) {
      this.logger.log("error", `Poll tick error: ${(err as Error).message}`);
    } finally {
      this.pollingNow = false;
      if (!this.stopped) this.scheduleLoop();
    }
  }

  private isAllowedAuthor(login: string): boolean {
    const lower = login.toLowerCase();
    return this.config.github.allowed_authors.some((a) => a.toLowerCase() === lower);
  }

  async pollOnce(): Promise<{ processedRequests: number; outboxSent: number }> {
    let processedRequests = 0;
    const outboxSent = await this.drainOutbox();

    if (this.paused) {
      return { processedRequests, outboxSent };
    }

    this.lastPollAt = Date.now();
    this.pollTotal++;

    try {
      const issuesRes = await this.github.listOpenIssues();
      if (issuesRes.notModified) {
        this.poll304Count++;
      } else {
        for (const issue of issuesRes.items) {
          processedRequests += await this.handleIssue(issue);
        }
      }

      // Poll comments for every open thread tracked in SQLite (P0-03 joint ETag + since overlap cursor)
      const openThreads = this.db.listOpenThreads();
      for (const thread of openThreads) {
        if (this.paused || this.stopped) break;
        const sinceQuery = thread.last_since ? subtractSecondsIso(thread.last_since, 2) : null;
        this.pollTotal++;
        const commentsRes = await this.github.listIssueComments(thread.issue_number, sinceQuery);
        if (commentsRes.notModified) {
          this.poll304Count++;
          continue;
        }
        let maxUpdatedAt = thread.last_since ?? "";
        for (const comment of commentsRes.items) {
          if (comment.updated_at && comment.updated_at > maxUpdatedAt) {
            maxUpdatedAt = comment.updated_at;
          }
          processedRequests += await this.handleComment(thread.issue_number, comment);
        }
        if (maxUpdatedAt && maxUpdatedAt !== thread.last_since) {
          this.db.updateThreadSince(thread.issue_number, maxUpdatedAt);
        }
      }
    } catch (err) {
      if (err instanceof GitHubRateLimitError) {
        this.logger.log("warn", err.message);
      } else {
        throw err;
      }
    }

    const extraSent = await this.drainOutbox();
    this.emitEvent({ type: "telemetry", telemetry: this.getTelemetry() });
    return { processedRequests, outboxSent: outboxSent + extraSent };
  }

  private async handleIssue(issue: GitHubIssue): Promise<number> {
    if (!this.isAllowedAuthor(issue.user_login)) {
      return 0;
    }

    const syntheticCommentId = -issue.number;
    const extracted = extractGwwRequest(issue.body, { issueNumber: issue.number, commentId: null });
    const isSessionLabeled = issue.labels.includes("gww:session");

    if (isSessionLabeled || extracted.kind === "request") {
      const sessionId = extracted.kind === "request" ? extracted.request.session_id : `issue-${issue.number}`;
      this.db.ensureThread(issue.number, sessionId);
    }

    if (extracted.kind === "none" || extracted.kind === "response") {
      return 0;
    }

    const bodyHash = extracted.kind === "request" ? extracted.request.body_sha256 : extracted.body_sha256;
    const prev = this.db.getProcessedComment(syntheticCommentId);
    if (prev && prev.body_sha256 === bodyHash) {
      return 0;
    }

    if (extracted.kind === "invalid") {
      this.db.markCommentProcessed({
        comment_id: syntheticCommentId,
        issue_number: issue.number,
        updated_at: issue.updated_at,
        body_sha256: bodyHash,
        request_id: null,
        disposition: "invalid",
      });
      this.enqueueRejectComment(issue.number, `invalid-issue-${issue.number}-${bodyHash.slice(0, 8)}`, extracted.error);
      return 1;
    }

    return await this.admitAndRun(extracted.request, {
      issueNumber: issue.number,
      commentId: syntheticCommentId,
      updatedAt: issue.updated_at,
      createdAtIso: issue.created_at,
    });
  }

  private async handleComment(issueNumber: number, comment: GitHubComment): Promise<number> {
    const rawHash = sha256Hex(comment.body);
    const prev = this.db.getProcessedComment(comment.id);
    if (prev && prev.body_sha256 === rawHash) {
      return 0;
    }

    if (!this.isAllowedAuthor(comment.user_login)) {
      this.db.markCommentProcessed({
        comment_id: comment.id,
        issue_number: issueNumber,
        updated_at: comment.updated_at,
        body_sha256: rawHash,
        request_id: null,
        disposition: "unauthorized_author",
      });
      this.logger.audit("security.unauthorized_comment", {
        issue_number: issueNumber,
        comment_id: comment.id,
        author: comment.user_login,
      });
      return 0;
    }

    const extracted = extractGwwRequest(comment.body, { issueNumber, commentId: comment.id });
    if (extracted.kind === "none" || extracted.kind === "response") {
      this.db.markCommentProcessed({
        comment_id: comment.id,
        issue_number: issueNumber,
        updated_at: comment.updated_at,
        body_sha256: rawHash,
        request_id: null,
        disposition: extracted.kind,
      });
      return 0;
    }

    if (extracted.kind === "invalid") {
      this.db.markCommentProcessed({
        comment_id: comment.id,
        issue_number: issueNumber,
        updated_at: comment.updated_at,
        body_sha256: rawHash,
        request_id: null,
        disposition: "invalid",
      });
      this.enqueueRejectComment(issueNumber, `invalid-c${comment.id}-${rawHash.slice(0, 8)}`, extracted.error);
      return 1;
    }

    return await this.admitAndRun(extracted.request, {
      issueNumber,
      commentId: comment.id,
      updatedAt: comment.updated_at,
      createdAtIso: comment.created_at,
      rawBodySha256: rawHash,
    });
  }

  private enqueueRejectComment(issueNumber: number, requestId: string, reason: string): void {
    const response: GwwResponse = {
      protocol: PROTOCOL_VERSION,
      request_id: requestId,
      session_id: `issue-${issueNumber}`,
      thread_issue: issueNumber,
      worker: this.config.worker.name,
      status: "rejected",
      duration_ms: 0,
      steps: [
        {
          id: "validate",
          op: "workspace.status",
          status: "rejected",
          duration_ms: 0,
          error: reason,
        },
      ],
      blobs: [],
    };
    const md = formatResponseComment(response, {
      maxChars: this.config.github.max_comment_chars,
      maxBytes: this.config.github.max_comment_bytes,
    });
    this.db.enqueueOutbox({
      dedupe_key: `reply:${requestId}`,
      request_id: null,
      issue_number: issueNumber,
      action: "create_comment",
      payload: { body: md },
    });
  }

  private async admitAndRun(
    req: GwwNormalizedRequest,
    meta: {
      issueNumber: number;
      commentId: number;
      updatedAt: string;
      createdAtIso: string;
      rawBodySha256?: string;
    },
  ): Promise<number> {
    if (req.worker.toLowerCase() !== this.config.worker.name.toLowerCase()) {
      this.db.markCommentProcessed({
        comment_id: meta.commentId,
        issue_number: meta.issueNumber,
        updated_at: meta.updatedAt,
        body_sha256: meta.rawBodySha256 ?? req.body_sha256,
        request_id: req.request_id,
        disposition: "wrong_worker",
      });
      return 0;
    }

    this.db.ensureThread(meta.issueNumber, req.session_id);
    const createdMs = Date.parse(meta.createdAtIso);
    const discoveredDelayMs = Number.isNaN(createdMs) ? null : Math.max(0, Date.now() - createdMs);
    const sideEffect = classifyRequestSideEffect(req.steps);

    const admit = this.db.acceptRequest({
      request_id: req.request_id,
      session_id: req.session_id,
      issue_number: meta.issueNumber,
      comment_id: meta.commentId,
      body_sha256: meta.rawBodySha256 ?? req.body_sha256,
      side_effect_class: sideEffect,
      context_markdown: req.context_markdown,
      payload_json: JSON.stringify(req),
      discovered_delay_ms: discoveredDelayMs,
      comment_updated_at: meta.updatedAt,
    });

    if (!admit.accepted) {
      this.logger.log("info", `Skipped duplicate request ${req.request_id} (status=${admit.existingStatus})`);
      return 0;
    }

    this.lastActivityAt = Date.now();
    this.emitRequestUpdate(req.request_id);
    await this.executeAcceptedRequest(req, meta.issueNumber, discoveredDelayMs ?? undefined);
    return 1;
  }

  private async acquireRequestSlot(steps:GwwNormalizedRequest["steps"]) {
    if (steps.every(s=>/^(?:comm|job|blob)\./.test(s.op)||s.op==="workspace.list"||s.op==="workspace.overview")) return ()=>{};
    if (this.busySlots >= this.config.worker.max_concurrent_requests) await new Promise<void>(resolve=>this.waitSlots.push(resolve));
    else this.busySlots++;
    return ()=>{const next=this.waitSlots.shift();if(next)next();else this.busySlots--;};
  }

  private finishSlackJob(jobId: string): void {
    for (const [requestId, item] of this.asyncSlack) {
      const {payload,started}=item;
      if (!payload.response.steps.some(s=>s.job_id===jobId)) continue;
      const next=payload.response.steps.map(step=>{
        if(step.status!=="promoted"||!step.job_id)return step;
        const job=this.executor.runtime.status(step.job_id,step.workspace);
        if(job.state==="running")return step;
        // Package the same terminal process result as an inline completion.
        return this.executor.packageJob(requestId,{id:step.id,op:step.op,workspace:step.workspace,params:{}},started,job);
      });
      if(next.some(step=>step.status==="promoted"))continue;
      this.asyncSlack.delete(requestId);
      const count=next.filter(step=>step.status==="succeeded").length;
      const status:GwwResponse["status"]=next.some(step=>step.status==="cancelled")?"interrupted":
        count===next.length?"succeeded":count?"partial":next.some(step=>step.status==="timeout")?"timeout":"failed";
      const baseResponse: GwwResponse = {...payload.response,status,duration_ms:Date.now()-started,
        steps:next,blobs:next.flatMap(step=>step.blobs??[]),
        metrics:{...payload.response.metrics!,steps_succeeded:count,steps_failed:next.filter(s => STEP_FAILURES.has(s.status)).length}};
      let response: GwwResponse;
      try {
        response=this.executor.prepareWireResponse(baseResponse,
          {channelId:payload.channel_id,channelName:payload.channel_name,threadTs:payload.thread_ts});
      } catch (err) {
        const msg=this.redactor.redactText(err instanceof Error ? err.message : String(err));
        this.logger.log("error", `[SLACK] Failed to pack async job response ${requestId}: ${msg}`);
        response={...baseResponse,status:"failed",steps:next.map(s=>({id:s.id,op:s.op,workspace:s.workspace,status:s.status,duration_ms:s.duration_ms,exit_code:s.exit_code,job_id:s.job_id,blob_id:s.blob_id,error:s.error??msg}))};
      }
      const errorText=response.status==="succeeded"?null:(response.steps.find(s=>s.error)?.error??response.status);
      this.db.commitSlackRequestCompletionWithOutbox({request_id:requestId,status:response.status,result_json:JSON.stringify(response),
        response_markdown:"",error_text:errorText,duration_ms:response.duration_ms,outbox_payload:{...payload,response}});
      this.emitRequestUpdate(requestId);
      void this.drainOutbox();
    }
  }

  async executeSlackRequest(params: {
    request: GwwNormalizedRequest;
    channelId: string;
    channelName: string;
    messageTs: string;
    threadTs: string;
    downlinkDelayMs: number;
    alreadyAccepted?: boolean;
  }): Promise<GwwResponse> {
    const { request: req, channelId, channelName, threadTs, downlinkDelayMs, alreadyAccepted } = params;
    if (this.paused) {
      return {
        protocol: PROTOCOL_VERSION,
        request_id: req.request_id,
        session_id: req.session_id,
        thread_issue: 0,
        worker: this.config.worker.name,
        status: "rejected",
        duration_ms: 0,
        steps: [{ id: "gate", op: "comm.ping", status: "rejected", duration_ms: 0, error: "Worker is paused in Orca Console" }],
        blobs: [],
      };
    }

    if (!alreadyAccepted) {
      const sideEffect = classifyRequestSideEffect(req.steps);
      const admit = this.db.acceptRequest({
        request_id: req.request_id,
        session_id: req.session_id,
        transport: "slack",
        channel_id: channelId,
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
        const existing = this.db.getRequest(req.request_id);
        const matching = existing?.transport === "slack" && existing.channel_id === channelId && existing.body_sha256 === req.body_sha256;
        if (matching && existing.result_json) return JSON.parse(existing.result_json) as GwwResponse;
        if (matching && ["accepted","running","running_async"].includes(existing.status)) {
          return {protocol:PROTOCOL_VERSION,request_id:req.request_id,session_id:req.session_id,thread_issue:0,worker:this.config.worker.name,
            status:"running_async",duration_ms:0,steps:[],blobs:[]};
        }
        return {
          protocol: PROTOCOL_VERSION,
          request_id: req.request_id,
          session_id: req.session_id,
          thread_issue: 0,
          worker: this.config.worker.name,
          status: "rejected",
          duration_ms: 0,
          steps: [{ id: "dedupe", op: "comm.ping", status: "rejected", duration_ms: 0, error: `Duplicate request_id (${admit.existingStatus})` }],
          blobs: [],
        };
      }
    }

    const releaseSlot=await this.acquireRequestSlot(req.steps);
    const start = Date.now();
    const abort = new AbortController();
    this.activeRequests.set(req.request_id, { startedAt: start, abort });
    this.db.markRequestRunning(req.request_id);
    this.lastActivityAt = start;
    this.emitRequestUpdate(req.request_id);
    this.emitEvent({ type: "telemetry", telemetry: this.getTelemetry() });

    this.logger.audit("slack.request.start", {
      request_id: req.request_id,
      channel_id: channelId,
      channel_name: channelName,
      message_ts: params.messageTs,
      thread_ts: threadTs,
      steps: req.steps.length,
      downlink_delay_ms: downlinkDelayMs,
    });

    let stepResults: GwwStepResult[] = [];
    try {
      stepResults = await runStepsWithConflictScheduler({
        steps: req.steps,
        parallel: req.parallel,
        maxParallel: this.config.worker.max_parallel_steps,
        stopOnError: req.stop_on_error,
        signal: abort.signal,
        globalLocks: this.globalLocks,
        planLocks: (step) => this.executor.lockPlan(step),
        prepareStep:(step)=>this.executor.prepareStep(step,abort.signal),
        untilJobDone:(id,release)=>{
          if(this.executor.runtime.status(id).state!=="running"){release();return;}
          const unsubscribe=this.executor.runtime.onJobComplete(j=>{if(j.job_id===id){unsubscribe();release();}});
        },
        executeStep: (step,releaseSnapshot) => {
          if (step.op !== "worker.restart") return this.executor.executeStep(req.request_id, step, abort.signal,releaseSnapshot);
          const result = { id:step.id, op:step.op, duration_ms:0 };
          if (req.steps.length !== 1 || step.workspace || Object.keys(step.params).length)
            return Promise.resolve({...result,status:"rejected" as const,error:"INVALID_ARGUMENT: worker.restart must be the only step and takes no parameters"});
          if (!this.onRestart) return Promise.resolve({...result,status:"rejected" as const,error:"SUPERVISOR_REQUIRED"});
          if (this.restartRequestId) return Promise.resolve({...result,status:"rejected" as const,error:"RESTART_PENDING"});
          this.restartRequestId = req.request_id;
          return Promise.resolve({...result,status:"succeeded" as const,output:{restart:"scheduled_after_delivery"}});
        },
        onStepComplete: (stepRes) => {
          this.emitEvent({ type: "step_event", request_id: req.request_id, step: stepRes });
        },
        onStepTiming: (step, lockWaitMs, stepRes) => {
          this.logger.audit("slack.step.timing", {
            request_id: req.request_id,
            step_id: step.id,
            op: step.op,
            status: stepRes.status,
            lock_wait_ms: lockWaitMs,
            duration_ms: stepRes.duration_ms,
          });
        },
      });
    } finally {
      this.activeRequests.delete(req.request_id);
      releaseSlot();
    }

    const durationMs = Date.now() - start;
    const allBlobs = stepResults.flatMap((s) => s.blobs ?? []);
    const succeededCount = stepResults.filter((s) => s.status === "succeeded").length;
    const promotedCount = stepResults.filter((s) => s.status === "promoted").length;
    const rejectedCount = stepResults.filter((s) => s.status === "rejected").length;
    const cancelledCount = stepResults.filter((s) => s.status === "cancelled").length;
    const timeoutCount = stepResults.filter((s) => s.status === "timeout").length;

    let finalStatus: GwwResponse["status"];
    if (cancelledCount > 0) finalStatus = "interrupted";
    else if (succeededCount === stepResults.length) finalStatus = "succeeded";
    else if (rejectedCount === stepResults.length) finalStatus = "rejected";
    else if (timeoutCount === stepResults.length) finalStatus = "timeout";
    else if (promotedCount > 0) finalStatus = "running_async";
    else if (succeededCount > 0) finalStatus = "partial";
    else finalStatus = "failed";

    const response: GwwResponse = {
      protocol: PROTOCOL_VERSION,
      request_id: req.request_id,
      session_id: req.session_id,
      thread_issue: 0,
      worker: this.config.worker.name,
      status: finalStatus,
      duration_ms: durationMs,
      steps: stepResults,
      blobs: allBlobs,
      metrics: {
        discovered_delay_ms: downlinkDelayMs,
        steps_total: stepResults.length,
        steps_succeeded: succeededCount,
        steps_failed: stepResults.filter(s => STEP_FAILURES.has(s.status)).length,
      },
    };

    let wireFailure: string | null = null;
    let unboundedResult: string | undefined;
    try {
      Object.assign(response, this.executor.prepareWireResponse(response,{channelId,channelName,threadTs:this.config.slack.reply_in_thread?threadTs:undefined}));
    } catch (err) {
      wireFailure = "Internal wire packing error: " + (err instanceof Error ? err.message : String(err));
      unboundedResult = JSON.stringify(response);
      this.logger.log("error", wireFailure);
      response.status = "failed";
      const first = response.steps[0]!;
      response.steps = [{id:first.id,op:first.op,workspace:first.workspace,status:"failed",duration_ms:0,error:wireFailure.slice(0,400)+"; original execution result retained locally. Use a smaller request."}];
      response.blobs = [];
    }
    const reportMd = formatResponseComment(response, {
      maxChars: this.config.github.max_comment_chars,
      maxBytes: this.config.github.max_comment_bytes,
    });
    const errSummary =
      stepResults
        .filter((s) => s.error)
        .map((s) => `${s.id}: ${s.error}`)
        .join(" | ")
        .slice(0, 500) || null;

    const outboxPayload: SlackOutboxReplyPayload = {
      channel_id: channelId,
      channel_name: channelName,
      thread_ts: threadTs,
      message_ts: params.messageTs,
      response,
    };

    // Atomic commit: persist Slack request result AND enqueue durable `slack_reply` Outbox
    this.db.commitSlackRequestCompletionWithOutbox({
      request_id: req.request_id,
      status: response.status,
      result_json: unboundedResult ?? JSON.stringify(response),
      response_markdown: reportMd,
      error_text: wireFailure ?? errSummary,
      duration_ms: durationMs,
      outbox_payload: outboxPayload,
    });

    if (response.status==="running_async") {
      this.asyncSlack.set(req.request_id,{payload:outboxPayload,started:start});
      for(const step of stepResults)if(step.status==="promoted"&&step.job_id)this.finishSlackJob(step.job_id);
    }
    this.lastActivityAt = Date.now();
    this.emitRequestUpdate(req.request_id);
    this.logger.audit("slack.request.completed", {
      request_id: req.request_id,
      channel_id: channelId,
      status: finalStatus,
      duration_ms: durationMs,
      steps: stepResults.length,
      blobs: allBlobs.length,
    });

    await this.drainOutbox();
    this.emitEvent({ type: "telemetry", telemetry: this.getTelemetry() });
    return response;
  }

  async executeAcceptedRequest(
    req: GwwNormalizedRequest,
    issueNumber: number,
    discoveredDelayMs?: number,
  ): Promise<GwwResponse> {
    const start = Date.now();
    const abort = new AbortController();
    this.activeRequests.set(req.request_id, { startedAt: start, abort });
    this.db.markRequestRunning(req.request_id);
    this.emitRequestUpdate(req.request_id);
    this.emitEvent({ type: "telemetry", telemetry: this.getTelemetry() });

    this.logger.audit("request.start", {
      request_id: req.request_id,
      session_id: req.session_id,
      issue_number: issueNumber,
      steps: req.steps.length,
      parallel: req.parallel,
    });

    let stepResults: GwwStepResult[] = [];
    try {
      stepResults = await runStepsWithConflictScheduler({
        steps: req.steps,
        parallel: req.parallel,
        maxParallel: this.config.worker.max_parallel_steps,
        stopOnError: req.stop_on_error,
        signal: abort.signal,
        globalLocks: this.globalLocks,
        planLocks: (step) => this.executor.lockPlan(step),
        prepareStep:(step)=>this.executor.prepareStep(step,abort.signal),
        untilJobDone:(id,release)=>{
          if(this.executor.runtime.status(id).state!=="running"){release();return;}
          const unsubscribe=this.executor.runtime.onJobComplete(j=>{if(j.job_id===id){unsubscribe();release();}});
        },
        executeStep: (step,releaseSnapshot) => this.executor.executeStep(req.request_id, step, abort.signal,releaseSnapshot),
        onStepComplete: (stepRes) => {
          this.emitEvent({ type: "step_event", request_id: req.request_id, step: stepRes });
        },
        onStepTiming: (step, lockWaitMs, stepRes) => {
          this.logger.audit("github.step.timing", {
            request_id: req.request_id,
            step_id: step.id,
            op: step.op,
            status: stepRes.status,
            lock_wait_ms: lockWaitMs,
            duration_ms: stepRes.duration_ms,
          });
        },
      });
    } finally {
      this.activeRequests.delete(req.request_id);
    }

    const durationMs = Date.now() - start;
    const allBlobs = stepResults.flatMap((s) => s.blobs ?? []);
    const succeededCount = stepResults.filter((s) => s.status === "succeeded").length;
    const promotedCount = stepResults.filter((s) => s.status === "promoted").length;
    const rejectedCount = stepResults.filter((s) => s.status === "rejected").length;
    const cancelledCount = stepResults.filter((s) => s.status === "cancelled").length;
    const timeoutCount = stepResults.filter((s) => s.status === "timeout").length;

    let finalStatus: GwwResponse["status"];
    if (cancelledCount > 0) finalStatus = "interrupted";
    else if (succeededCount === stepResults.length) finalStatus = "succeeded";
    else if (rejectedCount === stepResults.length) finalStatus = "rejected";
    else if (timeoutCount === stepResults.length) finalStatus = "timeout";
    else if (succeededCount + promotedCount > 0) finalStatus = "partial";
    else finalStatus = "failed";

    const response: GwwResponse = {
      protocol: PROTOCOL_VERSION,
      request_id: req.request_id,
      session_id: req.session_id,
      thread_issue: issueNumber,
      worker: this.config.worker.name,
      status: finalStatus,
      duration_ms: durationMs,
      steps: stepResults,
      blobs: allBlobs,
      metrics: {
        discovered_delay_ms: discoveredDelayMs,
        steps_total: stepResults.length,
        steps_succeeded: succeededCount,
        steps_failed: stepResults.filter(s => STEP_FAILURES.has(s.status)).length,
      },
    };

    const previewMd = formatResponseComment(response, {
      maxChars: this.config.github.max_comment_chars,
      maxBytes: this.config.github.max_comment_bytes,
    });

    // P0-02 Bounded thread rotation check!
    const threadBefore = this.db.getThread(issueNumber);
    const nextTurnCount = (threadBefore?.turn_count ?? 0) + 1;
    const nextTotalChars = (threadBefore?.total_chars ?? 0) + previewMd.length;
    const extraOutbox: Array<{
      dedupe_key: string;
      issue_number: number | null;
      action: OutboxRow["action"];
      payload: unknown;
    }> = [];

    const shouldRotate =
      threadBefore?.state === "open" &&
      (nextTurnCount >= this.config.github.max_turns_per_thread ||
        nextTotalChars >= this.config.github.max_thread_chars);

    if (shouldRotate && threadBefore) {
      const reason =
        nextTurnCount >= this.config.github.max_turns_per_thread
          ? `Reached max_turns_per_thread (${nextTurnCount}/${this.config.github.max_turns_per_thread})`
          : `Reached max_thread_chars (${nextTotalChars}/${this.config.github.max_thread_chars})`;
      const nextSeq = threadBefore.seq + 1;
      try {
        const created = await this.github.createIssue({
          title: `[GWW Session: ${req.session_id} #${nextSeq}]`,
          body: `Continuation thread **#${nextSeq}** for logical session \`${req.session_id}\`.\n\n- Previous thread: #${issueNumber}\n- Rotation reason: ${reason}\n- Read \`AGENT_PROTOCOL.md\` if needed and post subsequent \`gww-request\` comments here.\n`,
          labels: ["gww:session"],
        });
        const nextThread: GwwNextThread = {
          issue_number: created.number,
          seq: nextSeq,
          reason,
          url: created.html_url,
        };
        response.next_thread = nextThread;
        this.db.markThreadRotated(issueNumber, created.number, nextSeq);
        extraOutbox.push({
          dedupe_key: `rotate-close:${issueNumber}`,
          issue_number: issueNumber,
          action: "close_issue",
          payload: { state: "closed", labels: ["gww:rotated"] },
        });
      } catch (err) {
        this.logger.log("warn", `Thread rotation failed (response will still be posted): ${(err as Error).message}`);
      }
    }

    const finalMd = formatResponseComment(response, {
      maxChars: this.config.github.max_comment_chars,
      maxBytes: this.config.github.max_comment_bytes,
    });

    this.db.recordThreadTurn(issueNumber, finalMd.length);

    const errSummary = stepResults
      .filter((s) => s.error)
      .map((s) => `${s.id}: ${s.error}`)
      .join(" | ")
      .slice(0, 500) || null;

    // P0-05 Atomic commit: request completion + outbox reply in ONE SQLite transaction!
    this.db.commitRequestCompletionWithOutbox({
      request_id: req.request_id,
      status: finalStatus,
      result_json: JSON.stringify(response),
      response_markdown: finalMd,
      error_text: errSummary,
      duration_ms: durationMs,
      issue_number: issueNumber,
      extra_outbox: extraOutbox,
    });

    this.lastActivityAt = Date.now();
    this.emitRequestUpdate(req.request_id);
    this.logger.audit("request.completed", {
      request_id: req.request_id,
      status: finalStatus,
      duration_ms: durationMs,
      steps: stepResults.length,
      blobs: allBlobs.length,
      rotated_to: response.next_thread?.issue_number ?? null,
    });

    await this.drainOutbox();
    this.emitEvent({ type: "telemetry", telemetry: this.getTelemetry() });
    return response;
  }

  private scheduleOutboxRetry(delayMs: number): void {
    if (this.stopped || !this.allowBackgroundTimers) return;
    const wait = Math.max(25, Math.min(300_000, delayMs));
    const at=Date.now()+wait;
    if (this.outboxTimer && this.outboxAt<=at) return;
    if (this.outboxTimer) clearTimeout(this.outboxTimer);
    this.outboxAt=at;
    this.outboxTimer = setTimeout(() => {
      this.outboxTimer = null;
      void this.drainOutbox();
    }, wait);
  }

  async drainOutbox(): Promise<number> {
    if (this.stopped) return 0;
    if (this.drainingOutbox) { this.redrainNeeded=true; return 0; }
    this.drainingOutbox = true;
    let sent = 0;
    let earliestRetryMs: number | null = null;
    try {
      do {
      this.redrainNeeded=false;
      const due = this.db.listDueOutbox(Date.now(), 48).filter(row=>!this.attachmentDeliveries.has(row.id)).slice(0,20);
      const lanes = new Map<string, typeof due>();
      for (const item of due) {
        let key = "github";
        if (item.action === "slack_reply") {
          try { key = "slack:" + String(JSON.parse(item.payload_json).channel_id); }
          catch { key = "slack:invalid"; }
        }
        const lane = lanes.get(key) ?? [];
        lane.push(item);
        lanes.set(key, lane);
      }
      const pendingLanes = [...lanes.values()];
      const runLane = async (lane: typeof due, attachment = false) => {
        for (const candidate of lane) {
          const item=this.db.getOutbox(candidate.id);
          if(!item||!["failed","pending"].includes(item.status)||(item.next_retry_at??0)>Date.now())continue;
          if (this.stopped) break;
          try {
            const payload = JSON.parse(item.payload_json) as Record<string, unknown>;
            if (!attachment && item.action === "slack_reply" && this.config.slack.upload_blobs_to_slack &&
                (payload as unknown as SlackOutboxReplyPayload).response.blobs.some(b => b.encoding === "binary" && /^image\/(?:png|jpeg)$/.test(b.mime_type))) {
              if (this.attachmentDeliveries.size >= 26) continue;
              this.attachmentDeliveries.add(item.id);
              void runLane([item], true).finally(() => {
                this.attachmentDeliveries.delete(item.id);
                void this.drainOutbox();
              });
              continue;
            }
            if (item.action === "slack_reply") {
              if (!this.slack) {
                earliestRetryMs = Math.min(earliestRetryMs ?? 5000, 5000);
                continue;
              }
              const posted = await this.slack.deliverOutboxReply(
                item.id,
                payload as unknown as SlackOutboxReplyPayload,item.revision,item.github_id,item.attempts,
              );
              if(!posted.ts && this.db.getOutbox(item.id)?.revision!==item.revision){this.redrainNeeded=true;continue;}
              this.db.markOutboxSent(item.id, posted.ts ?? `slack:${item.id}`,item.revision);
              if (this.onRestart && item.request_id && item.request_id === this.restartRequestId) {
                const restartWhenIdle = () => {
                  if (this.stopped) return;
                  if (this.activeRequests.size || this.executor.runtime.list().some(j => j.state === "running")) {
                    setTimeout(restartWhenIdle, 250).unref();
                    return;
                  }
                  this.restartRequestId = undefined;
                  this.onRestart?.();
                };
                setImmediate(restartWhenIdle);
              }
              if (item.request_id) this.emitRequestUpdate(item.request_id);
              sent++;
            } else if (item.action === "create_comment" && item.issue_number !== null) {
              const created = await this.github.createComment(item.issue_number, String(payload.body ?? ""));
              this.db.markOutboxSent(item.id, String(created.id));
              if (item.request_id) this.emitRequestUpdate(item.request_id);
              sent++;
            } else if (item.action === "close_issue" && item.issue_number !== null) {
              await this.github.updateIssue(item.issue_number, {
                state: "closed",
                labels: Array.isArray(payload.labels) ? payload.labels.map(String) : undefined,
              });
              this.db.markOutboxSent(item.id, `closed:${item.issue_number}`);
              sent++;
            } else if (item.action === "add_labels" && item.issue_number !== null) {
              await this.github.addLabels(
                item.issue_number,
                Array.isArray(payload.labels) ? payload.labels.map(String) : [],
              );
              this.db.markOutboxSent(item.id, `labels:${item.issue_number}`);
              sent++;
            }
          } catch (err) {
            const retryMs =
              err instanceof GitHubRateLimitError || err instanceof SlackRateLimitError
                ? err.retryAfterMs
                : Math.min(300_000, 3000 * Math.pow(2, Math.min(6, item.attempts)));
            const message=(err as Error).message;
            const data=(err as {data?:{error?:string}}).data?.error??"";
            if (item.attempts>=7||/^(message_not_found|channel_not_found|not_in_channel|missing_scope|invalid_auth|cant_update_message)$/.test(data)) {
              this.db.markOutboxDead(item.id,message,item.revision);
              if (item.request_id && item.request_id === this.restartRequestId) this.restartRequestId = undefined;
              continue;
            }
            this.db.markOutboxRetry(item.id,message,Date.now()+retryMs,item.revision);
            earliestRetryMs = Math.min(earliestRetryMs ?? retryMs, retryMs);
            this.logger.log("warn", `Outbox #${item.id} (${item.action}) failed, retry in ${Math.ceil(retryMs / 1000)}s: ${(err as Error).message}`);
            if (err instanceof GitHubRateLimitError || err instanceof SlackRateLimitError) break;
          }
        }
      };
      await Promise.all(Array.from({length:Math.min(8,pendingLanes.length)},async()=>{
        for (let lane = pendingLanes.shift(); lane; lane = pendingLanes.shift()) await runLane(lane);
      }));
      } while(this.redrainNeeded && !this.stopped);
    } finally {
      this.drainingOutbox = false;
    }
    const next=this.db.nextOutboxAt();
    if(next!==null) this.scheduleOutboxRetry(Math.max(this.attachmentDeliveries.size ? 250 : 0, earliestRetryMs===null ? next-Date.now() : Math.max(earliestRetryMs,next-Date.now())));
    if (sent > 0) {
      this.emitEvent({ type: "telemetry", telemetry: this.getTelemetry() });
    }
    return sent;
  }

  private emitRequestUpdate(requestId: string): void {
    const list = this.db.listRequests(100);
    const item = list.find((r) => r.request_id === requestId);
    if (item) {
      this.emitEvent({ type: "request_updated", request: item });
    }
  }
}
