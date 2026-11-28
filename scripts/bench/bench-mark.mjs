#!/usr/bin/env node
/**
 * Records start/end session markers for A/B benchmark runs (`kt` vs `gww`) without injecting IDs into AI prompts.
 * Usage:
 *   node scripts/bench/bench-mark.mjs start R01 gww [note...]
 *   node scripts/bench/bench-mark.mjs end   R01 gww [note...]
 */
import fs from "node:fs";
import path from "node:path";

const [action, taskId, group, ...rest] = process.argv.slice(2);
if (!["start", "end"].includes(action) || !taskId || !["kt", "gww", "dcr"].includes(group)) {
  console.error("Usage: node scripts/bench/bench-mark.mjs <start|end> <task_id> <kt|gww|dcr> [note]");
  process.exit(2);
}

const benchDir = process.env.GWW_BENCH_DIR || "F:\\bench";
fs.mkdirSync(benchDir, { recursive: true });
const outFile = path.join(benchDir, "runs.jsonl");
const record = {
  ts: Date.now(),
  iso: new Date().toISOString(),
  action,
  task_id: taskId,
  group,
  note: rest.join(" ").trim() || undefined,
};
fs.appendFileSync(outFile, JSON.stringify(record) + "\n", "utf8");
console.log(`Marked ${action.toUpperCase()} task=${taskId} group=${group} at ${record.iso} -> ${outFile}`);
