#!/usr/bin/env node
/**
 * Read-only benchmark & latency breakdown analyzer for GWW (`state/worker.db` + `logs/audit-*.jsonl`)
 * and optional KT probe proxy logs (`F:\bench\kt-calls.jsonl`).
 * Clock-skew immune: computes Slack server-side roundtrip (`out_ts - in_ts`) and outer gap (`next_in_ts - prev_out_ts`).
 *
 * Usage:
 *   node scripts/bench-report.mjs [--since-iso 2026-11-28T15:47:00Z] [--until-iso ...] [--channel "#测试频道"] [--prefix "bench-"] [--kt-log F:\bench\kt-calls.jsonl]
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
const untilIso = flag("--until-iso", "");
const channelFilter = flag("--channel", "");
const prefixFilter = flag("--prefix", "");
const ktLogPath = flag("--kt-log", "");

const sinceMs = sinceIso ? Date.parse(sinceIso) : 0;
const untilMs = untilIso ? Date.parse(untilIso) : 0;
const pct = (arr, q) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor(s.length * q))]);
};
const summary = (arr) => arr.length ? { n: arr.length, min: pct(arr, 0), p50: pct(arr, 0.5), p90: pct(arr, 0.9), max: pct(arr, 1) } : { n: 0 };

// 1. Load audit timing probes
const deliveryByReq = new Map();
const stepTimingsByReq = new Map();
const reqStartMsgTs = new Map();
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
      } else if (ev === "slack.request.start" && d.request_id && d.message_ts) {
        reqStartMsgTs.set(d.request_id, Number(d.message_ts) * 1000);
      }
    }
  }
}

// 2. Query SQLite read-only
const db = new DatabaseSync(dbPath, { readOnly: true });
const reqs = db.prepare(`
  SELECT r.request_id, r.channel_name, r.status, r.created_at, r.started_at, r.finished_at,
         r.duration_ms, r.discovered_delay_ms, r.payload_json, r.result_json,
         o.created_at AS ob_created, o.sent_at AS ob_sent, o.revision AS ob_rev,
         o.github_id AS out_ts, o.payload_json AS ob_payload
  FROM requests r
  LEFT JOIN outbox o ON o.request_id = r.request_id AND o.action = 'slack_reply'
  WHERE r.transport = 'slack'
  ORDER BY r.created_at ASC
`).all().filter(r =>
  (!sinceMs || r.created_at >= sinceMs) &&
  (!untilMs || r.created_at <= untilMs) &&
  (!channelFilter || r.channel_name === channelFilter) &&
  (!prefixFilter || r.request_id.startsWith(prefixFilter))
);

const metrics = {
  slack_server_e2e_ms: [],
  slack_outer_gap_ms: [],
  est_downlink_ms: [],
  clock_skew_ms: [],
  queue_ms: [],
  exec_ms: [],
  outbox_total_ms: [],
  lock_wait_ms: [],
  upload_ms: [],
  pack_ms: [],
  pace_wait_ms: [],
  post_ms: [],
  req_bytes: [],
  wire_bytes: [],
};
const opCounts = {};
let totalLocalSteps = 0;
let prevOutTsMs = 0;

for (const r of reqs) {
  let msgTsMs = reqStartMsgTs.get(r.request_id) ?? 0;
  if (!msgTsMs && r.ob_payload) {
    try {
      const op = JSON.parse(r.ob_payload);
      if (op.message_ts) msgTsMs = Number(op.message_ts) * 1000;
    } catch {}
  }
  const outTsMs = r.out_ts ? Number(r.out_ts) * 1000 : 0;

  if (msgTsMs && outTsMs && outTsMs >= msgTsMs) {
    metrics.slack_server_e2e_ms.push(outTsMs - msgTsMs);
  }
  if (prevOutTsMs && msgTsMs && msgTsMs >= prevOutTsMs && msgTsMs - prevOutTsMs < 300000) {
    metrics.slack_outer_gap_ms.push(msgTsMs - prevOutTsMs);
  }
  if (outTsMs) prevOutTsMs = outTsMs;
  if (r.ob_sent && outTsMs) {
    const skew = r.ob_sent - outTsMs;
    metrics.clock_skew_ms.push(skew);
    if (msgTsMs) {
      const estDown = (r.created_at - msgTsMs) - skew;
      if (estDown >= -500 && estDown < 60000) metrics.est_downlink_ms.push(Math.max(0, estDown));
    }
  }
  if (r.started_at && r.created_at) metrics.queue_ms.push(Math.max(0, r.started_at - r.created_at));
  if (typeof r.duration_ms === "number") metrics.exec_ms.push(r.duration_ms);
  if (r.ob_sent && r.ob_created) metrics.outbox_total_ms.push(Math.max(0, r.ob_sent - r.ob_created));
  metrics.req_bytes.push(Buffer.byteLength(r.payload_json ?? "", "utf8"));
  try {
    const p = JSON.parse(r.payload_json ?? "{}");
    const steps = p.steps ?? [];
    totalLocalSteps += steps.length;
    for (const s of steps) opCounts[s.op] = (opCounts[s.op] ?? 0) + 1;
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

// 3. Optional KT probe proxy log summary
let ktSummary = null;
if (ktLogPath && fs.existsSync(ktLogPath)) {
  const ktDur = [], ktTtfb = [], ktGap = [], ktReqB = [], ktResB = [];
  const ktTools = {};
  let ktCalls = 0, ktErrors = 0, prevDone = 0;
  for (const line of fs.readFileSync(ktLogPath, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (sinceMs && e.started_at < sinceMs) continue;
    if (untilMs && e.started_at > untilMs) continue;
    ktCalls++;
    if (e.is_error) ktErrors++;
    if (e.tool) ktTools[e.tool] = (ktTools[e.tool] ?? 0) + 1;
    if (typeof e.duration_ms === "number") ktDur.push(e.duration_ms);
    if (typeof e.ttfb_ms === "number") ktTtfb.push(e.ttfb_ms);
    if (typeof e.req_bytes === "number") ktReqB.push(e.req_bytes);
    if (typeof e.res_bytes === "number") ktResB.push(e.res_bytes);
    if (prevDone && e.started_at >= prevDone && e.started_at - prevDone < 300000) ktGap.push(e.started_at - prevDone);
    if (e.finished_at) prevDone = e.finished_at;
  }
  ktSummary = {
    calls: ktCalls,
    errors: ktErrors,
    tool_counts: ktTools,
    timings_ms: {
      duration_ms: summary(ktDur),
      ttfb_ms: summary(ktTtfb),
      outer_gap_ms: summary(ktGap),
      req_bytes: summary(ktReqB),
      res_bytes: summary(ktResB),
    },
  };
}

console.log(JSON.stringify({
  filter: { sinceIso: sinceIso || null, untilIso: untilIso || null, channel: channelFilter || null, prefix: prefixFilter || null },
  gww: {
    host_requests: reqs.length,
    local_steps: totalLocalSteps,
    avg_steps_per_req: reqs.length ? Number((totalLocalSteps / reqs.length).toFixed(2)) : 0,
    status_counts: reqs.reduce((a, r) => ((a[r.status] = (a[r.status] ?? 0) + 1), a), {}),
    op_counts: opCounts,
    timings_ms: Object.fromEntries(Object.entries(metrics).map(([k, v]) => [k, summary(v)])),
  },
  ...(ktSummary ? { kt: ktSummary } : {}),
}, null, 2));
