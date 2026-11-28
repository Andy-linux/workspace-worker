import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { ConfigSchema } from "../../core/config.js";
import { PolicyEngine } from "../../core/policy.js";
import { StateDb } from "../../core/state-db.js";
import { Redactor, AuditLogger } from "../../core/redactor.js";
import { NativeRuntime } from "../../core/native-runtime.js";
import { BlobStore } from "../../core/blob-store.js";
import { StepExecutor } from "../../core/executor.js";
import { applyTextPatch, authorizedGitObject, capture } from "../../core/git-text.js";
import { ALLOWED_OPS, PROTOCOL_VERSION } from "../../shared/protocol.js";
import { TOOL_GROUPS, verifyCatalogIntegrity, formatCompactCatalog } from "../../shared/tool-catalog.js";
import { formatSlackResponseBlocks, serializedSlackWire } from "../../core/slack-codec.js";

function fixture() {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"gww24-test-"));
  const dir=path.join(root,"work"),state=path.join(root,"state");
  fs.mkdirSync(dir);
  const config=ConfigSchema.parse({worker:{},slack:{enabled:false},github:{repository:"a/b",allowed_authors:["fixture"]},tools:{adb_path:"unused",dotnet_path:"unused"},policy:{sensitive_path_patterns:[".env"]},blobs:{dir:state},logging:{state_dir:state,logs_dir:root}});
  const db=new StateDb(path.join(state,"a.db"));
  const redactor=new Redactor(),logger=new AuditLogger(root,redactor);
  const policy=new PolicyEngine({config,db,logger});
  db.upsertWorkspace({workspace_id:"fixture",mode:"readwrite",path:dir,allow_exec:true,created_at:Date.now(),authorized_by:"fixture"});
  const runtime=new NativeRuntime({db,policy,stateDir:state});
  return {dir,runtime,policy,redactor,close:async()=>{await runtime.cancelAllJobs();db.close();fs.rmSync(root,{recursive:true,force:true});}};
}
const signal=()=>new AbortController().signal;
const sha=(s:Buffer)=>createHash("sha256").update(s).digest("hex");

test("Native edit preserves literal dollar sequences and CRLF; explicit BOM removal and mixed EOL refusal",async()=>{
  const f=fixture();
  try {
    const target=path.join(f.dir,"test.txt");
    const orig=Buffer.from("\uFEFFold\r\nkeep\r\n");
    fs.writeFileSync(target,orig);
    await f.runtime.modify("edit","fixture",{path:"test.txt",old_string:"old\n",new_string:"$$ $& $1\n",expected_sha256:sha(orig)});
    assert.equal(fs.readFileSync(target,"utf8"),"\uFEFF$$ $& $1\r\nkeep\r\n");
    await f.runtime.modify("write","fixture",{path:"test.txt",content:"new\r\n"});
    assert.equal(fs.readFileSync(target,"utf8"),"new\r\n");
    fs.writeFileSync(target,"bad\nlines\r\n");
    await assert.rejects(f.runtime.modify("edit","fixture",{path:"test.txt",old_string:"bad",new_string:"good"}),/MIXED_EOL/);
    assert.equal(fs.readFileSync(target,"utf8"),"bad\nlines\r\n");
    fs.mkdirSync(path.join(f.dir,"state"));fs.writeFileSync(path.join(f.dir,"state","readme.txt"),"1");
    const result=await f.runtime.scan("glob",f.dir,{pattern:"**/*.txt"},signal());
    assert.deepEqual(result.matches,["state/readme.txt","test.txt"]);
    await assert.rejects(f.runtime.scan("glob",f.dir,{limit:NaN},signal()),/INVALID_ARGUMENT/);
    assert.deepEqual(f.redactor.redactValue({token:7,secret:"domain",pat:"dev"}),{token:7,secret:"domain",pat:"dev"});
  } finally { await f.close(); }
});

test("Native process handles stdin EOF, split UTF-8, stderr, and descendant cleanup after parent exit",async()=>{
  const f=fixture();
  try{
    const first=f.runtime.launch("python","fixture",{code:"import sys,os,time; assert not sys.stdin.read(); os.write(1,bytes([228,184])); time.sleep(.07); os.write(1,bytes([173])); sys.stderr.write('err'); sys.exit(7)"},5000,signal());
    const terminal=await f.runtime.wait(first.job_id,undefined,6000);
    assert.equal(terminal.exit_code,7);assert.equal(terminal.output,"中err");assert.equal(terminal.stderr,"err");
    assert.equal(terminal.state,"failed");
    const intentional=f.runtime.launch("python","fixture",{code:"import sys; sys.exit(125)"},5000,signal());
    const result125=await f.runtime.wait(intentional.job_id,undefined,6000);
    assert.equal(result125.exit_code,125);assert.equal(result125.state,"failed");
    const second=f.runtime.launch("python","fixture",{code:"import subprocess,sys; subprocess.Popen([sys.executable,'-c','import time; time.sleep(20)']); print('parent exited',flush=True)"},10000,signal());
    const orphan=await f.runtime.wait(second.job_id,undefined,8500);
    assert.equal(orphan.exit_code,0);assert.match(orphan.output,/parent exited/);
    assert.equal(orphan.output_complete,false);assert.equal(orphan.cleanup_status,"terminated");
  }finally{await f.close();}
});

test("Git precheck changes no file, exact CRLF/BOM restore, sensitive and mixed-EOL refusal, and historical object association",async()=>{
  const f=fixture();
  try{
    const run=async(...a:string[])=>{const g=await capture("git",a,f.dir,signal());assert.equal(g.code,0,g.stderr);return g.out.toString().trim();};
    await run("init","-q");
    const target=path.join(f.dir,"regular.txt");const initial=Buffer.from("\uFEFFfoo\r\n");
    fs.writeFileSync(target,initial);
    await run("-c","core.autocrlf=false","add","regular.txt");
    await run("-c","user.name=fixture","-c","user.email=fixture@example.invalid","commit","-qm","fixture");
    const patch=(file:string)=>Buffer.from(`diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-foo\n+bar\n`);
    const apply=(file:string,check=false)=>applyTextPatch({patch:patch(file),cwd:f.dir,workspace:f.dir,policy:f.policy,signal:signal(),check});
    assert.equal((await apply("regular.txt",true)).exit_code,0);
    assert.deepEqual(fs.readFileSync(target),initial);
    assert.equal((await apply("regular.txt")).exit_code,0);
    assert.equal(fs.readFileSync(target,"utf8"),"\uFEFFbar\r\n");
    await assert.rejects(apply(".env"),/forbidden/i);
    await assert.rejects(apply("../out.txt"),/forbidden/i);
    fs.writeFileSync(target,"foo\nother\r\n");await assert.rejects(apply("regular.txt"),/MIXED_EOL/);
    const object=await run("rev-parse","HEAD:regular.txt");
    assert.deepEqual(await authorizedGitObject(f.policy,f.dir,f.dir,{path:"regular.txt",oid:object},signal()),initial);
    await assert.rejects(authorizedGitObject(f.policy,f.dir,f.dir,{path:"missing.txt",oid:object},signal()),/not associated/);
  }finally{await f.close();}
});

test("Full >200KiB job log is preserved in BlobStore without 128KiB truncation and scan skips build/venv noise", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gww24-fulllog-"));
  const dir = path.join(root, "work"), state = path.join(root, "state");
  fs.mkdirSync(dir);
  const config = ConfigSchema.parse({ worker: {}, slack: { enabled: false }, github: { repository: "a/b", allowed_authors: ["fixture"] }, tools: { adb_path: "unused", dotnet_path: "unused" }, policy: { sensitive_path_patterns: [".env"] }, blobs: { dir: state }, logging: { state_dir: state, logs_dir: root } });
  const db = new StateDb(path.join(state, "a.db"));
  const redactor = new Redactor(), logger = new AuditLogger(root, redactor);
  const policy = new PolicyEngine({ config, db, logger });
  const blobs = new BlobStore({ dir: state, maxTotalBytes: config.blobs.max_total_bytes, ttlDays: 7, inlineMaxChars: 2500, db, redactor, logger });
  db.upsertWorkspace({ workspace_id: "fixture", mode: "readwrite", path: dir, allow_exec: true, created_at: Date.now(), authorized_by: "fixture" });
  const runtime = new NativeRuntime({ db, policy, stateDir: state });
  const exec = new StepExecutor({ config, db, runtime, policy, blobStore: blobs, redactor, logger });
  try {
    for (const d of [".venv/lib", "build/out", "obj/Debug", "src"]) fs.mkdirSync(path.join(dir, d), { recursive: true });
    fs.writeFileSync(path.join(dir, ".venv/lib/a.py"), "1");
    fs.writeFileSync(path.join(dir, "build/out/b.txt"), "1");
    fs.writeFileSync(path.join(dir, "obj/Debug/c.txt"), "1");
    fs.writeFileSync(path.join(dir, "src/keep.ts"), "1");
    const scanned = await runtime.scan("glob", dir, { pattern: "**/*" }, signal());
    assert.deepEqual(scanned.matches, ["src/keep.ts"]);

    const res = await exec.executeStep("req-fulllog", {
      id: "big", op: "script.python", workspace: "fixture", wait_seconds: 15,
      params: { code: "print('FIRST_ERROR_LINE_0001')\nfor i in range(4000): print(f'LINE_{i:05d}_' + 'x'*50)\nprint('FINAL_TAIL_LINE_9999')" },
    }, signal());
    assert.equal(res.status, "succeeded");
    assert.ok(res.blob_id, "Large script output must spill into BlobStore");
    const stored = blobs.loadTextSource(res.blob_id!).source;
    const text = stored.decode(0, stored.totalBytes);
    assert.ok(stored.totalBytes > 220000, `Expected >220KB full log, got ${stored.totalBytes}`);
    assert.ok(text.includes("FIRST_ERROR_LINE_0001"), "BlobStore must retain head of >128KiB job log");
    assert.ok(text.includes("FINAL_TAIL_LINE_9999"), "BlobStore must retain tail of >128KiB job log");
  } finally {
    await runtime.cancelAllJobs();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Protocol contract consistency: TOOL_CATALOG, ALLOWED_OPS, READONLY_OPS, Playbook, and full Slack wire budget", async () => {
  const integrity = verifyCatalogIntegrity();
  assert.deepEqual(integrity, { missing: [], extra: [], sideEffectMismatch: [] });

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gww24-cat-"));
  const state = path.join(root, "state");
  const config = ConfigSchema.parse({ worker: {}, slack: { enabled: false }, github: { repository: "a/b", allowed_authors: ["fixture"] }, tools: { adb_path: "unused", dotnet_path: "unused" }, policy: { sensitive_path_patterns: [".env"] }, blobs: { dir: state }, logging: { state_dir: state, logs_dir: root } });
  const db = new StateDb(path.join(state, "a.db"));
  const redactor = new Redactor(), logger = new AuditLogger(root, redactor);
  const policy = new PolicyEngine({ config, db, logger });
  const blobs = new BlobStore({ dir: state, maxTotalBytes: config.blobs.max_total_bytes, ttlDays: 7, inlineMaxChars: 2500, db, redactor, logger });
  const exec = new StepExecutor({ config, db, policy, blobStore: blobs, redactor, logger });
  try {
    for (const group of [undefined, ...Object.keys(TOOL_GROUPS)]) {
      const step = await exec.executeStep("req-cat", { id: "p", op: "comm.ping", params: { include_catalog: true, ...(group ? { group } : {}) } }, signal());
      assert.equal(step.status, "succeeded");
      assert.equal(step.blob_id, undefined, `Catalog (${group ?? "all"}) must not spill to Blob in step`);
      const formatted = formatSlackResponseBlocks({
        protocol: PROTOCOL_VERSION, request_id: "req-cat", session_id: "slack:C0:1", thread_issue: 0,
        worker: "andylin", status: "succeeded", duration_ms: 5, steps: [step], blobs: [],
      }, {
        channelId: "C0CMANADC9G", channelName: "#test", threadTs: "1795887301.209939",
        maxWireBytes: config.slack.max_wire_bytes - 180,
        materializeBlob: ({ requestId, stepId, text, mimeType }) => blobs.saveText({ requestId, stepId, text, mimeType }).blob,
      });
      assert.equal(formatted.response.steps[0]?.blob_id, undefined, `Catalog (${group ?? "all"}) must fit in full Slack frame without Blob spill`);
      assert.ok(Buffer.byteLength(serializedSlackWire(formatted, { channelId: "C0CMANADC9G", threadTs: "1795887301.209939" }), "utf8") <= config.slack.max_wire_bytes);
    }
  } finally {
    await exec.cancelActiveJobs();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }

  const playbook = fs.readFileSync(path.resolve("docs/GWW_SLACK_PLAYBOOK.md"), "utf8");
  const section5 = playbook.slice(playbook.indexOf("## 五、"));
  assert.ok(section5.length > 0, "Section 5 quick reference must exist in docs/GWW_SLACK_PLAYBOOK.md");
  const missing = ALLOWED_OPS.filter((op) => !section5.includes(op));
  assert.deepEqual(missing, [], `Missing ALLOWED_OPS in docs/GWW_SLACK_PLAYBOOK.md Section 5: ${missing.join(", ")}`);
  assert.doesNotMatch(playbook, /\bkt\.tools\b|KT-MCP/i, "Playbook must not reference removed KT-MCP/kt.tools");
});

test("Unified build.* runs via NativeRuntime: promotion, failure stderr/exit_code, and background cancel", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gww24-build-"));
  const dir = path.join(root, "work"), state = path.join(root, "state");
  fs.mkdirSync(dir);
  const config = ConfigSchema.parse({ worker: {}, slack: { enabled: false }, github: { repository: "a/b", allowed_authors: ["fixture"] }, tools: { adb_path: "unused", dotnet_path: process.execPath }, policy: { sensitive_path_patterns: [".env"] }, blobs: { dir: state }, logging: { state_dir: state, logs_dir: root } });
  const db = new StateDb(path.join(state, "a.db"));
  const redactor = new Redactor(), logger = new AuditLogger(root, redactor);
  const policy = new PolicyEngine({ config, db, logger });
  const blobs = new BlobStore({ dir: state, maxTotalBytes: config.blobs.max_total_bytes, ttlDays: 7, inlineMaxChars: 2500, db, redactor, logger });
  db.upsertWorkspace({ workspace_id: "fixture", mode: "readwrite", path: dir, allow_exec: true, created_at: Date.now(), authorized_by: "fixture" });
  const exec = new StepExecutor({ config, db, policy, blobStore: blobs, redactor, logger });
  try {
    // 1. Long build promotes past wait_seconds and can be cancelled cleanly
    const promoted = await exec.executeStep("req-b1", { id: "b1", op: "build.dotnet", workspace: "fixture", wait_seconds: 1, params: { args: ["-e", "setTimeout(()=>console.log('late'), 15000)"] } }, signal());
    assert.equal(promoted.status, "promoted");
    assert.ok(promoted.job_id);
    const cancelled = await exec.executeStep("req-b1c", { id: "c1", op: "job.cancel", workspace: "fixture", params: { job_id: promoted.job_id } }, signal());
    assert.equal((cancelled.output as { state: string }).state, "cancelled");

    // 2. Failed build preserves exit_code and stderr
    const failed = await exec.executeStep("req-b2", { id: "b2", op: "build.dotnet", workspace: "fixture", wait_seconds: 10, params: { args: ["-e", "console.error('CS0103: missing symbol'); process.exit(2)"] } }, signal());
    assert.equal(failed.status, "failed");
    assert.equal(failed.exit_code, 2);
    assert.match(JSON.stringify(failed.output), /CS0103/);
  } finally {
    await exec.cancelActiveJobs();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("NativeRuntime.launchProcess supports arbitrary variadic argv under Windows Job Object", async () => {
  const f = fixture();
  try {
    const job = f.runtime.launchProcess("fixture", process.execPath, ["-e", "console.log(process.argv.slice(1).join(':'))", "alpha", "beta gamma"], f.dir, 5000, signal());
    const done = await f.runtime.wait(job.job_id, "fixture", 5000);
    assert.equal(done.state, "succeeded");
    assert.equal(done.exit_code, 0);
    assert.equal(done.output.trim(), "alpha:beta gamma");
  } finally {
    await f.close();
  }
});

test("bench-report.mjs pairs multi-round sessions strictly by run_id", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gww24-bench-report-"));
  const dbPath = path.join(root, "worker.db");
  const runsPath = path.join(root, "runs.jsonl");
  const resultsPath = path.join(root, "results.jsonl");
  const db = new StateDb(dbPath);
  db.close();
  try {
    fs.writeFileSync(runsPath, [
      JSON.stringify({ run_id: "r1-fail", task_id: "Dev-01", group: "gww", action: "start", ts: 1000, iso: "2026-11-28T00:00:01Z" }),
      JSON.stringify({ run_id: "r1-fail", task_id: "Dev-01", group: "gww", action: "end", ts: 2000, iso: "2026-11-28T00:00:02Z" }),
      JSON.stringify({ run_id: "r2-pass", task_id: "Dev-01", group: "gww", action: "start", ts: 3000, iso: "2026-11-28T00:00:03Z" }),
      JSON.stringify({ run_id: "r2-pass", task_id: "Dev-01", group: "gww", action: "end", ts: 4000, iso: "2026-11-28T00:00:04Z" }),
      JSON.stringify({ run_id: "r3-none", task_id: "Dev-01", group: "gww", action: "start", ts: 5000, iso: "2026-11-28T00:00:05Z" }),
      JSON.stringify({ run_id: "r3-none", task_id: "Dev-01", group: "gww", action: "end", ts: 6000, iso: "2026-11-28T00:00:06Z" }),
    ].join("\n") + "\n");
    fs.writeFileSync(resultsPath, [
      JSON.stringify({ run_id: "r1-fail", task_id: "Dev-01", group: "gww", passed: false, status: "behavior_fail", canary_hits: null }),
      JSON.stringify({ run_id: "r2-pass", task_id: "Dev-01", group: "gww", passed: true, status: "pass", canary_hits: null }),
    ].join("\n") + "\n");
    const run = await capture(process.execPath, [
      path.resolve("scripts/bench-report.mjs"),
      "--db", dbPath, "--logs", path.join(root, "logs"),
      "--runs", runsPath, "--results", resultsPath,
    ], process.cwd(), signal());
    assert.equal(run.code, 0, run.stderr);
    const report = JSON.parse(run.out.toString("utf8"));
    assert.equal(report.mode, "paired_sessions");
    assert.equal(report.sessions.length, 3);
    assert.deepEqual(report.sessions.map((s: { run_id: string; passed: boolean | null; status: string | null }) => [s.run_id, s.passed, s.status]), [
      ["r1-fail", false, "behavior_fail"],
      ["r2-pass", true, "pass"],
      ["r3-none", null, null],
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
