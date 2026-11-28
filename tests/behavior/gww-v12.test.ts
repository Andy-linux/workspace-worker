import { createHash as fixtureHash } from "node:crypto";
import { grepText } from "../../core/text-slicer.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { BlobStore } from "../../core/blob-store.js";
import type { GwwConfig } from "../../core/config.js";
import { GwwEngine } from "../../core/engine.js";
import { StepExecutor } from "../../core/executor.js";
import {
  GitHubRateLimitError,
  type GitHubComment,
  type GitHubIssue,
  type GitHubPollResult,
  type GitHubRateInfo,
  type GitHubTransport,
} from "../../core/github-client.js";
import { PolicyEngine } from "../../core/policy.js";
import { AuditLogger, Redactor } from "../../core/redactor.js";
import { runStepsWithConflictScheduler } from "../../core/scheduler.js";
import { StateDb } from "../../core/state-db.js";
import {
  extractGwwRequest,
  formatResponseComment,
  type GwwStep,
  type GwwStepResult,
} from "../../shared/protocol.js";

class MockGitHubTransport implements GitHubTransport {
  issues: GitHubIssue[] = [];
  comments = new Map<number, GitHubComment[]>();
  nextIssueNum = 1;
  nextCommentId = 100;
  failNextWrites = 0;
  rateLimitOnNextWrite = false;
  serverPollIntervalMs: number | null = null;
  etagVersionIssues = 0;
  lastIssuesEtagSeen = -1;
  commentEtagByIssue = new Map<number, number>();
  lastCommentEtagSeen = new Map<string, number>();

  createMockIssue(author: string, title: string, body: string, labels: string[] = ["gww:session"]): GitHubIssue {
    const now = new Date().toISOString();
    const issue: GitHubIssue = {
      id: 1000 + this.nextIssueNum,
      number: this.nextIssueNum++,
      title,
      body,
      state: "open",
      user_login: author,
      labels,
      created_at: now,
      updated_at: now,
      html_url: `https://github.com/example-owner/example-repo/issues/${this.nextIssueNum - 1}`,
      is_pull_request: false,
    };
    this.issues.push(issue);
    this.etagVersionIssues++;
    return issue;
  }

  addMockComment(issueNumber: number, author: string, body: string, updatedAt?: string): GitHubComment {
    const now = updatedAt ?? new Date().toISOString();
    const comment: GitHubComment = {
      id: this.nextCommentId++,
      body,
      user_login: author,
      created_at: now,
      updated_at: now,
      html_url: `https://github.com/example-owner/example-repo/issues/${issueNumber}#issuecomment-${this.nextCommentId - 1}`,
    };
    const arr = this.comments.get(issueNumber) ?? [];
    arr.push(comment);
    this.comments.set(issueNumber, arr);
    this.commentEtagByIssue.set(issueNumber, (this.commentEtagByIssue.get(issueNumber) ?? 0) + 1);
    return comment;
  }

  async verifyRepository() {
    return { id: 123456789, full_name: "example-owner/example-repo", private: true };
  }

  async listOpenIssues(): Promise<GitHubPollResult<GitHubIssue>> {
    if (this.lastIssuesEtagSeen === this.etagVersionIssues) {
      return { notModified: true, items: [], pollIntervalMs: this.serverPollIntervalMs };
    }
    this.lastIssuesEtagSeen = this.etagVersionIssues;
    return {
      notModified: false,
      items: this.issues.filter((i) => i.state === "open"),
      pollIntervalMs: this.serverPollIntervalMs,
    };
  }

  async listIssueComments(issueNumber: number, sinceIso?: string | null): Promise<GitHubPollResult<GitHubComment>> {
    const key = `${issueNumber}|${sinceIso ?? ""}`;
    const ver = this.commentEtagByIssue.get(issueNumber) ?? 0;
    if (this.lastCommentEtagSeen.get(key) === ver) {
      return { notModified: true, items: [], pollIntervalMs: this.serverPollIntervalMs };
    }
    this.lastCommentEtagSeen.set(key, ver);
    const all = this.comments.get(issueNumber) ?? [];
    const filtered = sinceIso ? all.filter((c) => c.updated_at >= sinceIso) : all;
    return { notModified: false, items: [...filtered], pollIntervalMs: this.serverPollIntervalMs };
  }

  async createComment(issueNumber: number, body: string): Promise<{ id: number; html_url: string }> {
    if (this.rateLimitOnNextWrite) {
      this.rateLimitOnNextWrite = false;
      throw new GitHubRateLimitError("Secondary rate limit", 429, 100);
    }
    if (this.failNextWrites > 0) {
      this.failNextWrites--;
      throw new Error("Simulated network outage during comment write");
    }
    const c = this.addMockComment(issueNumber, "example-owner", body);
    return { id: c.id, html_url: c.html_url };
  }

  async createIssue(params: { title: string; body: string; labels?: string[] }) {
    const iss = this.createMockIssue("example-owner", params.title, params.body, params.labels ?? []);
    return { number: iss.number, html_url: iss.html_url };
  }

  async updateIssue(issueNumber: number, patch: { state?: "open" | "closed"; labels?: string[] }): Promise<void> {
    const iss = this.issues.find((i) => i.number === issueNumber);
    if (!iss) return;
    if (patch.state) iss.state = patch.state;
    if (patch.labels) iss.labels = [...new Set([...iss.labels, ...patch.labels])];
    this.etagVersionIssues++;
  }

  async addLabels(issueNumber: number, labels: string[]): Promise<void> {
    const iss = this.issues.find((i) => i.number === issueNumber);
    if (!iss) return;
    iss.labels = [...new Set([...iss.labels, ...labels])];
    this.etagVersionIssues++;
  }

  getRateInfo(): GitHubRateInfo {
    return {
      remaining: 4990,
      limit: 5000,
      resetAt: Date.now() + 3600_000,
      backoffUntil: null,
      serverPollIntervalMs: this.serverPollIntervalMs,
    };
  }
}

function makeTempConfig(tmpDir: string, overrides?: Partial<GwwConfig["github"]>): GwwConfig {
  return {
    worker: {
      name: "worker-fixture",
      control_host: "127.0.0.1",
      control_port: 18788,
      max_parallel_steps: 4,
      max_concurrent_requests: 4,
      default_step_timeout_seconds: 15,
      max_step_timeout_seconds: 60,
      inline_wait_seconds: 5,
    },
    slack: {
      enabled: false,
      workspace_domain: "example.slack.com",
      app_id: "A0000000800",
      allowed_users: ["U0000000801"],
      max_wire_bytes: 10000,
      inline_max_chars: 11500,
      min_channel_write_gap_ms: 100,
      min_global_write_gap_ms: 50,
      upload_blobs_to_slack: true,
      reply_in_thread: true,
      add_status_reactions: false,
      channels: {},
    },
    github: {
      enabled: true,
      repository: "example-owner/example-repo",
      repository_id: 123456789,
      allowed_authors: ["example-owner"],
      hot_interval_ms: 2000,
      hot_window_ms: 90000,
      active_interval_ms: 5000,
      active_window_ms: 600000,
      warm_interval_ms: 15000,
      warm_window_ms: 1800000,
      idle_interval_ms: 60000,
      min_write_gap_ms: 100,
      write_budget_warn_per_hour: 250,
      write_budget_soft_cap_per_hour: 300,
      max_turns_per_thread: 3,
      max_thread_chars: 40000,
      max_comment_chars: 12000,
      max_comment_bytes: 16000,
      ...overrides,
    },
    tools: {
      adb_path: "adb",
      dotnet_path: "dotnet",
    },
    policy: {
      approval_mode: "auto",
      f_drive_readonly_enabled: true,
      f_drive_root: "F:\\",
      f_drive_max_glob_depth: 3,
      f_drive_max_glob_entries: 100,
      allow_remote_workspace_register: false,
      sensitive_path_patterns: [".kohakuterrarium", ".env", "api_keys", "connection.json", "DCRConsole", ".pem", ".key"],
    },
    blobs: {
      dir: path.join(tmpDir, "blobs"),
      max_total_bytes: 10 * 1024 * 1024,
      ttl_days: 7,
      inline_step_max_chars: 4000,
    },
    logging: {
      state_dir: tmpDir,
      logs_dir: path.join(tmpDir, "logs"),
      redact_secrets: true,
    },
    workspaces: {
      "project-1": { path: "D:\\workspaces\\project-1", mode: "readwrite", allow_exec: true },
      nai: { path: "D:\\workspaces\\project-2", mode: "readwrite", allow_exec: true },
      port: { path: "D:\\workspaces\\project-3", mode: "readwrite", allow_exec: true },
    },
  };
}

describe("GWW v1.2 Behavior Verification (G1–G4 / P0-01..P1-08)", () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gww-test-"));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("G1: Protocol parsing supports Markdown context + gww/1.2 batch, gww/1.0 legacy, ignores responses, flags invalid JSON", () => {
    const md = `Please check workspace status.\n\n\`\`\`gww-request\n${JSON.stringify({
      protocol: "gww/1.2",
      request_id: "r-1",
      session_id: "s-1",
      worker: "worker-fixture",
      parallel: true,
      steps: [{ id: "s1", op: "workspace.list" }],
    })}\n\`\`\`\n`;
    const ok = extractGwwRequest(md, { issueNumber: 1, commentId: 10 });
    assert.equal(ok.kind, "request");
    assert.equal(ok.request.request_id, "r-1");
    assert.equal(ok.request.context_markdown, "Please check workspace status.");

    const v10 = extractGwwRequest(
      JSON.stringify({
        protocol: "gww/1.0",
        worker: "worker-fixture",
        workspace: "project-1",
        operation: "workspace_status",
        parameters: {},
      }),
      { issueNumber: 2 },
    );
    assert.equal(v10.kind, "request");
    assert.equal(v10.request.steps[0]?.op, "workspace.status");

    const resp = extractGwwRequest("### ✅ SUCCEEDED\n\n```gww-response\n{}\n```", { issueNumber: 1 });
    assert.equal(resp.kind, "response");

    const bad = extractGwwRequest("```gww-request\n{ bad json }\n```", { issueNumber: 1 });
    assert.equal(bad.kind, "invalid");
  });

  test("P1-06: Resource Conflict Scheduler runs independent reads in parallel but strictly serializes conflicting file R/W, workspace builds, and ADB device ops", async () => {
    const timeline: Array<{ id: string; event: "start" | "end"; t: number }> = [];
    const t0 = Date.now();
    const steps: GwwStep[] = [
      // Independent reads should run in parallel
      { id: "r1", op: "fs.read", workspace: "project-1", params: { path: "a.txt" } },
      { id: "r2", op: "fs.read", workspace: "project-1", params: { path: "b.txt" } },
      // Write to a.txt must wait for r1; subsequent read of a.txt must wait for w1!
      { id: "w1", op: "fs.write", workspace: "project-1", params: { path: "a.txt" } },
      { id: "r3", op: "fs.read", workspace: "project-1", params: { path: "a.txt" } },
      // Same-device ADB commands must execute exclusively
      { id: "adb1", op: "adb.command", params: { serial: "dev1", args: ["shell", "echo", "1"] } },
      { id: "adb2", op: "adb.command", params: { serial: "dev1", args: ["shell", "echo", "2"] } },
    ];

    const results = await runStepsWithConflictScheduler({
      steps,
      parallel: true,
      maxParallel: 4,
      stopOnError: false,
      signal: new AbortController().signal,
      executeStep: async (step): Promise<GwwStepResult> => {
        timeline.push({ id: step.id, event: "start", t: Date.now() - t0 });
        await new Promise((r) => setTimeout(r, 45));
        timeline.push({ id: step.id, event: "end", t: Date.now() - t0 });
        return { id: step.id, op: step.op, status: "succeeded", duration_ms: 45 };
      },
    });

    assert.equal(results.length, 6);
    const getT = (id: string, ev: "start" | "end") => timeline.find((x) => x.id === id && x.event === ev)!.t;
    // r1 and r2 overlapped
    assert.ok(getT("r2", "start") < getT("r1", "end"), "Independent reads should overlap");
    // w1 started after r1 ended; r3 started after w1 ended
    assert.ok(getT("w1", "start") >= getT("r1", "end"), "Write must wait for earlier read on same file");
    assert.ok(getT("r3", "start") >= getT("w1", "end"), "Read must wait for earlier write on same file");
    // adb2 started after adb1 ended
    assert.ok(getT("adb2", "start") >= getT("adb1", "end"), "Same-device ADB commands must serialize");
  });

  test("P1-07: Typed Blob Store extracts PNG dimensions, paginates >60KB text, redacts secrets, and respects GitHub char/byte budgets", () => {
    const subDir = path.join(tmpDir, "blobs-test");
    const db = new StateDb(path.join(subDir, "worker.db"));
    const redactor = new Redactor();
    redactor.registerSecret("SUPER_SECRET_LIVE_VALUE_12345");
    const logger = new AuditLogger(path.join(subDir, "logs"), redactor);
    const store = new BlobStore({
      dir: path.join(subDir, "blobs"),
      maxTotalBytes: 5 * 1024 * 1024,
      ttlDays: 7,
      inlineMaxChars: 2000,
      db,
      redactor,
      logger,
    });
    try {

    // Minimal valid PNG header with width=1080, height=2400
    const pngBuf = Buffer.alloc(32);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngBuf, 0);
    pngBuf.writeUInt32BE(1080, 16);
    pngBuf.writeUInt32BE(2400, 20);
    const imgBlob = store.saveBinary({ requestId: "req-img", stepId: "s1", data: pngBuf, mimeType: "image/png" });
    assert.equal(imgBlob.mime_type, "image/png");
    assert.equal(imgBlob.width, 1080);
    assert.equal(imgBlob.height, 2400);
    assert.equal(imgBlob.encoding, "binary");
    assert.ok(fs.existsSync(imgBlob.file_path));

    // Large text with secrets
    const bigLines = Array.from({ length: 1500 }, (_, i) =>
      i === 750
        ? `ERROR line 751: token=ghp_fixture12345678901234567890 url=https://host/mcp/synthetic_fixture_1_00000000000000000000000 secret=SUPER_SECRET_LIVE_VALUE_12345`
        : `line ${i + 1}: payload data ${"x".repeat(60)}`,
    ).join("\n");

    const saved = store.saveText({ requestId: "req-big", stepId: "s2", text: bigLines, mimeType: "text/plain" });
    assert.equal(saved.truncated, true);
    assert.ok(!saved.preview.includes("SUPER_SECRET_LIVE_VALUE_12345"));
    assert.ok(!saved.preview.includes("ghp_fixture12345678901234567890"));
    assert.ok(!saved.preview.includes("synthetic_fixture_1_00000000000000000000000"));

    const page = store.readTextSlice({ blobId: saved.blob.blob_id, offsetLine: 750, maxLines: 5 });
    assert.equal(page.returned_lines, 5);
    assert.ok(page.content.includes("[REDACTED_SECRET]"));
    assert.ok(page.content.includes("[REDACTED_GH_TOKEN]"));
    assert.ok(page.content.includes("[REDACTED_MCP_SECRET]"));

    const grep = grepText(store.loadTextSource(saved.blob.blob_id).source,{pattern:"ERROR line 751"},{maxWireBytes:10000,serialize:v=>JSON.stringify(v)});
    assert.equal(grep.matches.length, 1);
    assert.equal(grep.matches[0]?.line, 751);
    // Persisted UTF-8 text may legitimately contain NULs (e.g. command logs).
    const nulText = "prefix\0payload\nNUL_TARGET\0suffix\n";
    const nulBlob = store.saveText({requestId:"req-nul",stepId:"s1",text:nulText,mimeType:"text/plain"}).blob;
    const nulView = store.loadTextSource(nulBlob.blob_id);
    assert.equal(nulView.source.decode(0,nulView.source.totalBytes),nulText);
    assert.equal(store.readTextSlice({blobId:nulBlob.blob_id,offsetLine:1,maxLines:2}).content,nulText);
    const nulHits=grepText(nulView.source,{pattern:"NUL_TARGET",context_lines:0},{maxWireBytes:10000,serialize:v=>JSON.stringify(v)});
    assert.equal(nulHits.matches.length,1);
    assert.equal(nulHits.matches[0]?.line,2);
    assert.equal(nulBlob.sha256,fixtureHash("sha256").update(nulText).digest("hex"));


    // Format comment budget enforcement (char + UTF-8 byte cap)
    const commentMd = formatResponseComment(
      {
        protocol: "gww/1.2",
        request_id: "req-big",
        session_id: "s1",
        thread_issue: 1,
        worker: "worker-fixture",
        status: "succeeded",
        duration_ms: 50,
        steps: [{ id: "s2", op: "fs.read", status: "succeeded", duration_ms: 50, output: "中文".repeat(20000), blob_id: saved.blob.blob_id }],
        blobs: [saved.blob, imgBlob],
      },
      { maxChars: 12000, maxBytes: 16000 },
    );
    assert.ok(commentMd.length <= 12000, `Comment exceeded char limit: ${commentMd.length}`);
    assert.ok(Buffer.byteLength(commentMd, "utf8") <= 16000, `Comment exceeded byte limit: ${Buffer.byteLength(commentMd, "utf8")}`);
    } finally {
      db.close();
    }
  });

  test("P0-02, P0-03, P0-04, P0-05, P1-08: End-to-end Engine dedupe, unauthorized block, F-read policy, thread rotation, and Outbox crash recovery", async () => {
    const subDir = path.join(tmpDir, "engine-test");
    fs.mkdirSync(subDir, { recursive: true });
    const cfg = makeTempConfig(subDir, { max_turns_per_thread: 2 });
    cfg.policy.f_drive_root = subDir;
    fs.mkdirSync(path.join(subDir,"pending-example"),{recursive:true});
    const db = new StateDb(path.join(subDir, "worker.db"));
    const redactor = new Redactor();
    const logger = new AuditLogger(path.join(subDir, "logs"), redactor);
    const policy = new PolicyEngine({ config: cfg, db, logger });
    const blobStore = new BlobStore({
      dir: cfg.blobs.dir,
      maxTotalBytes: cfg.blobs.max_total_bytes,
      ttlDays: cfg.blobs.ttl_days,
      inlineMaxChars: cfg.blobs.inline_step_max_chars,
      db,
      redactor,
      logger,
    });
    const github = new MockGitHubTransport();
    const executor = new StepExecutor({ config: cfg, db, policy, blobStore, redactor, logger });
    const engine = new GwwEngine({ config: cfg, db, github, policy, blobStore, executor, redactor, logger });

    await engine.start({ skipVerify: true, startLoop: false });

    // Create session issue #1
    github.createMockIssue("example-owner", "[GWW Session: test #1]", "Session initialized", ["gww:session"]);

    // 1. Unauthorized author comment must be ignored (0 responses)
    github.addMockComment(
      1,
      "evil-actor",
      `\`\`\`gww-request\n${JSON.stringify({
        protocol: "gww/1.2",
        request_id: "unauth-1",
        session_id: "test",
        worker: "worker-fixture",
        steps: [{ id: "s1", op: "workspace.list" }],
      })}\n\`\`\``,
    );

    // 2. Authorized request testing F-read policy: valid fs.list + rejected write on f-read + rejected sensitive path + remote workspace_register queued
    github.addMockComment(
      1,
      "example-owner",
      `Inspect F drive and test policy boundaries.\n\n\`\`\`gww-request\n${JSON.stringify({
        protocol: "gww/1.2",
        request_id: "req-turn-1",
        session_id: "test",
        worker: "worker-fixture",
        parallel: true,
        steps: [
          { id: "ok_list", op: "fs.list", workspace: "f-read", params: { path: subDir } },
          { id: "deny_write", op: "fs.write", workspace: "f-read", params: { path: "F:\\nope.txt", content: "x" } },
          { id: "deny_secret", op: "fs.read", workspace: "f-read", params: { path: "C:\\Users\\Example\\.kohakuterrarium\\api_keys.yaml" } },
          { id: "queue_ws", op: "workspace.request_register", params: { name: "homm5", path: path.join(subDir,"pending-example") } },
        ],
      })}\n\`\`\``,
    );

    // Simulate transient GitHub write failure during Turn 1 reply to verify Outbox persistence (P0-05)
    github.failNextWrites = 1;
    const p1 = await engine.pollOnce();
    assert.equal(p1.processedRequests, 1);
    assert.equal(db.getRequest("unauth-1"), undefined, "Unauthorized author must never be admitted");
    assert.equal(db.countPendingOutbox(), 1, "Failed GitHub comment write must remain persisted in Outbox");

    const r1 = db.getRequest("req-turn-1")!;
    const parsedR1 = JSON.parse(r1.result_json!) as { steps: GwwStepResult[] };
    assert.equal(parsedR1.steps.find((s) => s.id === "ok_list")?.status, "succeeded");
    assert.equal(parsedR1.steps.find((s) => s.id === "deny_write")?.status, "rejected");
    assert.equal(parsedR1.steps.find((s) => s.id === "deny_secret")?.status, "rejected");
    assert.equal(parsedR1.steps.find((s) => s.id === "queue_ws")?.status, "rejected");
    assert.equal(db.listPendingWorkspaceRequests().length, 1, "Pending workspace approval should be queued for Orca");

    // Next poll flushes Outbox WITHOUT re-executing req-turn-1, AND hits 304 on unchanged issues!
    await new Promise((r) => setTimeout(r, 3100)); // Wait past first 3s retry backoff
    const p2 = await engine.pollOnce();
    assert.equal(p2.processedRequests, 0, "Must never duplicate-execute req-turn-1");
    assert.equal(p2.outboxSent, 1, "Outbox must flush pending comment on retry");
    assert.equal(db.getRequest("req-turn-1")?.status, "reported");

    // 3. Turn 2 hits max_turns_per_thread = 2 -> auto-rotates to Issue #2 & closes Issue #1 (P0-02)!
    github.addMockComment(
      1,
      "example-owner",
      `\`\`\`gww-request\n${JSON.stringify({
        protocol: "gww/1.2",
        request_id: "req-turn-2",
        session_id: "test",
        worker: "worker-fixture",
        steps: [{ id: "s1", op: "workspace.list" }],
      })}\n\`\`\``,
    );
    await engine.pollOnce();
    const r2 = JSON.parse(db.getRequest("req-turn-2")!.result_json!) as { next_thread?: { issue_number: number } };
    assert.equal(r2.next_thread?.issue_number, 2, "Must rotate thread to Issue #2");
    assert.equal(github.issues.find((i) => i.number === 1)?.state, "closed", "Old thread #1 must be closed");
    assert.ok(github.issues.find((i) => i.number === 2)?.labels.includes("gww:session"));

    // 4. Crash recovery test (P0-05): simulate a mutating request stuck in 'running' before power loss!
    db.acceptRequest({
      request_id: "req-crash-mutating",
      session_id: "test",
      issue_number: 2,
      comment_id: 9999,
      body_sha256: "deadbeef",
      side_effect_class: "mutating",
      context_markdown: "Mutating build interrupted by crash",
      payload_json: JSON.stringify({ protocol: "gww/1.2", steps: [{ id: "b1", op: "build.gradle", workspace: "project-1" }] }),
      discovered_delay_ms: 500,
    });
    db.markRequestRunning("req-crash-mutating");

    const engineAfterRestart = new GwwEngine({ config: cfg, db, github, policy, blobStore, executor, redactor, logger });
    await engineAfterRestart.start({ skipVerify: true, startLoop: false });
    const crashedRow = db.getRequest("req-crash-mutating")!;
    assert.equal(crashedRow.status, "reported", "Crash recovery must report interrupted mutating request without replaying");
    assert.ok(crashedRow.error_text?.includes("NOT replayed automatically"));

    // 5. Server x-poll-interval compliance (P1-08)
    github.serverPollIntervalMs = 15000;
    assert.ok(engineAfterRestart.getEffectiveIntervalMs() >= 15000, "Must obey server x-poll-interval floor");

    db.close();
  });



});
