#!/usr/bin/env node
/**
 * Read-only benchmark & latency breakdown analyzer for GWW (`state/worker.db` + `logs/audit-*.jsonl`),
 * KT probe proxy logs (`F:\bench\kt-calls.jsonl`), and session markers/verdicts (`runs.jsonl` + `results.jsonl`).
 *
 * Usage:
 *   node scripts/bench-report.mjs [--since-iso ...] [--until-iso ...] [--channel ...] [--prefix ...]
 *                                 [--kt-log F:\bench\kt-calls.jsonl]
 *                                 [--runs F:\bench\runs.jsonl] [--results F:\bench\results.jsonl]
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const args = process.argv.slice(2);
const flag = (name, def) => { const i = args.indexOf(name); return i !== -1 && args[i + 1] ? args[i + 1] : def; };

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const dbPath = flag("--db", path.join(root, "state", "worker.db"));
const logsDir = flag("--logs", path.join(root, "logs"));
const sinceIso = flag("--since-iso", "");
const untilIso = flag("--until-iso", "");
const channelFilter = flag("--channel", "");
const prefixFilter = flag("--prefix", "");
const ktLogPath = flag("--kt-log", "");
const runsPath = flag("--runs", "");
const resultsPath = flag("--results", "");

const sinceMs = sinceIso ? Date.parse(sinceIso) : 0;
const untilMs = untilIso ? Date.parse(untilIso) : 0;
const pct = (arr, q) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor(s.length * q))]);
};
const summary = (arr) => arr.length ? { n: arr.length, min: pct(arr, 0), p50: pct(arr, 0.5), p90: pct(arr, 0.9), max: pct(arr, 1) } : { n: 0 };
const readJsonl = (p) => (p && fs.existsSync(p)) ? fs.readFileSync(p, "utf8").split(/\r?\n/).filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : [];

// 1. Load audit probes
const deliveryByReq = new Map(), stepTimingsByReq = new Map(), reqStartMsgTs = new Map();
if (fs.existsSync(logsDir)) {
  for (const f of fs.readdirSync(logsDir).filter(x => /^audit-.*\.jsonl$/.test(x)).sort()) {
    for (const row of readJsonl(path.join(logsDir, f))) {
      const ev = row.event, d = row.data ?? row;
      if (ev === "slack.delivery.timing" && d.request_id) (deliveryByReq.get(d.request_id) ?? deliveryByReq.set(d.request_id, []).get(d.request_id)).push(d);
      else if (ev === "slack.step.timing" && d.request_id) (stepTimingsByReq.get(d.request_id) ?? stepTimingsByReq.set(d.request_id, []).get(d.request_id)).push(d);
      else if (ev === "slack.request.start" && d.request_id && d.message_ts) reqStartMsgTs.set(d.request_id, Number(d.message_ts) * 1000);
    }
  }
}

// 2. Load SQLite rows (deduplicated 1:1 with latest outbox row per request_id)
const db = new DatabaseSync(dbPath, { readOnly: true });
const allReqs = db.prepare(`
  SELECT r.request_id, r.channel_name, r.status, r.created_at, r.started_at, r.finished_at,
         r.duration_ms, r.payload_json,
         o.created_at AS ob_created, o.sent_at AS ob_sent, o.revision AS ob_rev,
         o.github_id AS out_ts, o.payload_json AS ob_payload
  FROM requests r
  LEFT JOIN outbox o ON o.id = (
    SELECT MAX(id) FROM outbox WHERE request_id = r.request_id AND action = 'slack_reply'
  )
  WHERE r.transport = 'slack'
  ORDER BY r.created_at ASC
`).all();
db.close();

const allKtCalls = readJsonl(ktLogPath).filter(e => e.rpc_method === "tools/call");

function summarizeGww(reqs) {
  const m = {
    slack_server_e2e_ms: [], slack_outer_gap_ms: [], est_downlink_ms: [], clock_skew_ms: [],
    queue_ms: [], req_duration_ms: [], outbox_total_ms: [], lock_wait_ms: [],
    upload_ms: [], pack_ms: [], pace_wait_ms: [], post_ms: [], req_bytes: [], wire_bytes: [],
  };
  const opCounts = {};
  let localSteps = 0, prevOutTsMs = 0;
  for (const r of reqs) {
    let msgTsMs = reqStartMsgTs.get(r.request_id) ?? 0;
    if (!msgTsMs && r.ob_payload) { try { const op = JSON.parse(r.ob_payload); if (op.message_ts) msgTsMs = Number(op.message_ts) * 1000; } catch {} }
    const outTsMs = r.out_ts ? Number(r.out_ts) * 1000 : 0;
    if (msgTsMs && outTsMs && outTsMs >= msgTsMs) m.slack_server_e2e_ms.push(outTsMs - msgTsMs);
    if (prevOutTsMs && msgTsMs && msgTsMs >= prevOutTsMs && msgTsMs - prevOutTsMs < 300000) m.slack_outer_gap_ms.push(msgTsMs - prevOutTsMs);
    if (outTsMs) prevOutTsMs = outTsMs;
    if (r.ob_sent && outTsMs) {
      const skew = r.ob_sent - outTsMs;
      m.clock_skew_ms.push(skew);
      if (msgTsMs) { const est = (r.created_at - msgTsMs) - skew; if (est >= -500 && est < 60000) m.est_downlink_ms.push(Math.max(0, est)); }
    }
    if (r.started_at && r.created_at) m.queue_ms.push(Math.max(0, r.started_at - r.created_at));
    if (typeof r.duration_ms === "number") m.req_duration_ms.push(r.duration_ms);
    if (r.ob_sent && r.ob_created) m.outbox_total_ms.push(Math.max(0, r.ob_sent - r.ob_created));
    m.req_bytes.push(Buffer.byteLength(r.payload_json ?? "", "utf8"));
    try { const p = JSON.parse(r.payload_json ?? "{}"); const steps = p.steps ?? []; localSteps += steps.length; for (const s of steps) opCounts[s.op] = (opCounts[s.op] ?? 0) + 1; } catch {}
    for (const s of stepTimingsByReq.get(r.request_id) ?? []) if (typeof s.lock_wait_ms === "number") m.lock_wait_ms.push(s.lock_wait_ms);
    for (const d of deliveryByReq.get(r.request_id) ?? []) {
      for (const k of ["upload_ms", "pack_ms", "pace_wait_ms", "post_ms", "wire_bytes"]) if (typeof d[k] === "number") m[k].push(d[k]);
    }
  }
  return {
    gww_requests: reqs.length,
    local_steps: localSteps,
    avg_steps_per_req: reqs.length ? Number((localSteps / reqs.length).toFixed(2)) : 0,
    status_counts: reqs.reduce((a, r) => ((a[r.status] = (a[r.status] ?? 0) + 1), a), {}),
    op_counts: opCounts,
    timings_ms: Object.fromEntries(Object.entries(m).map(([k, v]) => [k, summary(v)])),
  };
}

function summarizeKt(calls) {
  const dur = [], ttfb = [], gap = [], reqB = [], resB = [];
  const tools = {};
  let errors = 0, prevDone = 0;
  for (const e of calls) {
    if (e.is_error) errors++;
    if (e.tool) tools[e.tool] = (tools[e.tool] ?? 0) + 1;
    if (typeof e.duration_ms === "number") dur.push(e.duration_ms);
    if (typeof e.ttfb_ms === "number") ttfb.push(e.ttfb_ms);
    if (typeof e.req_bytes === "number") reqB.push(e.req_bytes);
    if (typeof e.res_bytes === "number") resB.push(e.res_bytes);
    if (prevDone && e.started_at >= prevDone && e.started_at - prevDone < 300000) gap.push(e.started_at - prevDone);
    if (e.finished_at) prevDone = e.finished_at;
  }
  return {
    kt_tool_calls: calls.length,
    errors,
    tool_counts: tools,
    timings_ms: { duration_ms: summary(dur), ttfb_ms: summary(ttfb), outer_gap_ms: summary(gap), req_bytes: summary(reqB), res_bytes: summary(resB) },
  };
}

// 3. Session-paired mode when --runs is supplied
if (runsPath && fs.existsSync(runsPath)) {
  const marks = readJsonl(runsPath);
  const results = readJsonl(resultsPath);
  const sessions = [];
  const open = new Map();
  for (const mk of marks) {
    const k = mk.run_id ? `run:${mk.run_id}` : `${mk.task_id}:${mk.group}`;
    if (mk.action === "start") open.set(k, mk);
    else if (mk.action === "end" && open.has(k)) {
      const s = open.get(k); open.delete(k);
      const runId = mk.run_id ?? s.run_id ?? null;
      const verdict = runId
        ? ([...results].reverse().find(r => r.run_id === runId) ?? null)
        : ([...results].reverse().find(r => !r.run_id && r.task_id === mk.task_id && r.group === mk.group) ?? null);
      const gwwSlice = mk.group === "gww" ? allReqs.filter(r => r.created_at >= s.ts && r.created_at <= mk.ts) : [];
      const ktSlice = mk.group === "kt" ? allKtCalls.filter(c => c.started_at >= s.ts && c.started_at <= mk.ts) : [];
      sessions.push({
        ...(runId ? { run_id: runId } : {}),
        task_id: mk.task_id, group: mk.group, wall_ms: mk.ts - s.ts,
        start_iso: s.iso, end_iso: mk.iso,
        passed: verdict ? verdict.passed : null, status: verdict ? (verdict.status ?? null) : null, canary_hits: verdict ? verdict.canary_hits : null,
        ...(mk.group === "gww" ? { gww: summarizeGww(gwwSlice) } : { kt: summarizeKt(ktSlice) }),
      });
    }
  }
  console.log(JSON.stringify({ mode: "paired_sessions", sessions }, null, 2));
  process.exit(0);
}

// 4. Flat window mode
const filteredReqs = allReqs.filter(r => (!sinceMs || r.created_at >= sinceMs) && (!untilMs || r.created_at <= untilMs) && (!channelFilter || r.channel_name === channelFilter) && (!prefixFilter || r.request_id.startsWith(prefixFilter)));
const filteredKt = allKtCalls.filter(e => (!sinceMs || e.started_at >= sinceMs) && (!untilMs || e.started_at <= untilMs));
console.log(JSON.stringify({
  mode: "window",
  filter: { sinceIso: sinceIso || null, untilIso: untilIso || null, channel: channelFilter || null, prefix: prefixFilter || null },
  gww: summarizeGww(filteredReqs),
  ...(ktLogPath ? { kt: summarizeKt(filteredKt) } : {}),
}, null, 2));
