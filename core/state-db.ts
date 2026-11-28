import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  GwwBlobSummary,
  GwwPendingChannelBindRequest,
  GwwPendingWorkspaceRequest,
  GwwRequestRecordSummary,
  GwwRequestStatus,
  GwwSlackChannelBinding,
  GwwWorkspaceView,
  SideEffectClass,
} from "../shared/protocol.js";

export type ThreadRow = {
  issue_number: number;
  session_id: string;
  seq: number;
  state: "open" | "rotated" | "closed";
  turn_count: number;
  total_chars: number;
  last_since: string | null;
  created_at: number;
  updated_at: number;
};

export type OutboxRow = {
  id: number;
  dedupe_key: string;
  request_id: string | null;
  issue_number: number | null;
  action: "create_comment" | "create_issue" | "close_issue" | "add_labels" | "slack_reply";
  payload_json: string;
  status: "pending" | "sending" | "sent" | "failed" | "dead";
  revision: number;
  pending_post: number;
  attempts: number;
  next_retry_at: number;
  github_id: string | null;
  last_error: string | null;
  created_at: number;
  sent_at: number | null;
};

export type RequestDetailRow = {
  request_id: string;
  session_id: string;
  transport: "slack" | "github";
  channel_id: string | null;
  channel_name: string | null;
  thread_ts: string | null;
  issue_number: number;
  comment_id: number | null;
  body_sha256: string;
  status: GwwRequestStatus;
  side_effect_class: SideEffectClass;
  context_markdown: string;
  payload_json: string;
  result_json: string | null;
  response_markdown: string | null;
  error_text: string | null;
  discovered_delay_ms: number | null;
  duration_ms: number | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
};

export type BlobRow = GwwBlobSummary & {
  request_id: string;
  created_at: number;
  expires_at: number;
  access_count: number;
};

export class StateDb {
  readonly db: DatabaseSync;

  constructor(dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
    `);
    this.migrate();
    this.ensureOutboxRevision();
  }

  close(): void {
    this.db.close();
  }

  private txOpen=false;
  transaction<T>(fn: () => T): T {
    if(this.txOpen)return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.txOpen=true;
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    } finally {this.txOpen=false;}
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        active_issue_number INTEGER,
        thread_seq INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS threads (
        issue_number INTEGER PRIMARY KEY,
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL DEFAULT 1,
        state TEXT NOT NULL DEFAULT 'open',
        turn_count INTEGER NOT NULL DEFAULT 0,
        total_chars INTEGER NOT NULL DEFAULT 0,
        last_since TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS etag_cache (
        url TEXT PRIMARY KEY,
        etag TEXT,
        last_modified TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS processed_comments (
        comment_id INTEGER PRIMARY KEY,
        issue_number INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        body_sha256 TEXT NOT NULL,
        request_id TEXT,
        disposition TEXT NOT NULL,
        processed_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS requests (
        request_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        issue_number INTEGER NOT NULL,
        comment_id INTEGER,
        body_sha256 TEXT NOT NULL,
        status TEXT NOT NULL,
        side_effect_class TEXT NOT NULL,
        context_markdown TEXT NOT NULL DEFAULT '',
        payload_json TEXT NOT NULL,
        result_json TEXT,
        response_markdown TEXT,
        error_text TEXT,
        discovered_delay_ms INTEGER,
        duration_ms INTEGER,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_requests_created ON requests(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_requests_status ON requests(status);

      CREATE TABLE IF NOT EXISTS outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        dedupe_key TEXT NOT NULL UNIQUE,
        request_id TEXT,
        issue_number INTEGER,
        action TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_retry_at INTEGER NOT NULL DEFAULT 0,
        github_id TEXT,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        sent_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox(status, next_retry_at, id);

      CREATE TABLE IF NOT EXISTS blobs (
        blob_id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        encoding TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        file_path TEXT NOT NULL,
        width INTEGER,
        height INTEGER,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        access_count INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_blobs_expires ON blobs(expires_at);

      CREATE TABLE IF NOT EXISTS workspaces (
        workspace_id TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'readwrite',
        allow_exec INTEGER NOT NULL DEFAULT 1,
        authorized_by TEXT NOT NULL DEFAULT 'config',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pending_workspace_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id TEXT NOT NULL,
        path TEXT NOT NULL,
        requested_by_request_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS write_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        action TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_write_log_ts ON write_log(ts);

      CREATE TABLE IF NOT EXISTS slack_channels (
        channel_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        workspace TEXT NOT NULL DEFAULT '*',
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pending_channel_bind_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel_id TEXT NOT NULL,
        name TEXT NOT NULL,
        workspace TEXT NOT NULL,
        requested_by_request_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS processed_slack_events (
        event_key TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        message_ts TEXT NOT NULL,
        envelope_id TEXT,
        body_sha256 TEXT NOT NULL,
        request_id TEXT,
        disposition TEXT NOT NULL,
        processed_at INTEGER NOT NULL
      );
    `);

    // Add v2.0 transport metadata columns idempotently for existing worker.db
    const cols = this.db.prepare("PRAGMA table_info(requests)").all() as Array<{ name: string }>;
    const colNames = new Set(cols.map((c) => c.name));
    if (!colNames.has("transport")) {
      this.db.exec("ALTER TABLE requests ADD COLUMN transport TEXT NOT NULL DEFAULT 'github'");
    }
    if (!colNames.has("channel_id")) {
      this.db.exec("ALTER TABLE requests ADD COLUMN channel_id TEXT");
    }
    if (!colNames.has("channel_name")) {
      this.db.exec("ALTER TABLE requests ADD COLUMN channel_name TEXT");
    }
    if (!colNames.has("thread_ts")) {
      this.db.exec("ALTER TABLE requests ADD COLUMN thread_ts TEXT");
    }
  }

  getMeta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  // --- ETag per full URL (P0-03) ---
  getEtag(url: string): { etag: string | null; last_modified: string | null } {
    const row = this.db.prepare("SELECT etag, last_modified FROM etag_cache WHERE url = ?").get(url) as
      | { etag: string | null; last_modified: string | null }
      | undefined;
    return row ?? { etag: null, last_modified: null };
  }

  setEtag(url: string, etag: string | null, lastModified: string | null): void {
    this.db
      .prepare(
        `INSERT INTO etag_cache(url, etag, last_modified, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(url) DO UPDATE SET etag = excluded.etag, last_modified = excluded.last_modified, updated_at = excluded.updated_at`,
      )
      .run(url, etag, lastModified, Date.now());
  }

  // --- Sessions & Bounded Threads (P0-02) ---
  ensureThread(issueNumber: number, sessionId: string, seq = 1): ThreadRow {
    const now = Date.now();
    return this.transaction(() => {
      const existing = this.db.prepare("SELECT * FROM threads WHERE issue_number = ?").get(issueNumber) as ThreadRow | undefined;
      if (existing) return existing;

      this.db
        .prepare(
          `INSERT INTO sessions(session_id, active_issue_number, thread_seq, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET active_issue_number = excluded.active_issue_number, thread_seq = MAX(sessions.thread_seq, excluded.thread_seq), updated_at = excluded.updated_at`,
        )
        .run(sessionId, issueNumber, seq, now, now);

      this.db
        .prepare(
          `INSERT INTO threads(issue_number, session_id, seq, state, turn_count, total_chars, last_since, created_at, updated_at)
           VALUES (?, ?, ?, 'open', 0, 0, NULL, ?, ?)`,
        )
        .run(issueNumber, sessionId, seq, now, now);

      return this.db.prepare("SELECT * FROM threads WHERE issue_number = ?").get(issueNumber) as ThreadRow;
    });
  }

  getThread(issueNumber: number): ThreadRow | undefined {
    return this.db.prepare("SELECT * FROM threads WHERE issue_number = ?").get(issueNumber) as ThreadRow | undefined;
  }

  listOpenThreads(): ThreadRow[] {
    return this.db.prepare("SELECT * FROM threads WHERE state = 'open' ORDER BY updated_at DESC").all() as ThreadRow[];
  }

  updateThreadSince(issueNumber: number, sinceIso: string): void {
    this.db
      .prepare("UPDATE threads SET last_since = ?, updated_at = ? WHERE issue_number = ?")
      .run(sinceIso, Date.now(), issueNumber);
  }

  recordThreadTurn(issueNumber: number, addedChars: number): ThreadRow {
    const now = Date.now();
    this.db
      .prepare(
        "UPDATE threads SET turn_count = turn_count + 1, total_chars = total_chars + ?, updated_at = ? WHERE issue_number = ?",
      )
      .run(addedChars, now, issueNumber);
    return this.db.prepare("SELECT * FROM threads WHERE issue_number = ?").get(issueNumber) as ThreadRow;
  }

  markThreadRotated(issueNumber: number, nextIssueNumber: number, nextSeq: number): void {
    const now = Date.now();
    this.transaction(() => {
      const oldThread = this.getThread(issueNumber);
      const sessionId = oldThread?.session_id ?? `issue-${issueNumber}`;
      this.db.prepare("UPDATE threads SET state = 'rotated', updated_at = ? WHERE issue_number = ?").run(now, issueNumber);
      this.db
        .prepare(
          `INSERT OR REPLACE INTO threads(issue_number, session_id, seq, state, turn_count, total_chars, last_since, created_at, updated_at)
           VALUES (?, ?, ?, 'open', 0, 0, NULL, ?, ?)`,
        )
        .run(nextIssueNumber, sessionId, nextSeq, now, now);
      this.db
        .prepare(
          `INSERT INTO sessions(session_id, active_issue_number, thread_seq, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET active_issue_number = excluded.active_issue_number, thread_seq = excluded.thread_seq, updated_at = excluded.updated_at`,
        )
        .run(sessionId, nextIssueNumber, nextSeq, now, now);
    });
  }

  // --- Comments & Idempotency (P0-03) ---
  getProcessedComment(commentId: number): {
    comment_id: number;
    updated_at: string;
    body_sha256: string;
    request_id: string | null;
    disposition: string;
  } | undefined {
    return this.db
      .prepare("SELECT comment_id, updated_at, body_sha256, request_id, disposition FROM processed_comments WHERE comment_id = ?")
      .get(commentId) as
      | { comment_id: number; updated_at: string; body_sha256: string; request_id: string | null; disposition: string }
      | undefined;
  }

  markCommentProcessed(params: {
    comment_id: number;
    issue_number: number;
    updated_at: string;
    body_sha256: string;
    request_id: string | null;
    disposition: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO processed_comments(comment_id, issue_number, updated_at, body_sha256, request_id, disposition, processed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(comment_id) DO UPDATE SET
           updated_at = excluded.updated_at,
           body_sha256 = excluded.body_sha256,
           request_id = COALESCE(excluded.request_id, processed_comments.request_id),
           disposition = excluded.disposition,
           processed_at = excluded.processed_at`,
      )
      .run(
        params.comment_id,
        params.issue_number,
        params.updated_at,
        params.body_sha256,
        params.request_id,
        params.disposition,
        Date.now(),
      );
  }

  // --- Requests & Transactional Outbox (P0-05) ---
  acceptRequest(params: {
    request_id: string;
    session_id: string;
    transport?: "slack" | "github";
    channel_id?: string | null;
    channel_name?: string | null;
    thread_ts?: string | null;
    issue_number: number;
    comment_id: number | null;
    body_sha256: string;
    side_effect_class: SideEffectClass;
    context_markdown: string;
    payload_json: string;
    discovered_delay_ms: number | null;
    comment_updated_at?: string;
  }): { accepted: boolean; existingStatus?: GwwRequestStatus } {
    const now = Date.now();
    return this.transaction(() => {
      const existing = this.db
        .prepare("SELECT status FROM requests WHERE request_id = ?")
        .get(params.request_id) as { status: GwwRequestStatus } | undefined;
      if (existing) {
        if (params.comment_id !== null && params.comment_updated_at) {
          this.markCommentProcessed({
            comment_id: params.comment_id,
            issue_number: params.issue_number,
            updated_at: params.comment_updated_at,
            body_sha256: params.body_sha256,
            request_id: params.request_id,
            disposition: "duplicate",
          });
        }
        return { accepted: false, existingStatus: existing.status };
      }

      this.db
        .prepare(
          `INSERT INTO requests(
             request_id, session_id, transport, channel_id, channel_name, thread_ts,
             issue_number, comment_id, body_sha256,
             status, side_effect_class, context_markdown, payload_json,
             discovered_delay_ms, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'accepted', ?, ?, ?, ?, ?)`,
        )
        .run(
          params.request_id,
          params.session_id,
          params.transport ?? "github",
          params.channel_id ?? null,
          params.channel_name ?? null,
          params.thread_ts ?? null,
          params.issue_number,
          params.comment_id,
          params.body_sha256,
          params.side_effect_class,
          params.context_markdown,
          params.payload_json,
          params.discovered_delay_ms,
          now,
        );

      if (params.comment_id !== null && params.comment_updated_at) {
        this.markCommentProcessed({
          comment_id: params.comment_id,
          issue_number: params.issue_number,
          updated_at: params.comment_updated_at,
          body_sha256: params.body_sha256,
          request_id: params.request_id,
          disposition: "accepted",
        });
      }

      return { accepted: true };
    });
  }

  commitSlackRequestCompletion(params: {
    request_id: string;
    status: Exclude<GwwRequestStatus, "pending" | "accepted" | "running">;
    result_json: string;
    response_markdown: string;
    error_text: string | null;
    duration_ms: number;
  }): void {
    this.db
      .prepare(
        `UPDATE requests
         SET status = ?, result_json = ?, response_markdown = ?, error_text = ?, duration_ms = ?, finished_at = ?
         WHERE request_id = ?`,
      )
      .run(
        params.status,
        params.result_json,
        params.response_markdown,
        params.error_text,
        params.duration_ms,
        Date.now(),
        params.request_id,
      );
  }

  private ensureOutboxRevision(): void {
    const cols = this.db.prepare("PRAGMA table_info(outbox)").all() as {name:string}[];
    if (!cols.some(c => c.name === "revision")) this.db.exec("ALTER TABLE outbox ADD COLUMN revision INTEGER NOT NULL DEFAULT 1");
    if (!cols.some(c => c.name === "pending_post")) this.db.exec("ALTER TABLE outbox ADD COLUMN pending_post INTEGER NOT NULL DEFAULT 0");
  }

  markSlackPostStarted(id:number,revision:number) {
    this.db.prepare("UPDATE outbox SET pending_post=1 WHERE id=? AND revision=?").run(id,revision);
  }

  clearSlackPostStarted(id:number,revision:number) {
    this.db.prepare("UPDATE outbox SET pending_post=0 WHERE id=? AND revision=?").run(id,revision);
  }

  getOutbox(id:number):OutboxRow|undefined {
    return this.db.prepare("SELECT * FROM outbox WHERE id=?").get(id) as OutboxRow|undefined;
  }

  nextOutboxAt(): number | null {
    return (this.db.prepare("SELECT MIN(next_retry_at) AS t FROM outbox WHERE status IN ('pending','failed')").get() as {t:number|null}).t;
  }

  markOutboxDead(id:number,error:string,revision:number) {
    this.db.prepare("UPDATE outbox SET status='dead',last_error=? WHERE id=? AND revision=?").run(error.slice(0,1000),id,revision);
  }

  listSlackTaskThreads(channel:string, cutoff:number, limit=12): string[] {
    return (this.db.prepare(
      `SELECT thread_ts
       FROM requests
       WHERE channel_id=? AND thread_ts IS NOT NULL AND (created_at>=? OR status IN ('accepted','running','running_async'))
       GROUP BY thread_ts
       ORDER BY MAX(created_at) DESC
       LIMIT ?`,
    ).all(channel,cutoff,limit) as {thread_ts:string}[]).map(r=>r.thread_ts);
  }

  pruneSlackEvents(cutoff:number) {
    this.db.prepare("DELETE FROM processed_slack_events WHERE processed_at < ?").run(cutoff);
  }

  commitSlackRequestCompletionWithOutbox(params: {
    request_id: string;
    status: Exclude<GwwRequestStatus, "pending" | "accepted" | "running" | "reported">;
    result_json: string;
    response_markdown: string;
    error_text: string | null;
    duration_ms: number;
    outbox_payload: unknown;
  }): void {
    const now = Date.now();
    this.transaction(() => {
      this.db
        .prepare(
          `UPDATE requests
           SET status = ?, result_json = ?, response_markdown = ?, error_text = ?, duration_ms = ?, finished_at = ?
           WHERE request_id = ?`,
        )
        .run(
          params.status,
          params.result_json,
          params.response_markdown,
          params.error_text,
          params.duration_ms,
          now,
          params.request_id,
        );

      this.db
        .prepare(
          `INSERT INTO outbox(dedupe_key, request_id, issue_number, action, payload_json, status, created_at)
           VALUES (?, ?, 0, 'slack_reply', ?, 'pending', ?)
           ON CONFLICT(dedupe_key) DO UPDATE SET payload_json=json_set(excluded.payload_json,
               '$.uploaded_files',json_extract(outbox.payload_json,'$.uploaded_files'),
               '$.attempted_upload_keys',json_extract(outbox.payload_json,'$.attempted_upload_keys')),revision=outbox.revision+1,
             status='pending',attempts=0,next_retry_at=0`,
        )
        .run(`slack-reply:${params.request_id}`, params.request_id, JSON.stringify(params.outbox_payload), now);
    });
  }

  markSlackRequestReported(requestId: string): void {
    this.db.prepare("UPDATE requests SET status = 'reported' WHERE request_id = ?").run(requestId);
  }

  updateOutboxPayload(id: number, payload: unknown, revision?:number): void {
    this.db.prepare("UPDATE outbox SET payload_json = ? WHERE id = ? AND (? IS NULL OR revision=?)").run(JSON.stringify(payload), id,revision??null,revision??null);
  }

  // --- Slack channels & event dedupe ---
  upsertSlackChannel(ch: GwwSlackChannelBinding): void {
    this.db
      .prepare(
        `INSERT INTO slack_channels(channel_id, name, workspace, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(channel_id) DO UPDATE SET name = excluded.name, workspace = excluded.workspace, updated_at = excluded.updated_at`,
      )
      .run(ch.channel_id, ch.name, ch.workspace, ch.updated_at);
  }

  deleteSlackChannel(channelId: string): void {
    this.db.prepare("DELETE FROM slack_channels WHERE channel_id = ?").run(channelId);
  }

  listSlackChannels(): GwwSlackChannelBinding[] {
    return this.db.prepare("SELECT * FROM slack_channels ORDER BY name ASC").all() as GwwSlackChannelBinding[];
  }

  getSlackChannel(channelId: string): GwwSlackChannelBinding | undefined {
    return this.db.prepare("SELECT * FROM slack_channels WHERE channel_id = ?").get(channelId) as
      | GwwSlackChannelBinding
      | undefined;
  }

  claimSlackEvent(params: {
    channel_id: string;
    message_ts: string;
    event_id?: string | null;
    envelope_id: string | null;
    body_sha256: string;
    request_id: string | null;
    disposition: string;
  }): boolean {
    const key = `${params.channel_id}:${params.message_ts}:${params.body_sha256}`;
    const eventKey = params.event_id ? `ev:${params.event_id}` : null;
    return this.transaction(() => {
      const exists = this.db
        .prepare("SELECT event_key FROM processed_slack_events WHERE event_key = ?")
        .get(key);
      if (exists) return false;
      if (eventKey) {
        const existsEv = this.db
          .prepare("SELECT event_key FROM processed_slack_events WHERE event_key = ?")
          .get(eventKey);
        if (existsEv) return false;
      }
      const now = Date.now();
      this.db
        .prepare(
          `INSERT INTO processed_slack_events(event_key, channel_id, message_ts, envelope_id, body_sha256, request_id, disposition, processed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          key,
          params.channel_id,
          params.message_ts,
          params.envelope_id,
          params.body_sha256,
          params.request_id,
          params.disposition,
          now,
        );
      if (eventKey) {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO processed_slack_events(event_key, channel_id, message_ts, envelope_id, body_sha256, request_id, disposition, processed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            eventKey,
            params.channel_id,
            params.message_ts,
            params.envelope_id,
            params.body_sha256,
            params.request_id,
            params.disposition,
            now,
          );
      }
      return true;
    });
  }

  markRequestRunning(requestId: string): void {
    this.db
      .prepare("UPDATE requests SET status = 'running', started_at = ? WHERE request_id = ?")
      .run(Date.now(), requestId);
  }

  commitRequestCompletionWithOutbox(params: {
    request_id: string;
    status: Exclude<GwwRequestStatus, "pending" | "accepted" | "running" | "reported">;
    result_json: string;
    response_markdown: string;
    error_text: string | null;
    duration_ms: number;
    issue_number: number;
    extra_outbox?: Array<{
      dedupe_key: string;
      issue_number: number | null;
      action: OutboxRow["action"];
      payload: unknown;
    }>;
  }): void {
    const now = Date.now();
    this.transaction(() => {
      this.db
        .prepare(
          `UPDATE requests
           SET status = ?, result_json = ?, response_markdown = ?, error_text = ?, duration_ms = ?, finished_at = ?
           WHERE request_id = ?`,
        )
        .run(
          params.status,
          params.result_json,
          params.response_markdown,
          params.error_text,
          params.duration_ms,
          now,
          params.request_id,
        );

      this.db
        .prepare(
          `INSERT OR IGNORE INTO outbox(dedupe_key, request_id, issue_number, action, payload_json, status, created_at)
           VALUES (?, ?, ?, 'create_comment', ?, 'pending', ?)`,
        )
        .run(
          `reply:${params.request_id}`,
          params.request_id,
          params.issue_number,
          JSON.stringify({ body: params.response_markdown }),
          now,
        );

      for (const extra of params.extra_outbox ?? []) {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO outbox(dedupe_key, request_id, issue_number, action, payload_json, status, created_at)
             VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
          )
          .run(
            extra.dedupe_key,
            params.request_id,
            extra.issue_number,
            extra.action,
            JSON.stringify(extra.payload),
            now,
          );
      }
    });
  }

  enqueueOutbox(item: {
    dedupe_key: string;
    request_id: string | null;
    issue_number: number | null;
    action: OutboxRow["action"];
    payload: unknown;
  }): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO outbox(dedupe_key, request_id, issue_number, action, payload_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(
        item.dedupe_key,
        item.request_id,
        item.issue_number,
        item.action,
        JSON.stringify(item.payload),
        Date.now(),
      );
  }

  listDueOutbox(now = Date.now(), limit = 20): OutboxRow[] {
    return this.db
      .prepare(
        `SELECT * FROM outbox
         WHERE status IN ('pending', 'failed') AND next_retry_at <= ?
         ORDER BY id ASC LIMIT ?`,
      )
      .all(now, limit) as OutboxRow[];
  }

  countPendingOutbox(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) as c FROM outbox WHERE status IN ('pending', 'sending', 'failed')")
      .get() as { c: number };
    return row.c;
  }

  markOutboxSent(id: number, githubId: string | null, revision?:number): void {
    const now = Date.now();
    this.transaction(() => {
      const row = this.db.prepare("SELECT request_id, action, revision FROM outbox WHERE id = ?").get(id) as
        | { request_id: string | null; action: string; revision:number }
        | undefined;
      if (revision !== undefined && row?.revision !== revision) {
        this.db.prepare("UPDATE outbox SET github_id=COALESCE(github_id,?) WHERE id=?").run(githubId,id);
        return;
      }
      this.db
        .prepare("UPDATE outbox SET status = 'sent', github_id = ?, sent_at = ?, last_error = NULL, pending_post=0 WHERE id = ?")
        .run(githubId, now, id);
      if (row?.request_id && row.action === "create_comment") {
        this.db.prepare("UPDATE requests SET status = 'reported' WHERE request_id = ?").run(row.request_id);
      }
    });
  }

  markOutboxRetry(id: number, error: string, nextRetryAt: number, revision?:number): void {
    this.db
      .prepare("UPDATE outbox SET status = 'failed', attempts = attempts + 1, last_error = ?, next_retry_at = ? WHERE id = ? AND (? IS NULL OR revision=?)")
      .run(error.slice(0, 1000), nextRetryAt, id,revision??null,revision??null);
  }

  recoverOnStartup(workerName: string): { interruptedIds: string[]; pendingOutbox: number; acceptedIds: string[] } {
    const now = Date.now();
    const interruptedIds: string[] = [];
    const acceptedIds: string[] = [];
    this.transaction(() => {
      // Reset any in-flight outbox records from before crash back to pending
      this.db.prepare("UPDATE outbox SET status = 'pending', next_retry_at = 0 WHERE status = 'sending'").run();

      const stuckRunning = this.db
        .prepare("SELECT * FROM requests WHERE status IN ('running','running_async')")
        .all() as RequestDetailRow[];

      for (const req of stuckRunning) {
        interruptedIds.push(req.request_id);
        const note =
          req.side_effect_class === "mutating"
            ? "Worker restarted while a mutating request was running. Side effects were NOT replayed automatically; inspect local workspace state before retrying."
            : "Worker restarted while a read-only request was running. Marked interrupted; safe to re-submit.";
        const responseObj = {
          protocol: "gww/1.2" as const,
          request_id: req.request_id,
          session_id: req.session_id,
          thread_issue: req.issue_number,
          worker: workerName,
          status: "interrupted" as const,
          duration_ms: req.started_at ? Math.max(0, now - req.started_at) : 0,
          steps: [],
          blobs: [],
          error: note,
        };
        const md = `### 🛑 INTERRUPTED · \`${req.request_id}\`\n\n${note}\n\n\`\`\`gww-response\n${JSON.stringify(responseObj, null, 2)}\n\`\`\`\n`;

        this.db
          .prepare(
            "UPDATE requests SET status = 'interrupted', error_text = ?, result_json = ?, response_markdown = ?, finished_at = ? WHERE request_id = ?",
          )
          .run(note, JSON.stringify(responseObj), md, now, req.request_id);

        if (req.transport === "slack" && req.channel_id) {
          this.db
            .prepare(
              `INSERT INTO outbox(dedupe_key, request_id, issue_number, action, payload_json, status, created_at)
               VALUES (?, ?, 0, 'slack_reply', ?, 'pending', ?)
               ON CONFLICT(dedupe_key) DO UPDATE SET payload_json=json_set(excluded.payload_json,
               '$.uploaded_files',json_extract(outbox.payload_json,'$.uploaded_files'),
               '$.attempted_upload_keys',json_extract(outbox.payload_json,'$.attempted_upload_keys')),revision=outbox.revision+1,status='pending',attempts=0,next_retry_at=0`,
            )
            .run(
              `slack-reply:${req.request_id}`,
              req.request_id,
              JSON.stringify({
                channel_id: req.channel_id,
                channel_name: req.channel_name ?? req.channel_id,
                thread_ts: req.thread_ts ?? undefined,
                message_ts: req.thread_ts ?? undefined,
                response: responseObj,
              }),
              now,
            );
        } else if (req.transport !== "slack" && req.issue_number > 0) {
          this.db
            .prepare(
              `INSERT OR IGNORE INTO outbox(dedupe_key, request_id, issue_number, action, payload_json, status, created_at)
               VALUES (?, ?, ?, 'create_comment', ?, 'pending', ?)`,
            )
            .run(`reply:${req.request_id}`, req.request_id, req.issue_number, JSON.stringify({ body: md }), now);
        }
      }

      const accepted = this.db
        .prepare("SELECT request_id FROM requests WHERE status = 'accepted' ORDER BY created_at ASC")
        .all() as Array<{ request_id: string }>;
      for (const row of accepted) acceptedIds.push(row.request_id);
    });
    return { interruptedIds, pendingOutbox: this.countPendingOutbox(), acceptedIds };
  }

  getRequest(requestId: string): RequestDetailRow | undefined {
    return this.db.prepare("SELECT * FROM requests WHERE request_id = ?").get(requestId) as RequestDetailRow | undefined;
  }

  listRequests(limit = 50): GwwRequestRecordSummary[] {
    const rows = this.db
      .prepare("SELECT * FROM requests ORDER BY created_at DESC LIMIT ?")
      .all(limit) as RequestDetailRow[];
    return rows.map((r) => {
      let stepsCount = 0;
      try {
        const parsed = JSON.parse(r.payload_json) as { steps?: unknown[] };
        stepsCount = Array.isArray(parsed.steps) ? parsed.steps.length : 0;
      } catch {}
      return {
        request_id: r.request_id,
        session_id: r.session_id,
        transport: r.transport ?? "github",
        channel_id: r.channel_id ?? null,
        channel_name: r.channel_name ?? null,
        thread_ts: r.thread_ts ?? null,
        issue_number: r.issue_number,
        comment_id: r.comment_id,
        status: r.status,
        side_effect_class: r.side_effect_class,
        steps_count: stepsCount,
        duration_ms: r.duration_ms,
        created_at: r.created_at,
        finished_at: r.finished_at,
        summary_text: (r.context_markdown || r.request_id).slice(0, 140),
        error_text: r.error_text,
      };
    });
  }

  countRequests(): number {
    const row = this.db.prepare("SELECT COUNT(*) as c FROM requests").get() as { c: number };
    return row.c;
  }

  // --- Typed Blobs (P1-07) ---
  insertBlob(blob: Omit<BlobRow, "access_count">): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO blobs(
           blob_id, request_id, step_id, mime_type, encoding, size_bytes,
           sha256, file_path, width, height, created_at, expires_at, access_count
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      )
      .run(
        blob.blob_id,
        blob.request_id,
        blob.step_id,
        blob.mime_type,
        blob.encoding,
        blob.size_bytes,
        blob.sha256,
        blob.file_path,
        blob.width ?? null,
        blob.height ?? null,
        blob.created_at,
        blob.expires_at,
      );
  }

  getBlob(blobId: string, bumpAccess = false): BlobRow | undefined {
    const row = this.db.prepare("SELECT * FROM blobs WHERE blob_id = ?").get(blobId) as BlobRow | undefined;
    if (row && bumpAccess) {
      this.db.prepare("UPDATE blobs SET access_count = access_count + 1 WHERE blob_id = ?").run(blobId);
      row.access_count += 1;
    }
    return row;
  }

  listExpiredOrExcessBlobs(now: number, maxTotalBytes: number): BlobRow[] {
    const expired = this.db.prepare("SELECT * FROM blobs WHERE expires_at <= ?").all(now) as BlobRow[];
    const all = this.db
      .prepare("SELECT * FROM blobs WHERE expires_at > ? ORDER BY created_at DESC")
      .all(now) as BlobRow[];
    let total = 0;
    const excess: BlobRow[] = [];
    for (const row of all) {
      total += row.size_bytes;
      if (total > maxTotalBytes) excess.push(row);
    }
    return [...expired, ...excess];
  }

  deleteBlobRow(blobId: string): void {
    this.db.prepare("DELETE FROM blobs WHERE blob_id = ?").run(blobId);
  }

  // --- Workspaces (P0-04) ---
  upsertWorkspace(ws: GwwWorkspaceView): void {
    this.db
      .prepare(
        `INSERT INTO workspaces(workspace_id, path, mode, allow_exec, authorized_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET
           path = excluded.path,
           mode = excluded.mode,
           allow_exec = excluded.allow_exec,
           authorized_by = excluded.authorized_by`,
      )
      .run(
        ws.workspace_id,
        path.normalize(ws.path),
        ws.mode,
        ws.allow_exec ? 1 : 0,
        ws.authorized_by,
        ws.created_at,
      );
  }

  deleteWorkspace(workspaceId: string): void {
    this.db.prepare("DELETE FROM workspaces WHERE workspace_id = ?").run(workspaceId);
  }

  listWorkspaces(): GwwWorkspaceView[] {
    const rows = this.db.prepare("SELECT * FROM workspaces ORDER BY workspace_id ASC").all() as Array<{
      workspace_id: string;
      path: string;
      mode: "readwrite" | "readonly";
      allow_exec: number;
      authorized_by: string;
      created_at: number;
    }>;
    return rows.map((r) => ({
      workspace_id: r.workspace_id,
      path: r.path,
      mode: r.mode,
      allow_exec: Boolean(r.allow_exec),
      authorized_by: r.authorized_by,
      created_at: r.created_at,
    }));
  }

  getWorkspace(workspaceId: string): GwwWorkspaceView | undefined {
    return this.listWorkspaces().find((w) => w.workspace_id === workspaceId);
  }

  createPendingWorkspaceRequest(workspaceId: string, dirPath: string, requestId: string): GwwPendingWorkspaceRequest {
    const now = Date.now();
    const existing = this.db
      .prepare("SELECT * FROM pending_workspace_requests WHERE workspace_id = ? AND status = 'pending'")
      .get(workspaceId) as GwwPendingWorkspaceRequest | undefined;
    if (existing) return existing;
    const res = this.db
      .prepare(
        `INSERT INTO pending_workspace_requests(workspace_id, path, requested_by_request_id, status, created_at)
         VALUES (?, ?, ?, 'pending', ?)`,
      )
      .run(workspaceId, dirPath, requestId, now);
    return this.db
      .prepare("SELECT * FROM pending_workspace_requests WHERE id = ?")
      .get(Number(res.lastInsertRowid)) as GwwPendingWorkspaceRequest;
  }

  listPendingWorkspaceRequests(): GwwPendingWorkspaceRequest[] {
    return this.db
      .prepare("SELECT * FROM pending_workspace_requests WHERE status = 'pending' ORDER BY created_at DESC")
      .all() as GwwPendingWorkspaceRequest[];
  }

  resolvePendingWorkspaceRequest(id: number, status: "approved" | "denied"): GwwPendingWorkspaceRequest | undefined {
    this.db.prepare("UPDATE pending_workspace_requests SET status = ? WHERE id = ?").run(status, id);
    return this.db.prepare("SELECT * FROM pending_workspace_requests WHERE id = ?").get(id) as
      | GwwPendingWorkspaceRequest
      | undefined;
  }

  createPendingChannelBindRequest(
    channelId: string,
    name: string,
    workspace: string,
    requestId: string,
  ): GwwPendingChannelBindRequest {
    const now = Date.now();
    const existing = this.db
      .prepare(
        "SELECT * FROM pending_channel_bind_requests WHERE channel_id = ? AND workspace = ? AND status = 'pending'",
      )
      .get(channelId, workspace) as GwwPendingChannelBindRequest | undefined;
    if (existing) return existing;
    const res = this.db
      .prepare(
        `INSERT INTO pending_channel_bind_requests(channel_id, name, workspace, requested_by_request_id, status, created_at)
         VALUES (?, ?, ?, ?, 'pending', ?)`,
      )
      .run(channelId, name, workspace, requestId, now);
    return this.db
      .prepare("SELECT * FROM pending_channel_bind_requests WHERE id = ?")
      .get(Number(res.lastInsertRowid)) as GwwPendingChannelBindRequest;
  }

  listPendingChannelBindRequests(): GwwPendingChannelBindRequest[] {
    return this.db
      .prepare("SELECT * FROM pending_channel_bind_requests WHERE status = 'pending' ORDER BY created_at DESC")
      .all() as GwwPendingChannelBindRequest[];
  }

  resolvePendingChannelBindRequest(
    id: number,
    status: "approved" | "denied",
  ): GwwPendingChannelBindRequest | undefined {
    this.db.prepare("UPDATE pending_channel_bind_requests SET status = ? WHERE id = ?").run(status, id);
    return this.db.prepare("SELECT * FROM pending_channel_bind_requests WHERE id = ?").get(id) as
      | GwwPendingChannelBindRequest
      | undefined;
  }

  // --- Rolling GitHub write budget tracking (P0-01) ---
  recordGithubWrite(action: string, ts = Date.now()): void {
    this.db.prepare("INSERT INTO write_log(ts, action) VALUES (?, ?)").run(ts, action);
    // Prune records older than 2 hours
    this.db.prepare("DELETE FROM write_log WHERE ts < ?").run(ts - 2 * 3600 * 1000);
  }

  getWriteCounts(now = Date.now()): { last1m: number; last1h: number } {
    const r1m = this.db.prepare("SELECT COUNT(*) as c FROM write_log WHERE ts >= ?").get(now - 60_000) as { c: number };
    const r1h = this.db.prepare("SELECT COUNT(*) as c FROM write_log WHERE ts >= ?").get(now - 3_600_000) as { c: number };
    return { last1m: r1m.c, last1h: r1h.c };
  }
}
