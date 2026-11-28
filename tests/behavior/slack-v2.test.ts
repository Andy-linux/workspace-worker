const tsOffset=Math.floor(Date.now()/1000)-1795759000;
const fixtureTs=(ts:string)=>{const [sec,micros]=ts.split(".");return String(Number(sec)+tsOffset)+"."+micros;};
import { decodePngBundle } from "../../core/png-bundle.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import type { WebClient } from "@slack/web-api";
import { BlobStore } from "../../core/blob-store.js";
import type { GwwConfig } from "../../core/config.js";
import { GwwEngine } from "../../core/engine.js";
import { StepExecutor } from "../../core/executor.js";
import type { GitHubTransport } from "../../core/github-client.js";
import { GlobalResourceLockManager } from "../../core/lock-manager.js";
import { PolicyEngine } from "../../core/policy.js";
import { AuditLogger, Redactor } from "../../core/redactor.js";
import { runStepsWithConflictScheduler } from "../../core/scheduler.js";
import {
  extractSlackGwwRequest,
  formatSlackResponseBlocks,
  serializedSlackWire,
  formatSlackResponseMessage,
  type SlackBlock,
} from "../../core/slack-codec.js";
import { SlackTransport } from "../../core/slack-transport.js";
import { StateDb } from "../../core/state-db.js";
import { PROTOCOL_VERSION, sha256Hex, type GwwStep } from "../../shared/protocol.js";

function makeConfig(subDir: string, overrides?: Partial<GwwConfig["slack"]>): GwwConfig {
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
      enabled: true,
      workspace_domain: "example.slack.com",
      app_id: "A0000000800",
      allowed_users: ["U0000000801"],
      max_wire_bytes: 10000,
      inline_max_chars: 3500,
      min_channel_write_gap_ms: 20,
      min_global_write_gap_ms: 10,
      upload_blobs_to_slack: true,
      reply_in_thread: true,
      add_status_reactions: true,
      channels: {
        C0000000004: { name: "#ws-example-4", workspace: "*" },
      },
      ...overrides,
    },
    github: {
      enabled: false,
      repository: "example-owner/example-repo",
      repository_id: 1,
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
      max_turns_per_thread: 12,
      max_thread_chars: 80000,
      max_comment_chars: 45000,
      max_comment_bytes: 56000,
    },
    tools: { adb_path: "adb", dotnet_path: "dotnet" },
    policy: {
      approval_mode: "auto",
      f_drive_readonly_enabled: true,
      f_drive_root: "F:\\",
      f_drive_max_glob_depth: 3,
      f_drive_max_glob_entries: 100,
      allow_remote_workspace_register: false,
      sensitive_path_patterns: [".env"],
    },
    blobs: {
      dir: path.join(subDir, "blobs"),
      max_total_bytes: 20 * 1024 * 1024,
      ttl_days: 7,
      inline_step_max_chars: 2500,
    },
    logging: { state_dir: subDir, logs_dir: path.join(subDir, "logs"), redact_secrets: true },
    workspaces: {},
  };
}

const noopGithub: GitHubTransport = {
  async verifyRepository() {
    return { id: 1, full_name: "example-owner/example-repo", private: true };
  },
  async listOpenIssues() {
    return { notModified: true, items: [], pollIntervalMs: null };
  },
  async listIssueComments() {
    return { notModified: true, items: [], pollIntervalMs: null };
  },
  async createComment() {
    return { id: 1, html_url: "" };
  },
  async createIssue() {
    return { number: 1, html_url: "" };
  },
  async updateIssue() {},
  async addLabels() {},
  getRateInfo() {
    return { remaining: 5000, limit: 5000, resetAt: Date.now() + 3600_000, backoffUntil: null, serverPollIntervalMs: null };
  },
};

describe("GWW v2.1 Slack Native Blocks, KT-MCP Status/Offset Fixes & Durable Outbox", () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gww-slack-v21-"));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("event.blocks (rich_text_preformatted & inline code) decodes special chars, URLs, paths, Emoji & nested backticks losslessly", () => {
    const exactPayload = {
      protocol: "gww/1.2",
      request_id: "fmt-probe-01",
      worker: "worker-fixture",
      steps: [
        {
          id: "e1",
          op: "comm.echo",
          params: {
            text: '中文 🚀 <tag> &lt; &amp; & "quotes" C:\\test\\name.txt https://example.com/a?x=1&y=2 | ```code```',
            newline: "first\nsecond",
            literal: "\\n",
          },
        },
      ],
    };

    // Simulate Slack's actual observed event shape: event.text IS mutated, while event.blocks rich_text_preformatted is raw!
    const mutatedEventText = `FORMAT-PROBE fenced\n\`\`\`{"protocol":"gww/1.2","corrupted":"<https://example.com/a?x=1&amp;y=2%22>"}\`\`\``;
    const rawBlocks: SlackBlock[] = [
      {
        type: "rich_text",
        elements: [
          { type: "rich_text_section", elements: [{ type: "text", text: "测试标准 JSON 代码块（含特殊字符）" }] },
          { type: "rich_text_preformatted", elements: [{ type: "text", text: JSON.stringify(exactPayload) }] },
        ],
      },
      { type: "context", block_id: "mcp_attribution_footer", elements: [] },
    ];

    const res = extractSlackGwwRequest(mutatedEventText, {
      channelId: "C0000000004",
      messageTs: fixtureTs("1795737321.371829"),
      boundWorkspace: "*",
      blocks: rawBlocks,
    });
    assert.equal(res.kind, "request");
    assert.equal(res.request.request_id, "fmt-probe-01");
    assert.equal(res.request.context_markdown, "测试标准 JSON 代码块（含特殊字符）");
    assert.equal(
      res.request.steps[0]?.params.text,
      '中文 🚀 <tag> &lt; &amp; & "quotes" C:\\test\\name.txt https://example.com/a?x=1&y=2 | ```code```',
    );
    assert.equal(res.request.steps[0]?.params.newline, "first\nsecond");
    assert.equal(res.request.steps[0]?.params.literal, "\\n");

    // Inline code (`style.code: true`) + channel workspace isolation + Base64 backup still work
    const mdContent = "# Hello\n```ts\nconst x = a < b && c > d;\n```";
    const inlineBlocks: SlackBlock[] = [
      {
        type: "rich_text",
        elements: [
          {
            type: "rich_text_section",
            elements: [
              { type: "text", text: "写入文档 " },
              {
                type: "text",
                style: { code: true },
                text: JSON.stringify({
                  protocol: "gww/1.2",
                  request_id: "slk-inline-1",
                  worker: "worker-fixture",
                  steps: [{ id: "w1", op: "fs.write", params: { path: "notes.md", content_b64: Buffer.from(mdContent).toString("base64") } }],
                }),
              },
            ],
          },
        ],
      },
    ];
    const inlineRes = extractSlackGwwRequest("fallback ignored", {
      channelId: "C_LUNARIUM",
      messageTs: fixtureTs("1795737322.000100"),
      boundWorkspace: "project-1",
      blocks: inlineBlocks,
    });
    assert.equal(inlineRes.kind, "request");
    assert.equal(inlineRes.request.steps[0]?.workspace, "project-1");
    assert.equal(inlineRes.request.steps[0]?.params.content, mdContent);

    // Fallback event.text with Slack's newline-stripped ```{...}``` format also parses cleanly
    const strippedText = 'GWW A02\n\n```{"protocol":"gww/1.2","request_id":"a02","worker":"worker-fixture","steps":[{"id":"p1","op":"comm.ping"}]}```';
    const fallbackRes = extractSlackGwwRequest(strippedText, {
      channelId: "C0000000004",
      messageTs: fixtureTs("1795736913.054439"),
      boundWorkspace: "*",
    });
    assert.equal(fallbackRes.kind, "request");
    assert.equal(fallbackRes.request.request_id, "a02");

    // Response JSON pasted into Slack is structurally ignored as `response`
    const respBlocks: SlackBlock[] = [
      {
        type: "rich_text",
        elements: [
          {
            type: "rich_text_preformatted",
            elements: [
              {
                type: "text",
                text: JSON.stringify({
                  protocol: "gww/1.2",
                  request_id: "r1",
                  worker: "worker-fixture",
                  status: "succeeded",
                  duration_ms: 12,
                  steps: [],
                  blobs: [],
                }),
              },
            ],
          },
        ],
      },
    ];
    const ignored = extractSlackGwwRequest("```json\n{}\n```", {
      channelId: "C0000000004",
      messageTs: fixtureTs("1795737325.000100"),
      blocks: respBlocks,
    });
    assert.equal(ignored.kind, "response");
  });

  test("Slack response formatter uses standard ```json fence, escapes nested backticks, and strictly stays under 3,500 chars", () => {
    const msg = formatSlackResponseMessage(
      {
        protocol: PROTOCOL_VERSION,
        request_id: "slk-big-1",
        session_id: "slack:C0000000004:1795.1",
        thread_issue: 0,
        worker: "worker-fixture",
        status: "succeeded",
        duration_ms: 42,
        steps: [
          {
            id: "s1",
            op: "comm.echo",
            status: "succeeded",
            duration_ms: 2,
            output: "has ```nested``` fence " + "X".repeat(100),
          },
        ],
        blobs: [],
        slack_files: [
          { file_id: "F01234567", filename: "blob_1.txt", mime_type: "text/plain", size_bytes: 4_194_304, sha256: "abc" },
        ],
      },
      { channelName: "#ws-example-4", maxChars: 3500 },
    );
    assert.ok(msg.length <= 3500, `Slack reply exceeded 3,500 chars: ${msg.length}`);
    assert.ok(!msg.includes("~~~~"), "Must NOT emit custom 4-tilde fences");
    assert.ok(msg.includes("```json\n"), "Must emit standard ```json code block");
    // Extract the fenced JSON block and confirm valid JSON parse
    const m = /```json\n([\s\S]*?)\n```/.exec(msg);
    assert.ok(m, "Must have clean single JSON code fence");
    const parsed = JSON.parse(m[1]!) as { request_id: string; slack_files?: Array<{ file_id: string }> };
    assert.equal(parsed.request_id, "slk-big-1");
    assert.equal(parsed.slack_files?.[0]?.file_id, "F01234567");
  });

  test("Native process state/exit_code mapping, short-task wait (no false promoted), stop_on_error, and unified 1-based fs.read offset", async () => {
    const subDir = path.join(tmpDir, "kt-fixes");
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, "sample.txt"), "LINE-1-FIRST\nLINE-2-SECOND\nLINE-3-THIRD\n", "utf8");

    const cfg = makeConfig(subDir);
    const db = new StateDb(path.join(subDir, "w.db"));
    const redactor = new Redactor();
    const logger = new AuditLogger(path.join(subDir, "logs"), redactor);
    const policy = new PolicyEngine({ config: cfg, db, logger });
    const blobs = new BlobStore({ dir: cfg.blobs.dir, maxTotalBytes: cfg.blobs.max_total_bytes, ttlDays: 7, inlineMaxChars: 2500, db, redactor, logger });
    const exec = new StepExecutor({ config: cfg, db, policy, blobStore: blobs, redactor, logger });

    db.upsertWorkspace({ workspace_id: "port", path: subDir, mode: "readwrite", allow_exec: true, authorized_by: "test", created_at: Date.now() });

    try {
      // 1. Short OK task + Failing task (exit 7) + Skipped task under stop_on_error: true
      const t0 = Date.now();
      const seqSteps: GwwStep[] = [
        { id: "fast_ok", op: "script.python", workspace: "port", wait_seconds: 15, params: { code: "print('ok')" } },
        { id: "fail7", op: "script.python", workspace: "port", wait_seconds: 15, params: { code: "import sys; sys.stderr.write('BOOM'); sys.exit(7)" } },
        { id: "must_skip", op: "comm.echo", params: { text: "MUST-NOT-RUN" } },
      ];
      const seqRes = await runStepsWithConflictScheduler({
        steps: seqSteps,
        parallel: false,
        maxParallel: 1,
        stopOnError: true,
        signal: new AbortController().signal,
        executeStep: (s) => exec.executeStep("req-kt-1", s, new AbortController().signal),
      });
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 12000, `Two short processes should both finish before even one 15s promotion deadline (took ${elapsed}ms)`);
      assert.equal(seqRes[0]?.status, "succeeded", "Short task with state=done must be succeeded, NOT promoted");
      assert.equal(seqRes[1]?.status, "failed", "Non-zero exit / state=error must map to failed");
      assert.equal(seqRes[1]?.exit_code, 7);
      assert.match(JSON.stringify(seqRes[1]?.output), /BOOM/);
      assert.equal(seqRes[2]?.status, "skipped", "stop_on_error must skip subsequent steps after failed step");

      // 2. Direct job.wait on a failed job (A10 regression!) must also report status=failed + exit_code=7
      const jw = await exec.executeStep("req-kt-2", { id: "w", op: "job.wait", workspace: "port", params: { job_id: seqRes[1]!.job_id, timeout: 5 } }, new AbortController().signal);
      assert.equal(jw.status, "failed");
      assert.equal(jw.exit_code, 7);

      // 3. Genuine promoted background task must ALSO halt subsequent steps when stop_on_error: true
      const promRes = await runStepsWithConflictScheduler({
        steps: [
          { id: "long_bg", op: "script.python", workspace: "port", wait_seconds: 1, params: { code: "import time; time.sleep(30)" } },
          { id: "after_bg", op: "comm.echo", params: { text: "SHOULD-SKIP" } },
        ],
        parallel: false,
        maxParallel: 1,
        stopOnError: true,
        signal: new AbortController().signal,
        executeStep: (s) => exec.executeStep("req-kt-3", s, new AbortController().signal),
      });
      assert.equal(promRes[0]?.status, "promoted");
      assert.equal(promRes[1]?.status, "skipped", "stop_on_error must not continue past an unfinished promoted background job");

      // 4. Unified 1-based offset: fs.read(offset=1, limit=1) and fs.read_many(offset=1, limit=1) BOTH return LINE-1-FIRST!
      const rRead = await exec.executeStep("req-off", { id: "r1", op: "fs.read", workspace: "port", params: { path: "sample.txt", offset: 1, limit: 1 } }, new AbortController().signal);
      const rMany = await exec.executeStep("req-off", { id: "r2", op: "fs.read_many", workspace: "port", params: { files: [{ path: "sample.txt", offset: 1, limit: 1 }] } }, new AbortController().signal);
      assert.ok(JSON.stringify(rRead.output).includes("LINE-1-FIRST"), `fs.read(offset=1) must return line 1, got: ${String(rRead.output)}`);
      assert.ok(JSON.stringify(rMany.output).includes("LINE-1-FIRST"), `fs.read_many(offset=1) must return line 1, got: ${String(rMany.output)}`);
      const rawSource=Buffer.from('\ufeffauthorization = "Bearer test"\r\nsecret = value\r\napi_key = lookup()\r\n');
      fs.writeFileSync(path.join(subDir,"raw-crlf.ts"),rawSource);
      const rawRead=await exec.executeStep("req-raw-crlf",{id:"raw",op:"fs.read",workspace:"port",params:{path:"raw-crlf.ts",mode:"bytes"}},new AbortController().signal);
      const rawPage=rawRead.output as {content:string;file_sha256:string;view_sha256:string;redacted:boolean};
      assert.equal(rawPage.content,rawSource.toString("utf8"));
      assert.equal(rawPage.file_sha256,sha256Hex(rawSource));
      assert.equal(rawPage.view_sha256,undefined);
      assert.equal(rawPage.redacted,false);
      const badEdit=await exec.executeStep("req-hash-stale",{id:"bad",op:"fs.edit",workspace:"port",params:{path:"raw-crlf.ts",old:"value",new:"changed",expected_sha256:"0".repeat(64)}},new AbortController().signal);
      assert.notEqual(badEdit.status,"succeeded");
      assert.match(badEdit.error??"",/STALE_FILE_HASH/);
      const goodEdit=await exec.executeStep("req-hash-current",{id:"good",op:"fs.edit",workspace:"port",params:{path:"raw-crlf.ts",old:"value",new:"changed",expected_sha256:rawPage.file_sha256}},new AbortController().signal);
      assert.equal(goodEdit.status,"succeeded");
      assert.equal(fs.readFileSync(path.join(subDir,"raw-crlf.ts"),"utf8"),rawSource.toString("utf8").replace("value","changed"));
      await exec.cancelActiveJobs();
      // PNG export has exactly the same workspace/path and source masking boundary as normal reads.
      const fixtureSecret=["GWW","SYNTHETIC","PRIVATE","VALUE","2026"].join("_");
      redactor.registerSecret(fixtureSecret);
      const bundleRaw=Buffer.from('authorization = "Bearer test"\r\n'+fixtureSecret+'\r\n');
      fs.writeFileSync(path.join(subDir,"bundle-secret.txt"),bundleRaw);
      fs.writeFileSync(path.join(subDir,".env"),"synthetic blocked fixture");
      const blocked=await exec.executeStep("req-png-deny",{id:"deny",op:"fs.bundle_png",workspace:"port",params:{files:[".env"]}},new AbortController().signal);
      assert.notEqual(blocked.status,"succeeded");assert.equal(blocked.blob_id,undefined);
      const blockedContext=await exec.executeStep("req-png-deny-context",{id:"deny",op:"context.render_png",workspace:"port",params:{path:".env"}},new AbortController().signal);
      assert.notEqual(blockedContext.status,"succeeded");assert.equal(blockedContext.blob_id,undefined);
      const exported=await exec.executeStep("req-png-export",{id:"export",op:"fs.bundle_png",workspace:"port",params:{files:["raw-crlf.ts","bundle-secret.txt"]}},new AbortController().signal);
      assert.equal(exported.status,"succeeded",exported.error);
      assert.ok(exported.blob_id);
      const bundleRow=blobs.getInfo(exported.blob_id!);assert.ok(bundleRow);
      const decodedBundle=decodePngBundle(fs.readFileSync(bundleRow!.file_path));
      assert.equal(decodedBundle.entries.length,2);
      assert.deepEqual(decodedBundle.entries[0]?.data,fs.readFileSync(path.join(subDir,"raw-crlf.ts")));
      assert.equal(decodedBundle.entries[0]?.redacted,false);
      const maskedEntry=decodedBundle.entries[1]!;
      assert.equal(maskedEntry.redacted,true);
      assert.equal(maskedEntry.file_sha256,sha256Hex(bundleRaw));
      assert.equal(maskedEntry.data.length,bundleRaw.length);
      assert.ok(!maskedEntry.data.toString("utf8").includes(fixtureSecret));
      assert.ok(maskedEntry.data.toString("utf8").includes('authorization = "Bearer test"\r\n'));

      // Experimental: blob.export_png (no workspace needed) and workspace-less text-only context.render_png.
      const savedLog = blobs.saveText({ requestId: "req-blob-png", stepId: "log", text: "line1\0nul\nline2\n中文\n", mimeType: "text/plain" });
      const blobPng = await exec.executeStep("req-blob-png", { id: "bp", op: "blob.export_png", params: { blob_id: savedLog.blob.blob_id } }, new AbortController().signal);
      assert.equal(blobPng.status, "succeeded", blobPng.error);
      assert.equal((blobPng.output as { experimental?: boolean }).experimental, undefined);
      const blobPngRow = blobs.getInfo(blobPng.blob_id!);
      assert.ok(blobPngRow);
      const decodedBlobPng = decodePngBundle(fs.readFileSync(blobPngRow!.file_path));
      assert.equal(decodedBlobPng.entries.length, 1);
      assert.equal(decodedBlobPng.entries[0]?.path, `${savedLog.blob.blob_id}.txt`);
      assert.equal(decodedBlobPng.entries[0]?.sha256, savedLog.blob.sha256);
      const binaryBlob = blobs.saveBinary({ requestId: "req-blob-bin", stepId: "bin", data: Buffer.from([1, 2, 3, 4]), mimeType: "application/octet-stream" });
      const binaryExport = await exec.executeStep("req-blob-bin", { id: "bpb", op: "blob.export_png", params: { blob_id: binaryBlob.blob_id } }, new AbortController().signal);
      assert.notEqual(binaryExport.status, "succeeded");
      const textOnlyCtx = await exec.executeStep("req-ctx-text", { id: "ct", op: "context.render_png", params: { text: "# Handoff\n中文上下文\n" } }, new AbortController().signal);
      assert.equal(textOnlyCtx.status, "succeeded", textOnlyCtx.error);
      assert.equal((textOnlyCtx.output as { experimental?: boolean }).experimental, undefined);
      const textOnlyRow = blobs.getInfo(textOnlyCtx.blob_id!);
      assert.ok(textOnlyRow);
      assert.equal(decodePngBundle(fs.readFileSync(textOnlyRow!.file_path)).entries[0]?.data.toString("utf8"), "# Handoff\n中文上下文\n");
      const pathNoWs = await exec.executeStep("req-ctx-path-nows", { id: "cp", op: "context.render_png", params: { path: "raw-crlf.ts" } }, new AbortController().signal);
      assert.notEqual(pathNoWs.status, "succeeded");

      // Final packing can defer a file that fitted in the provisional read_many page.
      fs.writeFileSync(path.join(subDir,"large-first.txt"),"A".repeat(6200));
      fs.writeFileSync(path.join(subDir,"deferred-second.txt"),"B".repeat(300));
      fs.writeFileSync(path.join(subDir,"large-other.txt"),"C".repeat(6200));
      const batch=await exec.executeStep("req-defer",{id:"many",op:"fs.read_many",workspace:"port",params:{files:[{path:"large-first.txt",mode:"bytes"},{path:"deferred-second.txt",mode:"bytes"}]}},new AbortController().signal);
      assert.equal((batch.output as {files:{status:string}[]}).files[1]?.status,"ok");
      const other=await exec.executeStep("req-defer",{id:"other",op:"fs.read",workspace:"port",params:{path:"large-other.txt",mode:"bytes"}},new AbortController().signal);
      const packed=exec.prepareWireResponse({protocol:PROTOCOL_VERSION,request_id:"req-defer",session_id:"fixture",thread_issue:0,worker:"worker",status:"succeeded",duration_ms:1,steps:[batch,other],blobs:[]});
      assert.equal((packed.steps[0]?.output as {files:{status:string}[]}).files[1]?.status,"deferred");
      fs.writeFileSync(path.join(subDir,"deferred-second.txt"),"CHANGED");
      const deferredEdit=await exec.executeStep("req-deferred-edit",{id:"edit",op:"fs.edit",workspace:"port",params:{path:"deferred-second.txt",old:"CHANGED",new:"D"}},new AbortController().signal);
      assert.equal(deferredEdit.status,"succeeded");
      assert.equal(fs.readFileSync(path.join(subDir,"deferred-second.txt"),"utf8"),"D");

      // Sorted search continuation, not directory traversal order.
      const grepRoot=path.join(subDir,"grep-fixture");
      fs.mkdirSync(path.join(grepRoot,"a"),{recursive:true});
      for(const f of ["a-file.txt","a/inner.txt","z.txt"])fs.writeFileSync(path.join(grepRoot,f),"x".repeat(180)+"TARGET_LONG_MATCH\n");
      fs.writeFileSync(path.join(grepRoot,"binary.txt"),Buffer.from([0,65,0,66]));
      let cursor:Record<string,unknown>={},matched:string[]=[];
      for(let i=0;i<4;i++){
        const result=await exec.executeStep("req-grep",{id:"grep",op:"fs.grep",workspace:"port",params:{path:"grep-fixture",pattern:"TARGET_LONG_MATCH",max_matches:1,...cursor}},new AbortController().signal);
        assert.equal(result.status,"succeeded");
        const o=result.output as {matches:{file:string;line:number;text:string}[];has_more:boolean;next_path:string;next_line:number};
        for(const m of o.matches){matched.push(m.file);assert.ok(m.text.includes("TARGET_LONG_MATCH"));}
        if(!o.has_more)break;
        cursor={start_path:o.next_path,start_line:o.next_line};
      }
      assert.deepEqual(matched,["grep-fixture/a-file.txt","grep-fixture/a/inner.txt","grep-fixture/z.txt"]);
      // Six image attachments: reserve their actual-shaped wire metadata before packing text.
      const images=Array.from({length:6},(_,i)=>({blob_id:"fixture-image-"+i,step_id:"images",mime_type:"image/png",encoding:"binary",size_bytes:128,sha256:sha256Hex(Buffer.from(String(i))),file_path:path.join(subDir,"fixture-"+i+".png")}));
      const imageReply=exec.prepareWireResponse({protocol:PROTOCOL_VERSION,request_id:"req-multi-image",session_id:"fixture",thread_issue:0,worker:"worker",status:"succeeded",duration_ms:1,steps:[other,{id:"images",op:"comm.probe_files",status:"succeeded",duration_ms:1}],blobs:images});
      imageReply.slack_files=images.map((b,i)=>({file_id:"F"+String(i).padStart(10,"0"),filename:path.basename(b.file_path),mime_type:b.mime_type,size_bytes:b.size_bytes,sha256:b.sha256,step_id:b.step_id}));
      const finalImageFrame=formatSlackResponseBlocks(imageReply,{maxWireBytes:cfg.slack.max_wire_bytes});
      assert.equal(finalImageFrame.response.slack_files?.length,6);
      assert.ok(Buffer.byteLength(serializedSlackWire(finalImageFrame),"utf8")<=cfg.slack.max_wire_bytes);



    } finally {
      db.close();
    }
  });

  test("Durable Slack Outbox, 429 Retry-After, duplicate delivery dedupe, pause persistence, and crash-restart recovery", async () => {
    const subDir = path.join(tmpDir, "outbox-recovery");
    fs.mkdirSync(subDir, { recursive: true });
    const cfg = makeConfig(subDir);
    const db = new StateDb(path.join(subDir, "w.db"));
    const redactor = new Redactor();
    const logger = new AuditLogger(path.join(subDir, "logs"), redactor);
    const policy = new PolicyEngine({ config: cfg, db, logger });
    const blobs = new BlobStore({ dir: cfg.blobs.dir, maxTotalBytes: cfg.blobs.max_total_bytes, ttlDays: 7, inlineMaxChars: 2500, db, redactor, logger });
    const exec = new StepExecutor({ config: cfg, db, policy, blobStore: blobs, redactor, logger });
    const engine = new GwwEngine({ config: cfg, db, github: noopGithub, policy, blobStore: blobs, executor: exec, redactor, logger });

    let postAttempts = 0;
    let failMode: "none" | "network" | "rate_limit" = "network";
    const postedMessages: Array<{ channel: string; text: string; thread_ts?: string; blocks?: unknown[]; mrkdwn?: boolean }> = [];
    const reactions: string[] = [];

    const mockWeb = {
      chat: {
        postMessage: async (args: { channel: string; text: string; thread_ts?: string; blocks?: unknown[]; mrkdwn?: boolean }) => {
          postAttempts++;
          if (failMode === "network") {
            throw Object.assign(new Error("Simulated connection refused before send"),{code:"ECONNREFUSED"});
          }
          if (failMode === "rate_limit") {
            const err = new Error("rate_limited") as Error & { retryAfter: number };
            err.retryAfter = 1;
            throw err;
          }
          postedMessages.push(args);
          return { ok: true, ts: `1795740000.${postAttempts}` };
        },
      },
      reactions: {
        add: async (args: { name: string }) => {
          reactions.push(`+${args.name}`);
          return { ok: true };
        },
        remove: async (args: { name: string }) => {
          reactions.push(`-${args.name}`);
          return { ok: true };
        },
      },
      filesUploadV2: async () => ({ files: [{ id: "F_MOCK_1" }] }),
    } as unknown as WebClient;

    const slack = new SlackTransport({
      config: cfg,
      db,
      blobStore: blobs,
      redactor,
      logger,
      onRequest: (p) => engine.executeSlackRequest(p),
      isPaused: () => engine.isPaused(),
      onConnected: () => {
        void engine.drainOutbox();
      },
      webClient: mockWeb,
    });
    slack.bootstrapChannels();
    engine.attachSlack(slack);

    try {
      const eventBlocks: SlackBlock[] = [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_preformatted",
              elements: [
                {
                  type: "text",
                  text: JSON.stringify({
                    protocol: "gww/1.2",
                    request_id: "slk-outbox-01",
                    worker: "worker-fixture",
                    steps: [{ id: "p1", op: "comm.ping" }],
                  }),
                },
              ],
            },
          ],
        },
      ];

      // 1. Network drops while posting reply -> task runs ONCE, reply stays durably in SQLite Outbox
      await slack.handleIncomingMessage(
        {
          type: "message",
          channel: "C0000000004",
          user: "U0000000801",
          text: "```json\n{}\n```",
          blocks: eventBlocks,
          ts: fixtureTs("1795740001.000100"),
        },
        { envelopeId: "env-1", eventId: "Ev001" },
      );

      assert.equal(db.getRequest("slk-outbox-01")?.status, "succeeded");
      assert.equal(db.countPendingOutbox(), 1, "Failed Slack reply must stay persisted in Outbox");
      assert.equal(postedMessages.length, 0);

      // 2. Duplicate event delivery (same event_id or same channel+ts) must NOT re-execute!
      await slack.handleIncomingMessage(
        {
          type: "message",
          channel: "C0000000004",
          user: "U0000000801",
          text: "```json\n{}\n```",
          blocks: eventBlocks,
          ts: fixtureTs("1795740001.000100"),
        },
        { envelopeId: "env-2", eventId: "Ev001" },
      );
      assert.equal(db.countRequests(), 1, "Duplicate delivery must not create second request");

      // 3. Test 429 Retry-After handling in Outbox
      failMode = "rate_limit";
      db.db.prepare("UPDATE outbox SET next_retry_at = 0").run();
      const sentOn429 = await engine.drainOutbox();
      assert.equal(sentOn429, 0);
      const outboxRow = db.db.prepare("SELECT next_retry_at, last_error FROM outbox LIMIT 1").get() as { next_retry_at: number; last_error: string };
      assert.ok(outboxRow.last_error.includes("429") || outboxRow.last_error.includes("rate limited"));
      assert.ok(outboxRow.next_retry_at > Date.now(), "429 must defer retry per Retry-After");

      // 4. Network recovers -> Outbox flushes reply and marks request 'reported' WITHOUT re-executing!
      failMode = "none";
      db.db.prepare("UPDATE outbox SET next_retry_at = 0").run();
      const flushed = await engine.drainOutbox();
      assert.equal(flushed, 1);
      assert.equal(db.countPendingOutbox(), 0);
      assert.equal(db.getRequest("slk-outbox-01")?.status, "succeeded");
      assert.equal(postedMessages.length, 1);
      assert.ok(Array.isArray(postedMessages[0]!.blocks) && postedMessages[0]!.blocks.length > 0, "Outbound Slack reply must use native rich_text_preformatted blocks");
      assert.equal(postedMessages[0]!.mrkdwn, false, "Outbound Slack reply with blocks must disable mrkdwn mutation");

      // 5. Manual pause stays paused and refuses to execute new Slack tasks
      engine.pause();
      assert.equal(engine.isPaused(), true);
      await slack.handleIncomingMessage(
        {
          type: "message",
          channel: "C0000000004",
          user: "U0000000801",
          text: '```{"protocol":"gww/1.2","request_id":"slk-while-paused","worker":"worker-fixture","steps":[{"id":"p1","op":"comm.ping"}]}```',
          ts: fixtureTs("1795740005.000100"),
        },
        { envelopeId: "env-3", eventId: "Ev003" },
      );
      assert.equal(db.getRequest("slk-while-paused"), undefined, "Paused worker must NOT execute or admit task");
      assert.ok(postedMessages.some((m) => m.text.includes("PAUSED")), "Paused worker must notify caller cleanly");
      assert.equal(engine.isPaused(), true, "Worker must remain paused");
      const restarted = new GwwEngine({ config: cfg, db, github: noopGithub, policy, blobStore: blobs, executor: exec, redactor, logger });
      assert.equal(restarted.isPaused(), true, "Paused state must persist across Core restarts");
      restarted.resume();
      assert.equal(restarted.isPaused(), false);
      restarted.stop();

      // 6. Crash-restart recovery for a mutating Slack request stuck in 'running'
      db.acceptRequest({
        request_id: "slk-crash-mutating",
        session_id: "slack:C0000000004:1795740010.000100",
        transport: "slack",
        channel_id: "C0000000004",
        channel_name: "#ws-example-4",
        thread_ts: fixtureTs("1795740010.000100"),
        issue_number: 0,
        comment_id: null,
        body_sha256: "abc123",
        side_effect_class: "mutating",
        context_markdown: "Mutating Slack task interrupted by restart",
        payload_json: JSON.stringify({ protocol: "gww/1.2", steps: [{ id: "b1", op: "build.gradle", workspace: "project-1" }] }),
        discovered_delay_ms: 80,
      });
      db.markRequestRunning("slk-crash-mutating");

      const rec = db.recoverOnStartup("worker-fixture");
      assert.ok(rec.interruptedIds.includes("slk-crash-mutating"));
      assert.equal(db.countPendingOutbox(), 1, "Crash recovery must enqueue slack_reply notification in Outbox");
      const flushedAfterRestart = await engine.drainOutbox();
      assert.equal(flushedAfterRestart, 1);
      assert.equal(db.getRequest("slk-crash-mutating")?.status, "interrupted");
      assert.ok(
        postedMessages.some((m) => m.text.includes("slk-crash-mutating") && m.text.includes("INTERRUPTED")),
        "Crash recovery must post INTERRUPTED reply to Slack thread without replaying mutating steps",
      );
    } finally {
      engine.stop();
      db.close();
    }
  });

  test("Cross-request GlobalResourceLockManager serializes same-workspace builds across channels while running different workspaces in parallel", async () => {
    const locks = new GlobalResourceLockManager();
    const events: Array<{ tag: string; ev: "start" | "end"; t: number }> = [];
    const t0 = Date.now();

    const run = (tag: string, steps: GwwStep[]) =>
      runStepsWithConflictScheduler({
        steps,
        parallel: true,
        maxParallel: 4,
        stopOnError: false,
        signal: new AbortController().signal,
        globalLocks: locks,
        executeStep: async (s) => {
          events.push({ tag: `${tag}:${s.id}`, ev: "start", t: Date.now() - t0 });
          await new Promise((r) => setTimeout(r, 45));
          events.push({ tag: `${tag}:${s.id}`, ev: "end", t: Date.now() - t0 });
          return { id: s.id, op: s.op, status: "succeeded", duration_ms: 45 };
        },
      });

    await Promise.all([
      run("ch_lunarium_1", [{ id: "b1", op: "build.gradle", workspace: "project-1", params: {} }]),
      run("ch_nai", [{ id: "b2", op: "build.dotnet", workspace: "nai", params: {} }]),
      run("ch_lunarium_2", [{ id: "b3", op: "build.gradle", workspace: "project-1", params: {} }]),
    ]);

    const tOf = (tag: string, ev: "start" | "end") => events.find((e) => e.tag === tag && e.ev === ev)!.t;
    assert.ok(tOf("ch_nai:b2", "start") < tOf("ch_lunarium_1:b1", "end"));
    assert.ok(tOf("ch_lunarium_2:b3", "start") >= tOf("ch_lunarium_1:b1", "end"));
  });

  test("Stage-1 comm probes (ping, echo, probe_files PNG + 4MB log) & token redaction", async () => {
    const subDir = path.join(tmpDir, "exec-probes");
    fs.mkdirSync(subDir, { recursive: true });
    const cfg = makeConfig(subDir);
    const db = new StateDb(path.join(subDir, "w.db"));
    const redactor = new Redactor();
    redactor.registerSecret("xapp-1-A0000000000-fixture-123456");
    const logger = new AuditLogger(path.join(subDir, "logs"), redactor);
    const policy = new PolicyEngine({ config: cfg, db, logger });
    const blobs = new BlobStore({ dir: cfg.blobs.dir, maxTotalBytes: cfg.blobs.max_total_bytes, ttlDays: 7, inlineMaxChars: 2500, db, redactor, logger });
    const exec = new StepExecutor({ config: cfg, db, policy, blobStore: blobs, redactor, logger });

    try {
      const ping = await exec.executeStep("req-p", { id: "p1", op: "comm.ping", params: {} }, new AbortController().signal);
      assert.equal(ping.status, "succeeded");
      const pkg = JSON.parse(fs.readFileSync(new URL("../../../package.json", import.meta.url), "utf8"));
      assert.equal((ping.output as {version:string}).version,pkg.version);

      const probeFiles = await exec.executeStep(
        "req-p",
        { id: "f1", op: "comm.probe_files", params: { include_png: true, log_mb: 4 } },
        new AbortController().signal,
      );
      assert.equal(probeFiles.status, "succeeded");
      assert.equal(probeFiles.blobs?.length, 2);
      assert.equal(probeFiles.blobs!.find((b) => b.mime_type === "image/png")?.width, 128);
      assert.ok((probeFiles.blobs!.find((b) => b.mime_type === "text/plain")?.size_bytes ?? 0) >= 4 * 1024 * 1024);

      assert.equal(redactor.redactText("tok=xapp-1-A0000000001-fixture-654321 xoxb-1234-5678-abcd"), "tok=[REDACTED_SLACK_TOKEN] [REDACTED_SLACK_TOKEN]");
    } finally {
      db.close();
    }
  });

  test("B06/B11/B12/B08 + Persist-Before-ACK + Startup Catch-up: symmetric rich_text_preformatted, Blob before trim, exact line count, and zero crash-window loss", async () => {
    const subDir = path.join(tmpDir, "v22-parity");
    fs.mkdirSync(subDir, { recursive: true });
    // Trailing newline file: 3 real lines, NOT 4!
    fs.writeFileSync(path.join(subDir, "trailing.txt"), "L1\nL2\nL3\n", "utf8");

    const cfg = makeConfig(subDir);
    const db = new StateDb(path.join(subDir, "w.db"));
    const redactor = new Redactor();
    const logger = new AuditLogger(path.join(subDir, "logs"), redactor);
    const policy = new PolicyEngine({ config: cfg, db, logger });
    const blobs = new BlobStore({ dir: cfg.blobs.dir, maxTotalBytes: cfg.blobs.max_total_bytes, ttlDays: 7, inlineMaxChars: 2500, db, redactor, logger });
    const exec = new StepExecutor({ config: cfg, db, policy, blobStore: blobs, redactor, logger });
    const engine = new GwwEngine({ config: cfg, db, github: noopGithub, policy, blobStore: blobs, executor: exec, redactor, logger });

    db.upsertWorkspace({ workspace_id: "ws1", path: subDir, mode: "readwrite", allow_exec: false, authorized_by: "test", created_at: Date.now() });

    try {
      // 1. B08: Trailing newline line count is exactly 3 in fs.read_many AND blob.read
      const rm = await exec.executeStep("req-b08", { id: "m1", op: "fs.read_many", workspace: "ws1", params: { files: [{ path: "trailing.txt", offset: 1, limit: 10 }] } }, new AbortController().signal);
      const rmParsed = rm.output as { files: Array<{ total_lines: number; returned_lines: number }> };
      assert.equal(rmParsed.files[0]?.total_lines, 3, "Trailing newline must NOT create a phantom 4th line");
      const savedBlob = blobs.saveText({ requestId: "req-b08", stepId: "b1", text: "L1\nL2\nL3\n", mimeType: "text/plain" });
      const blobPage = blobs.readTextSlice({ blobId: savedBlob.blob.blob_id, offsetLine: 1, maxLines: 10 });
      assert.equal(blobPage.total_lines, 3, "BlobStore readTextSlice must match exact 3-line count");

      // 2. B06/B11: Outbound rich_text_preformatted preserves special chars, HTML entities, URLs, Windows paths, and SHA-256 verbatim!
      const specialText = 'GWW-QA 中文・日本語 🚀 <tag> &lt; &gt; &amp; & "quotes" \'single\' | ```code``` ~~~~tilde~~~~\nC:\\test\\name.txt https://example.com/a?x=1&y=2\nliteral \\n';
      const expectedHash = sha256Hex(Buffer.from(specialText, "utf8"));
      const formattedSpecial = formatSlackResponseBlocks(
        {
          protocol: PROTOCOL_VERSION,
          request_id: "b11-exact",
          session_id: "slack:C0000000004:1.1",
          thread_issue: 0,
          worker: "worker-fixture",
          status: "succeeded",
          duration_ms: 5,
          steps: [{ id: "echo", op: "comm.echo", status: "succeeded", duration_ms: 1, output: { text: specialText, sha256: expectedHash } }],
          blobs: [],
        },
        { channelName: "#ws-example-4", maxChars: 3500 },
      );
      const rtBlock = formattedSpecial.blocks[0] as { type: string; elements: Array<{ type: string; elements: Array<{ text: string }> }> };
      assert.equal(rtBlock.type, "rich_text");
      const preEl = rtBlock.elements.find((e) => e.type === "rich_text_preformatted");
      assert.ok(preEl, "Must emit rich_text_preformatted block");
      const parsedOut = JSON.parse(preEl.elements[0]!.text) as { steps: Array<{ output: { text: string; sha256: string } }> };
      assert.equal(parsedOut.steps[0]?.output.text, specialText, "Outbound rich_text_preformatted must preserve every char verbatim");
      assert.equal(sha256Hex(Buffer.from(parsedOut.steps[0]!.output.text, "utf8")), expectedHash);

      // 3. B12: Multi-step response (each step < 2500 chars so 0 initial blobs, combined > 3500 chars) MUST materialize Blobs BEFORE trimming!
      const stepA = "STEP_A_START\n" + "A".repeat(6000) + "\nSTEP_A_END";
      const stepB = "STEP_B_START\n" + "B".repeat(6000) + "\nSTEP_B_END";
      const stepC = "STEP_C_START\n" + "C".repeat(6000) + "\nSTEP_C_END";
      const formattedB12 = formatSlackResponseBlocks(
        {
          protocol: PROTOCOL_VERSION,
          request_id: "b12-multi-trim",
          session_id: "slack:C0000000004:1.2",
          thread_issue: 0,
          worker: "worker-fixture",
          status: "succeeded",
          duration_ms: 12,
          steps: [
            { id: "a", op: "script.bash", status: "succeeded", duration_ms: 3, output: stepA },
            { id: "b", op: "script.bash", status: "succeeded", duration_ms: 4, output: stepB },
            { id: "c", op: "script.bash", status: "succeeded", duration_ms: 5, output: stepC },
          ],
          blobs: [],
        },
        {
          channelName: "#ws-example-4",
          maxWireBytes: 10000,
          materializeBlob: ({ requestId, stepId, text, mimeType }) =>
            blobs.saveText({ requestId, stepId, text, mimeType }).blob,
        },
      );
      assert.ok(Buffer.byteLength(serializedSlackWire(formattedB12),"utf8") <= 10000, "Complete Slack frame must stay <= 10,000 bytes");
      const trimmedSteps = formattedB12.response.steps.filter((s) => s.truncated);
      assert.ok(trimmedSteps.length > 0, "Multi-step oversized response must trigger budget trimming");
      for (const s of trimmedSteps) {
        assert.ok(s.blob_id, `B12 violation: truncated step '${s.id}' must have a materialized blob_id`);
        assert.ok(
          formattedB12.response.blobs.some((b) => b.blob_id === s.blob_id),
          `B12 violation: response.blobs must contain ${s.blob_id}`,
        );
        const recovered = blobs.loadTextSource(s.blob_id!);
        const expectedOrig = s.id === "a" ? stepA : s.id === "b" ? stepB : stepC;
        assert.equal(recovered.source.decode(0,recovered.source.totalBytes), expectedOrig, `blob.read(${s.blob_id}) must recover 100% of original untrimmed output`);
      }

      // 4. Persist-Before-ACK ordering + Startup recovery of crashed-after-ACK `accepted` Slack requests
      const timeline: string[] = [];
      const sentReplies: Array<{ text: string; blocks?: unknown[] }> = [];
      const historyMissed = [
        {
          ts: fixtureTs("1795749999.000100"),
          user: "U0000000801",
          text: "missed during outage",
          blocks: [
            {
              type: "rich_text",
              elements: [
                {
                  type: "rich_text_preformatted",
                  elements: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        protocol: "gww/1.2",
                        request_id: "slk-missed-startup-01",
                        worker: "worker-fixture",
                        steps: [{ id: "p1", op: "comm.ping" }],
                      }),
                    },
                  ],
                },
              ],
            },
          ],
        },
      ];
      const mockWeb = {
        conversations: {
          history: async () => ({ ok: true, messages: historyMissed }),
          replies: async () => ({ok:true,messages:[]}),
        },
        chat: {
          postMessage: async (args: { text: string; blocks?: unknown[] }) => {
            sentReplies.push({ text: args.text, blocks: args.blocks });
            return { ok: true, ts: `1795750000.${sentReplies.length}` };
          },
        },
        reactions: { add: async () => ({ ok: true }), remove: async () => ({ ok: true }) },
        filesUploadV2: async () => ({ files: [{ id: "F_X" }] }),
      } as unknown as WebClient;

      const slack = new SlackTransport({
        config: cfg,
        db,
        blobStore: blobs,
        redactor,
        logger,
        onRequest: (p) => engine.executeSlackRequest(p),
        isPaused: () => engine.isPaused(),
        webClient: mockWeb,
      });
      slack.bootstrapChannels();
      engine.attachSlack(slack);

      // Verify DB row is ALREADY persisted (`status === 'accepted'`) BEFORE ack() runs!
      await slack.handleIncomingMessage(
        {
          type: "message",
          channel: "C0000000004",
          user: "U0000000801",
          text: "probe",
          blocks: [
            {
              type: "rich_text",
              elements: [
                {
                  type: "rich_text_preformatted",
                  elements: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        protocol: "gww/1.2",
                        request_id: "slk-ack-order-01",
                        worker: "worker-fixture",
                        steps: [{ id: "p1", op: "comm.ping" }],
                      }),
                    },
                  ],
                },
              ],
            },
          ],
          ts: fixtureTs("1795749000.000100"),
        },
        { envelopeId: "env-ack-1", eventId: "EvAck1" },
        async () => {
          const rowAtAck = db.getRequest("slk-ack-order-01");
          timeline.push(rowAtAck?.status === "accepted" ? "persisted_before_ack" : "missing_at_ack");
        },
      );
      assert.deepEqual(timeline, ["persisted_before_ack"], "Request MUST be durably accepted in SQLite BEFORE ack()");
      assert.equal(db.getRequest("slk-ack-order-01")?.status, "succeeded");

      // Startup catch-up recovers missed message posted after watermark (`1795749000.000100`)
      db.setMeta("slack_last_ts:C0000000004",fixtureTs("1795749000.000100"));
      const caught = await slack.catchUpMissedMessages();
      assert.equal(caught, 1, "catchUpMissedMessages must recover missed message posted after watermark");
      for(let i=0;i<50&&db.getRequest("slk-missed-startup-01")?.status!=="succeeded";i++) await new Promise<void>(r=>setTimeout(r,10));
      assert.equal(db.getRequest("slk-missed-startup-01")?.status, "succeeded");

      // Crash-after-ACK recovery for `accepted` readonly & mutating Slack requests on engine.start()
      db.acceptRequest({
        request_id: "slk-accepted-ro",
        session_id: "slack:C0000000004:1795750010.1",
        transport: "slack",
        channel_id: "C0000000004",
        channel_name: "#ws-example-4",
        thread_ts: fixtureTs("1795750010.1"),
        issue_number: 0,
        comment_id: null,
        body_sha256: "rohash",
        side_effect_class: "readonly",
        context_markdown: "Readonly crashed right after ACK",
        payload_json: JSON.stringify({
          protocol: "gww/1.2",
          request_id: "slk-accepted-ro",
          session_id: "slack:C0000000004:1795750010.1",
          worker: "worker-fixture",
          parallel: false,
          stop_on_error: false,
          steps: [{ id: "p1", op: "comm.ping", params: {} }],
          context_markdown: "",
          body_sha256: "rohash",
        }),
        discovered_delay_ms: 50,
      });
      db.acceptRequest({
        request_id: "slk-accepted-mut",
        session_id: "slack:C0000000004:1795750011.1",
        transport: "slack",
        channel_id: "C0000000004",
        channel_name: "#ws-example-4",
        thread_ts: fixtureTs("1795750011.1"),
        issue_number: 0,
        comment_id: null,
        body_sha256: "muthash",
        side_effect_class: "mutating",
        context_markdown: "Mutating crashed right after ACK",
        payload_json: JSON.stringify({
          protocol: "gww/1.2",
          request_id: "slk-accepted-mut",
          session_id: "slack:C0000000004:1795750011.1",
          worker: "worker-fixture",
          parallel: false,
          stop_on_error: false,
          steps: [{ id: "w1", op: "fs.write", workspace: "ws1", params: { path: "nope.txt", content: "x" } }],
          context_markdown: "",
          body_sha256: "muthash",
        }),
        discovered_delay_ms: 50,
      });

      const cfgNoSlackStart = makeConfig(subDir, { enabled: false });
      const engineRestart = new GwwEngine({ config: cfgNoSlackStart, db, github: noopGithub, policy, blobStore: blobs, executor: exec, redactor, logger });
      engineRestart.attachSlack(slack);
      await engineRestart.start({ skipVerify: true, startLoop: false });
      assert.equal(db.getRequest("slk-accepted-ro")?.status, "succeeded", "Crashed-after-ACK readonly Slack request must auto-execute & report");
      assert.equal(db.getRequest("slk-accepted-mut")?.status, "interrupted", "Crashed-after-ACK mutating Slack request must report INTERRUPTED without executing");
      assert.ok(!fs.existsSync(path.join(subDir, "nope.txt")), "Mutating Slack request must NOT auto-execute after crash");
      engineRestart.stop();
    } finally {
      engine.stop();
      db.close();
    }
  });

  test("Slack promoted job keeps only explicit mutex and updates original receipt after later same-channel work", async () => {
    const subDir = path.join(tmpDir, "v24-live-revision");
    fs.mkdirSync(subDir, { recursive: true });
    const cfg = makeConfig(subDir);
    cfg.slack.upload_blobs_to_slack = true;
    const db = new StateDb(path.join(subDir, "w.db"));
    const redactor = new Redactor();
    const logger = new AuditLogger(path.join(subDir, "logs"), redactor);
    const policy = new PolicyEngine({ config: cfg, db, logger });
    const blobs = new BlobStore({ dir: cfg.blobs.dir, maxTotalBytes: cfg.blobs.max_total_bytes, ttlDays: 7, inlineMaxChars: 2500, db, redactor, logger });
    const exec = new StepExecutor({ config: cfg, db, policy, blobStore: blobs, redactor, logger });
    const restartsAtPostCount: number[] = [];
    const engine = new GwwEngine({onRestart: () => {restartsAtPostCount.push(posts.length);},  config: cfg, db, github: noopGithub, policy, blobStore: blobs, executor: exec, redactor, logger });
    db.upsertWorkspace({ workspace_id: "port", path: subDir, mode: "readwrite", allow_exec: true, authorized_by: "test", created_at: Date.now() });
    type Call = {text: string; ts?: string; blocks?: unknown[]};
    const posts: Call[] = [], updates: Call[] = [];
    let uploadAttempts=0;
    let uploadMode: "rate" | "accept" = "rate";
    const web = {files: {getUploadURLExternal: async () => { uploadAttempts++; if(uploadMode==="rate")throw Object.assign(new Error("simulated upload 429"),{retryAfter:5}); else return {file_id:"FMOCK"+uploadAttempts,upload_url:"https://files.slack.com/fixture/"+uploadAttempts}; }, completeUploadExternal: async()=>({ok:true})}, chat: {
      postMessage: async (args: Call) => {posts.push(args); return {ok:true,ts:"1795740000."+String(posts.length).padStart(6,"0")};},
      update: async (args: Call) => {updates.push(args); return {ok:true,ts:args.ts};},
    }, reactions: {add: async () => ({ok:true}), remove: async () => ({ok:true})}} as unknown as WebClient;
    const slack = new SlackTransport({config:cfg,db,blobStore:blobs,redactor,logger,
      onRequest:p=>engine.executeSlackRequest(p), onConnected:()=>{void engine.drainOutbox();},webClient:web});
    slack.bootstrapChannels();
    engine.attachSlack(slack);
    const submit = (id: string, serial: number, step: object) => {
      const value = {protocol:"gww/1.2",request_id:id,worker:"worker-fixture",steps:[step]};
      const blocks: SlackBlock[] = [{type:"rich_text",elements:[{type:"rich_text_preformatted",elements:[{type:"text",text:JSON.stringify(value)}]}]}];
      return slack.handleIncomingMessage({type:"message",channel:"C0000000004",user:"U0000000801",
        text:"",blocks,ts:fixtureTs("1795740001."+String(serial).padStart(6,"0"))},{envelopeId:"v24-"+serial,eventId:"V24-"+serial});
    };
    const until = async (f:()=>boolean) => {
      const end=Date.now()+8500;
      while(!f()&&Date.now()<end) await new Promise<void>(r=>setTimeout(r,25));
      assert.ok(f(),"expected state did not converge");
    };
    const gate=path.join(subDir,"enable.txt");
    const long = {id:"run",op:"script.python",workspace:"port",wait_seconds:1,
      params:{mutex:"fixture",code:"from pathlib import Path\nimport time\nwhile not Path('enable.txt').exists(): time.sleep(.03)\nprint('finished')"}};
    try {
      const parts = ["NAI-Utility-Tool/src","NAI-Utility-Tool/tests","NAI-Behavior-Reference/src","NAI-Behavior-Reference/tests","abc","abcd"];
      for (const dir of parts) fs.mkdirSync(path.join(subDir,dir),{recursive:true});
      fs.mkdirSync(path.join(subDir,"NAI-Utility-Tool",".git"));
      fs.writeFileSync(path.join(subDir,"NAI-Behavior-Reference",".git"),"gitdir: ../metadata");
      const checkPair=async (first:string,second:string,blocked:boolean) => {
        const m=new GlobalResourceLockManager();
        const plan=(dir:string)=>exec.lockPlan({id:"l",op:"script.python",workspace:"port",params:{cwd:dir}});
        await m.withLocks(plan(first),undefined,async()=>{
          const controller = new AbortController();
          const timer=setTimeout(()=>controller.abort(),45);
          try {
            const next=m.withLocks(plan(second),controller.signal,async()=>true);
            if(blocked) await assert.rejects(next,/Aborted/);
            else assert.equal(await next,true);
          }finally{clearTimeout(timer);}
        });
      };
      await checkPair(".","NAI-Utility-Tool",true);
      await checkPair("NAI-Utility-Tool/src","NAI-Utility-Tool/tests",true);
      await checkPair("NAI-Behavior-Reference/src","NAI-Behavior-Reference/tests",true);
      await checkPair("NAI-Utility-Tool","NAI-Behavior-Reference",false);
      await checkPair("abc","abcd",false);
      if(process.platform==="win32") await checkPair("ABC","abc",true);
      await submit("v24-long",1,long);
      await until(()=>posts.length===1);
      assert.equal(db.getRequest("v24-long")?.status,"running_async");
      assert.match(posts[0]?.text??"",/RUNNING_ASYNC/);
      assert.equal(JSON.parse(db.getRequest("v24-long")!.result_json!).metrics.steps_failed,0);
      await submit("v24-reuse-scope",2,{id:"short",op:"script.python",workspace:"port",wait_seconds:15,
        params:{code:"print('same scope available')"}});
      assert.equal(db.getRequest("v24-reuse-scope")?.status,"succeeded");
      await submit("v24-lock-busy",3,{id:"short",op:"script.python",workspace:"port",
        params:{mutex:"fixture",lock_timeout_ms:150,code:"print('must not run')"}});
      assert.match(db.getRequest("v24-lock-busy")?.result_json??"",/LOCK_BUSY/);
      await submit("v24-long",4,long);
      await until(()=>posts.length===4);
      assert.match(JSON.stringify(posts[3]),/running_async/);
      fs.writeFileSync(gate,"done");
      await until(()=>updates.length===1);
      assert.equal(db.getRequest("v24-long")?.status,"succeeded");
      assert.equal(updates[0]?.ts,"1795740000.000001");
      assert.match(JSON.stringify(updates[0]),/finished/);
      assert.equal(posts.length,4);
      await submit("v24-restart",5,{id:"restart",op:"worker.restart"});
      await until(()=>restartsAtPostCount.length===1);
      assert.deepEqual(restartsAtPostCount,[5]);
      assert.equal(db.getRequest("v24-restart")?.status,"succeeded");
      assert.match(JSON.stringify(posts[4]),/scheduled_after_delivery/);
      await submit("v24-upload-fallback",6,{id:"probe",op:"comm.probe_files",params:{include_png:true,log_mb:1}});
      await until(()=>posts.length===6);
      assert.equal(uploadAttempts,1);
      assert.match(JSON.stringify(posts[5]),/blob_id/);
      assert.doesNotMatch(JSON.stringify(posts[5]),/slack_files/);
      uploadMode="accept";
      const originalFetch=globalThis.fetch;
      const releases:Array<()=>void>=[];
      let networkActive=0,networkPeak=0;
      globalThis.fetch=async (input,init)=>{
        if(!String(input).startsWith("https://files.slack.com/fixture/"))return originalFetch(input,init);
        networkActive++;
        networkPeak=Math.max(networkPeak,networkActive);
        await new Promise<void>(resolve=>releases.push(resolve));
        networkActive--;
        return new Response(null,{status:200});
      };
      try {
        const probe={id:"probe",op:"comm.probe_files",params:{include_png:true,log_mb:1}};
        await Promise.all([7,8,9].map(i=>submit("v24-upload-"+i,i,probe)));
        await until(()=>releases.length===2);
        await submit("v24-plain-fast",10,{id:"ping",op:"comm.ping"});
        await until(()=>posts.some(p=>p.text.includes("v24-plain-fast")));
        assert.equal(releases.length,2);
        releases[0]!();
        await until(()=>releases.length===3);
        releases[1]!(); releases[2]!();
        await until(()=>[7,8,9].every(i=>posts.some(p=>p.text.includes("v24-upload-"+i))));
        assert.equal(networkPeak,2);
        assert.equal(uploadAttempts,4);
      } finally {
        for (const release of releases) release();
        globalThis.fetch=originalFetch;
      }

    } finally {
      fs.writeFileSync(gate,"done");
      await exec.runtime.cancelAllJobs();
      await engine.drainOutbox();
      engine.stop();
      db.close();
    }
  });

  test("Slack catch-up bounds active threads and aborts immediately on HTTP 429", async () => {
    const subDir = path.join(tmpDir, "catchup-429-guard");
    fs.mkdirSync(subDir, { recursive: true });
    const cfg = makeConfig(subDir);
    const db = new StateDb(path.join(subDir, "w.db"));
    const redactor = new Redactor();
    const logger = new AuditLogger(path.join(subDir, "logs"), redactor);
    const blobs = new BlobStore({ dir: cfg.blobs.dir, maxTotalBytes: cfg.blobs.max_total_bytes, ttlDays: 7, inlineMaxChars: 2500, db, redactor, logger });
    db.upsertSlackChannel({ channel_id: "C0000000009", name: "#catchup-test", workspace: "port", updated_at: Date.now() });
    db.setMeta("slack_last_ts:C0000000009", String(Math.floor(Date.now() / 1000) - 10));
    for (let i = 0; i < 20; i++) {
      const ts = `${Math.floor(Date.now() / 1000) - 100 - i}.000100`;
      db.acceptRequest({
        request_id: `cu-req-${i}`,
        session_id: `slack:C0000000009:${ts}`,
        transport: "slack",
        channel_id: "C0000000009",
        channel_name: "#catchup-test",
        thread_ts: ts,
        issue_number: 0,
        comment_id: null,
        body_sha256: `hash-${i}`,
        side_effect_class: "readonly",
        context_markdown: "",
        payload_json: "{}",
        discovered_delay_ms: 10,
      });
    }
    assert.equal(db.listSlackTaskThreads("C0000000009", Date.now() - 24 * 3600000, 12).length, 12);
    let replyCalls = 0;
    const mockWeb = {
      conversations: {
        history: async () => ({ ok: true, messages: [], has_more: false }),
        replies: async () => {
          replyCalls++;
          throw Object.assign(new Error("An API error occurred: ratelimited"), { retryAfter: 10 });
        },
      },
    } as unknown as WebClient;
    const slack = new SlackTransport({
      config: cfg,
      db,
      blobStore: blobs,
      redactor,
      logger,
      onRequest: async () => ({ protocol: PROTOCOL_VERSION, request_id: "noop", session_id: "noop", thread_issue: 0, worker: "w", status: "succeeded", duration_ms: 0, steps: [], blobs: [] }),
      webClient: mockWeb,
    });
    try {
      await slack.catchUpMissedMessages();
      assert.equal(replyCalls, 1, "Catch-up must break immediately on first 429 without hammering remaining threads");
    } finally {
      await slack.stop();
      db.close();
    }
  });

  test("Local-approval channel.request_bind queues pending bind, validates workspace, and activates upon local approval", async () => {
    const subDir = path.join(tmpDir, "channel-bind-approval");
    fs.mkdirSync(subDir, { recursive: true });
    const cfg = makeConfig(subDir);
    const db = new StateDb(path.join(subDir, "w.db"));
    const redactor = new Redactor();
    const logger = new AuditLogger(path.join(subDir, "logs"), redactor);
    const policy = new PolicyEngine({ config: cfg, db, logger });
    const blobs = new BlobStore({ dir: cfg.blobs.dir, maxTotalBytes: cfg.blobs.max_total_bytes, ttlDays: 7, inlineMaxChars: 2500, db, redactor, logger });
    const exec = new StepExecutor({ config: cfg, db, policy, blobStore: blobs, redactor, logger });

    db.upsertWorkspace({ workspace_id: "project-1", path: subDir, mode: "readwrite", allow_exec: true, authorized_by: "config", created_at: Date.now() });

    try {
      // Unknown workspace must be rejected without queuing
      const badWs = await exec.executeStep(
        "req-cb-bad",
        { id: "c1", op: "channel.request_bind", params: { channel_id: "C0NEWCHAN01", name: "#ws-unknown", workspace: "nonexistent" } },
        new AbortController().signal,
      );
      assert.equal(badWs.status, "rejected");
      assert.equal(db.listPendingChannelBindRequests().length, 0);

      // Valid workspace queues pending approval (deduplicated if repeated)
      const q1 = await exec.executeStep(
        "req-cb-1",
        { id: "c2", op: "channel.request_bind", params: { channel_id: "C0NEWCHAN01", name: "#ws-example-5", workspace: "project-1" } },
        new AbortController().signal,
      );
      const q2 = await exec.executeStep(
        "req-cb-2",
        { id: "c3", op: "channel.request_bind", params: { channel_id: "C0NEWCHAN01", name: "#ws-example-5", workspace: "project-1" } },
        new AbortController().signal,
      );
      assert.equal(q1.status, "rejected");
      assert.ok(q1.error?.includes("queued for one-time local approval"));
      assert.equal(q2.status, "rejected");
      const pending = db.listPendingChannelBindRequests();
      assert.equal(pending.length, 1, "Duplicate channel.request_bind must deduplicate pending row");

      // Approving locally binds the channel immediately and clears pending queue
      const approved = db.resolvePendingChannelBindRequest(pending[0]!.id, "approved");
      assert.ok(approved);
      db.upsertSlackChannel({ channel_id: approved!.channel_id, name: approved!.name, workspace: approved!.workspace, updated_at: Date.now() });
      assert.equal(db.listPendingChannelBindRequests().length, 0);
      assert.equal(db.getSlackChannel("C0NEWCHAN01")?.workspace, "project-1");
    } finally {
      db.close();
    }
  });
});
