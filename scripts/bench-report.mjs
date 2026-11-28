#!/usr/bin/env node
/**
 * Read-only benchmark & latency breakdown analyzer for GWW (`state/worker.db` + `logs/audit-*.jsonl`).
 * Usage:
 *   node scripts/bench-report.mjs [--since-iso 2026-11-28T10:37:00Z] [--channel "#测试频道"] [--prefix "bench-"]
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const args = process.argv.slice(2);
const flag = (name, def) => {
  const i = args.indexOf(name);
  return i !== -1 && args[i + 1] ? args[i + 1] : def;
};

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const dbPath = flag("--db", path.join(root, "state", "worker.db"));
const logsDir = flag("--logs", path.join(root, "logs"));
const sinceIso = flag("--since-iso", "");
const channelFilter = flag("--channel", "");
const prefixFilter = flag("--prefix", "");

const sinceMs = sinceIso ? Date.parse(sinceIso) : 0;
const pct = (arr, q) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * q))];
};
const summary = (arr) => arr.length ? {
  n: arr.length,
  min: pct(arr, 0),
  p50: pct(arr, 0.5),
  p90: pct(arr, 0.9),
  max: pct(arr, 1),
} : { n: 0 };

// 1. Load audit timing probes
const deliveryByReq = new Map();
const stepTimingsByReq = new Map();
if (fs.existsSync(logsDir)) {
  for (const f of fs.readdirSync(logsDir).filter(x => /^audit-.*\.jsonl$/.test(x)).sort()) {
    for (const line of fs.readFileSync(path.join(logsDir, f), "utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      const ev = row.event;
      const d = row.data ?? row;
      if (ev === "slack.delivery.timing" && d.request_id) {
        (deliveryByReq.get(d.request_id) ?? deliveryByReq.set(d.request_id, []).get(d.request_id)).push(d);
      } else if (ev === "slack.step.timing" && d.request_id) {
        (stepTimingsByReq.get(d.request_id) ?? stepTimingsByReq.set(d.request_id, []).get(d.request_id)).push(d);
      }
    }
  }
}

// 2. Query SQLite read-only
const db = new DatabaseSync(dbPath, { readOnly: true });
const reqs = db.prepare(`
  SELECT r.request_id, r.channel_name, r.status, r.created_at, r.started_at, r.finished_at,
         r.duration_ms, r.discovered_delay_ms, r.payload_json, r.result_json,
         o.created_at AS ob_created, o.sent_at AS ob_sent, o.revision AS ob_rev
  FROM requests r
  LEFT JOIN outbox o ON o.request_id = r.request_id AND o.action = 'slack_reply'
  WHERE r.transport = 'slack'
  ORDER BY r.created_at ASC
`).all().filter(r =>
  (!sinceMs || r.created_at >= sinceMs) &&
  (!channelFilter || r.channel_name === channelFilter) &&
  (!prefixFilter || r.request_id.startsWith(prefixFilter))
);

const metrics = {
  downlink_ms: [], queue_ms: [], exec_ms: [], outbox_total_ms: [],
  lock_wait_ms: [], upload_ms: [], pack_ms: [], pace_wait_ms: [], post_ms: [],
  outer_gap_ms: [], req_bytes: [], wire_bytes: [],
};
const opCounts = {};
let prevSentAt = 0;

for (const r of reqs) {
  if (typeof r.discovered_delay_ms === "number") metrics.downlink_ms.push(r.discovered_delay_ms);
  if (r.started_at && r.created_at) metrics.queue_ms.push(Math.max(0, r.started_at - r.created_at));
  if (typeof r.duration_ms === "number") metrics.exec_ms.push(r.duration_ms);
  if (r.ob_sent && r.ob_created) metrics.outbox_total_ms.push(Math.max(0, r.ob_sent - r.ob_created));
  if (prevSentAt && r.created_at > prevSentAt && r.created_at - prevSentAt < 300000) {
    const reqSentMs = r.created_at - (r.discovered_delay_ms ?? 0);
    metrics.outer_gap_ms.push(Math.max(0, reqSentMs - prevSentAt));
  }
  if (r.ob_sent) prevSentAt = r.ob_sent;
  metrics.req_bytes.push(Buffer.byteLength(r.payload_json ?? "", "utf8"));
  try {
    const p = JSON.parse(r.payload_json ?? "{}");
    for (const s of p.steps ?? []) opCounts[s.op] = (opCounts[s.op] ?? 0) + 1;
  } catch {}
  for (const s of stepTimingsByReq.get(r.request_id) ?? []) {
    if (typeof s.lock_wait_ms === "number") metrics.lock_wait_ms.push(s.lock_wait_ms);
  }
  for (const d of deliveryByReq.get(r.request_id) ?? []) {
    if (typeof d.upload_ms === "number") metrics.upload_ms.push(d.upload_ms);
    if (typeof d.pack_ms === "number") metrics.pack_ms.push(d.pack_ms);
    if (typeof d.pace_wait_ms === "number") metrics.pace_wait_ms.push(d.pace_wait_ms);
    if (typeof d.post_ms === "number") metrics.post_ms.push(d.post_ms);
    if (typeof d.wire_bytes === "number") metrics.wire_bytes.push(d.wire_bytes);
  }
}

db.close();
console.log(JSON.stringify({
  filter: { sinceIso: sinceIso || null, channel: channelFilter || null, prefix: prefixFilter || null },
  requests: reqs.length,
  status_counts: reqs.reduce((a, r) => ((a[r.status] = (a[r.status] ?? 0) + 1), a), {}),
  op_counts: opCounts,
  timings_ms: Object.fromEntries(Object.entries(metrics).map(([k, v]) => [k, summary(v)])),
}, null, 2));
