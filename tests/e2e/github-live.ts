/**
 * Gate G0/G6 Live GitHub + Live KT-MCP End-to-End Verification
 * Runs against the real private repository example-owner/example-repo and real local KT-MCP (127.0.0.1:8765).
 * Creates 1 test session issue, dispatches 1 multi-step read-only batch, verifies real GitHub reply,
 * verifies ETag 304 on follow-up poll, and closes the test issue cleanly.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BlobStore } from "../../core/blob-store.js";
import { loadConfig } from "../../core/config.js";
import { GwwEngine } from "../../core/engine.js";
import { StepExecutor } from "../../core/executor.js";
import { RestGitHubClient } from "../../core/github-client.js";
import { PolicyEngine } from "../../core/policy.js";
import { AuditLogger, Redactor } from "../../core/redactor.js";
import { StateDb } from "../../core/state-db.js";
import { PROTOCOL_VERSION } from "../../shared/protocol.js";

async function main(): Promise<void> {
  const baseCfg = loadConfig();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gww-e2e-"));
  const cfg = {
    ...baseCfg,
    blobs: { ...baseCfg.blobs, dir: path.join(tmpDir, "blobs") },
    logging: { ...baseCfg.logging, state_dir: tmpDir, logs_dir: path.join(tmpDir, "logs") },
  };
  fs.mkdirSync(cfg.blobs.dir, { recursive: true });
  fs.mkdirSync(cfg.logging.logs_dir, { recursive: true });

  const redactor = new Redactor();
  const logger = new AuditLogger(cfg.logging.logs_dir, redactor);
  const db = new StateDb(path.join(tmpDir, "e2e.db"));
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
  const github = new RestGitHubClient({ config: cfg, db, redactor, logger });
  const executor = new StepExecutor({ config: cfg, db, policy, blobStore, redactor, logger });
  const engine = new GwwEngine({ config: cfg, db, github, policy, blobStore, executor, redactor, logger });

  await engine.start({ skipVerify: false, startLoop: false });

  // 1. Reuse existing open E2E smoke issue if present, otherwise create one
  const openBefore = await github.listOpenIssues();
  const existingSmoke = openBefore.items.find((i) => i.title.startsWith("[GWW E2E Smoke]"));
  let issueNumber: number;
  let issueUrl: string;
  let issueCreateMs = 0;
  let reqPostMs = 0;
  let reqId: string;

  if (existingSmoke) {
    issueNumber = existingSmoke.number;
    issueUrl = existingSmoke.html_url;
    const existingComments = await github.listIssueComments(issueNumber);
    const firstReq = existingComments.items.find((c) => c.body.includes("```gww-request"));
    const matchId = firstReq?.body.match(/"request_id"\s*:\s*"([^"]+)"/);
    reqId = matchId?.[1] ?? `e2e-${Date.now()}`;
    if (!firstReq) {
      const tReqPosted = Date.now();
      await github.createComment(
        issueNumber,
        `Run a read-only multi-step verification batch.\n\n\`\`\`gww-request\n${JSON.stringify(
          {
            protocol: PROTOCOL_VERSION,
            request_id: reqId,
            session_id: `e2e-session-${issueNumber}`,
            worker: cfg.worker.name,
            parallel: true,
            stop_on_error: false,
            steps: [
              { id: "ws_lunarium", op: "workspace.status", workspace: "project-1" },
              { id: "ws_nai", op: "workspace.status", workspace: "nai" },
              { id: "kt_tools", op: "kt.tools" },
              { id: "adb", op: "adb.probe" },
              { id: "f_read_ok", op: "fs.list", workspace: "f-read", params: { path: "D:\\workspaces\\gww" } },
            ],
          },
          null,
          2,
        )}\n\`\`\`\n`,
      );
      reqPostMs = Date.now() - tReqPosted;
    }
  } else {
    const tIssueStart = Date.now();
    const createdIssue = await github.createIssue({
      title: `[GWW E2E Smoke] ${new Date().toISOString()}`,
      body: "Automated GWW v1.2 live verification thread (read-only batch).",
      labels: ["gww:session"],
    });
    issueCreateMs = Date.now() - tIssueStart;
    issueNumber = createdIssue.number;
    issueUrl = createdIssue.html_url;

    reqId = `e2e-${Date.now()}`;
    const tReqPosted = Date.now();
    await github.createComment(
      issueNumber,
      `Run a read-only multi-step verification batch across \`project-1\`, \`nai\`, KT-MCP tools, and ADB.\n\n\`\`\`gww-request\n${JSON.stringify(
        {
          protocol: PROTOCOL_VERSION,
          request_id: reqId,
          session_id: `e2e-session-${issueNumber}`,
          worker: cfg.worker.name,
          parallel: true,
          stop_on_error: false,
          steps: [
            { id: "ws_lunarium", op: "workspace.status", workspace: "project-1" },
            { id: "ws_nai", op: "workspace.status", workspace: "nai" },
            { id: "kt_tools", op: "kt.tools" },
            { id: "adb", op: "adb.probe" },
            { id: "f_read_ok", op: "fs.list", workspace: "f-read", params: { path: "D:\\workspaces\\gww" } },
          ],
        },
        null,
        2,
      )}\n\`\`\`\n`,
    );
    reqPostMs = Date.now() - tReqPosted;
  }

  // Clear ETag cache from pre-check so engine polls cleanly from fresh state
  db.db.exec("DELETE FROM etag_cache");

  // 3. Poll using Hot-tier 2s cadence (handles GitHub eventual consistency on fresh issues/comments)
  const tPollStart = Date.now();
  let processed = 0;
  for (let attempt = 0; attempt < 5; attempt++) {
    const poll = await engine.pollOnce();
    processed += poll.processedRequests;
    if (processed > 0) break;
    await new Promise((r) => setTimeout(r, 2000));
  }
  const totalHandleMs = Date.now() - tPollStart;

  assert.equal(processed, 1, "Engine must discover and process the live GitHub request");
  const reqRow = db.getRequest(reqId);
  assert.ok(reqRow, "Request must be persisted in SQLite");
  assert.equal(reqRow.status, "reported", "Outbox must report reply back to GitHub");

  // 4. Verify real GitHub reply comment exists & contains valid gww-response
  const liveComments = await github.listIssueComments(issueNumber);
  const replyComment = liveComments.items.find((c) => c.body.includes("```gww-response") && c.body.includes(reqId));
  assert.ok(replyComment, "GitHub issue must contain the posted gww-response comment");

  // 5. Verify ETag 304 Not Modified on idle re-polls (1st idle poll primes ETag for updated since URL, 2nd hits 304)
  await engine.pollOnce();
  const before304 = engine.getTelemetry().poll_304_count;
  await engine.pollOnce();
  const after304 = engine.getTelemetry().poll_304_count;
  assert.ok(after304 > before304, `Expected ETag 304 hit on idle re-poll (${before304} -> ${after304})`);

  // 6. Close the E2E smoke issue cleanly
  await github.updateIssue(issueNumber, { state: "closed", labels: ["gww:done"] });

  const telemetry = engine.getTelemetry();
  console.log("=== GWW v1.2 Live GitHub E2E Verification Report ===");
  console.log(
    JSON.stringify(
      {
        repository: telemetry.repository,
        repository_id: telemetry.repository_id,
        test_issue_number: issueNumber,
        issue_url: issueUrl,
        request_id: reqId,
        request_status: reqRow.status,
        steps_duration_ms: reqRow.duration_ms,
        issue_create_rtt_ms: issueCreateMs,
        comment_post_rtt_ms: reqPostMs,
        poll_exec_reply_total_ms: totalHandleMs,
        etag_304_hits: after304,
        github_rate_remaining: telemetry.github_rate_remaining,
      },
      null,
      2,
    ),
  );

  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

main().catch((err) => {
  console.error("Live GitHub E2E failed:", err);
  process.exit(1);
});
