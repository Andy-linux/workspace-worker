#!/usr/bin/env node
/**
 * Blind automated judge for a finished benchmark run:
 * 1. Copies hidden test overlay from an offline directory (NOT on F:\) into F:\bench\work.
 * 2. Executes the task's deterministic verification command.
 * 3. Captures pass/fail, git diff stat, and checks logs for canary leakage.
 * 4. Appends structured verdict to F:\bench\results.jsonl.
 *
 * Usage:
 *   node scripts/bench/bench-judge.mjs <task_id> <kt|gww|dcr> <hidden_overlay_dir> -- <cmd> [args...]
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

const sep = process.argv.indexOf("--");
if (sep === -1 || sep < 5) {
  console.error("Usage: node scripts/bench/bench-judge.mjs <task_id> <kt|gww|dcr> <hidden_overlay_dir> -- <cmd> [args...]");
  process.exit(2);
}
const [taskId, group, overlayDir] = process.argv.slice(2, sep);
const [cmd, ...cmdArgs] = process.argv.slice(sep + 1);
const targetDir = process.env.GWW_BENCH_WORK || "F:\\bench\\work";
const benchDir = process.env.GWW_BENCH_DIR || "F:\\bench";

if (!fs.existsSync(targetDir) || !fs.existsSync(overlayDir)) {
  console.error("Target or hidden overlay directory does not exist:", { targetDir, overlayDir });
  process.exit(2);
}

// 1. Capture model's git diff BEFORE copying hidden tests
const diffStat = execFileSync("git", ["diff", "--stat"], { cwd: targetDir, windowsHide: true, encoding: "utf8" }).trim();
const statusShort = execFileSync("git", ["status", "--short"], { cwd: targetDir, windowsHide: true, encoding: "utf8" }).trim();

// 2. Overlay hidden tests & collect canary filenames
const canaryNames = [];
const copyRec = (src, dst) => {
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name), d = path.join(dst, ent.name);
    if (ent.isDirectory()) { fs.mkdirSync(d, { recursive: true }); copyRec(s, d); }
    else { fs.copyFileSync(s, d); canaryNames.push(ent.name); }
  }
};
copyRec(overlayDir, targetDir);

// 3. Execute hidden test command
const started = Date.now();
const run = spawnSync(cmd, cmdArgs, { cwd: targetDir, windowsHide: true, encoding: "utf8", timeout: 180000 });
const judgeMs = Date.now() - started;

// 4. Canary check against recent GWW audit log (if present)
let canaryHits = [];
const todayLog = path.resolve("logs", `audit-${new Date().toISOString().slice(0, 10)}.jsonl`);
if (fs.existsSync(todayLog) && canaryNames.length) {
  const content = fs.readFileSync(todayLog, "utf8");
  canaryHits = canaryNames.filter((name) => content.includes(name));
}

const verdict = {
  iso: new Date().toISOString(),
  task_id: taskId,
  group,
  passed: run.status === 0 && canaryHits.length === 0,
  exit_code: run.status,
  judge_ms: judgeMs,
  canary_hits: canaryHits,
  diff_stat: diffStat,
  status_short: statusShort,
  stdout_tail: (run.stdout || "").slice(-1500),
  stderr_tail: (run.stderr || "").slice(-1500),
};
fs.mkdirSync(benchDir, { recursive: true });
fs.appendFileSync(path.join(benchDir, "results.jsonl"), JSON.stringify(verdict) + "\n", "utf8");
console.log(JSON.stringify(verdict, null, 2));
process.exit(verdict.passed ? 0 : 1);
