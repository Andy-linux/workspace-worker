#!/usr/bin/env node
/**
 * Resets F:\bench\work from an offline snapshot directory and creates a single-commit Git repository
 * (no fix history, zero leakage via git log).
 *
 * Usage:
 *   node scripts/bench/bench-reset.mjs <snapshot_dir> [--target F:\bench\work]
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);
const snapshotDir = args[0];
const tIdx = args.indexOf("--target");
const targetDir = tIdx !== -1 && args[tIdx + 1] ? args[tIdx + 1] : (process.env.GWW_BENCH_WORK || "F:\\bench\\work");

if (!snapshotDir || !fs.existsSync(snapshotDir)) {
  console.error("Usage: node scripts/bench/bench-reset.mjs <existing_snapshot_dir> [--target F:\\bench\\work]");
  process.exit(2);
}

if (fs.existsSync(targetDir)) {
  fs.rmSync(targetDir, { recursive: true, force: true });
}
fs.mkdirSync(targetDir, { recursive: true });
fs.cpSync(snapshotDir, targetDir, {
  recursive: true,
  filter: (src) => path.basename(src).toLowerCase() !== ".git",
});

const git = (...a) => execFileSync("git", a, { cwd: targetDir, windowsHide: true, stdio: "pipe" }).toString("utf8").trim();
git("init", "-q", "-b", "main");
git("-c", "core.autocrlf=false", "add", "-A");
git("-c", "user.name=bench-base", "-c", "user.email=bench@example.invalid", "commit", "-qm", "chore: initial task snapshot");
const head = git("rev-parse", "--short", "HEAD");
console.log(JSON.stringify({ ok: true, target: targetDir, snapshot: path.resolve(snapshotDir), single_commit_head: head }));
