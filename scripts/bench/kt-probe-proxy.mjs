#!/usr/bin/env node
/**
 * Transparent zero-dependency HTTP/SSE logging proxy for KT-MCP benchmarking.
 * Logs JSON-RPC tool name, arrival/TTFB/finish timestamps, req/res bytes, and isError
 * to `F:\bench\kt-calls.jsonl` WITHOUT ever logging access tokens or secret URL paths.
 *
 * Usage:
 *   node scripts/bench/kt-probe-proxy.mjs --listen 8766 --upstream http://127.0.0.1:8765 [--out F:\bench\kt-calls.jsonl]
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(n); return i !== -1 && args[i + 1] ? args[i + 1] : d; };
const listenPort = Number(flag("--listen", "8766"));
const upstream = new URL(flag("--upstream", "http://127.0.0.1:8765"));
const outFile = flag("--out", path.join(process.env.GWW_BENCH_DIR || "F:\\bench", "kt-calls.jsonl"));
fs.mkdirSync(path.dirname(outFile), { recursive: true });

const server = http.createServer((req, res) => {
  const startedAt = Date.now();
  const reqChunks = [];
  req.on("data", (c) => reqChunks.push(c));
  req.on("end", () => {
    const reqBuf = Buffer.concat(reqChunks);
    let method = null, tool = null, rpcId = null;
    try {
      const parsed = JSON.parse(reqBuf.toString("utf8"));
      method = parsed.method ?? null;
      rpcId = parsed.id ?? null;
      if (method === "tools/call") tool = parsed.params?.name ?? null;
    } catch {}

    const proxyReq = http.request({
      hostname: upstream.hostname,
      port: upstream.port || 80,
      path: req.url,
      method: req.method,
      headers: { ...req.headers, host: upstream.host },
    }, (upRes) => {
      const ttfbMs = Date.now() - startedAt;
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      let resBytes = 0;
      const previewChunks = [];
      let previewBytes = 0;
      upRes.on("data", (c) => {
        resBytes += c.length;
        if (previewBytes < 4096) { previewChunks.push(c); previewBytes += c.length; }
        res.write(c);
      });
      upRes.on("end", () => {
        res.end();
        const finishedAt = Date.now();
        const preview = Buffer.concat(previewChunks).toString("utf8");
        const isError = (upRes.statusCode || 500) >= 400 || /"isError"\s*:\s*true/.test(preview);
        if (method) {
          fs.appendFileSync(outFile, JSON.stringify({
            iso: new Date(startedAt).toISOString(),
            started_at: startedAt,
            finished_at: finishedAt,
            duration_ms: finishedAt - startedAt,
            ttfb_ms: ttfbMs,
            status_code: upRes.statusCode,
            rpc_method: method,
            rpc_id: rpcId,
            tool,
            req_bytes: reqBuf.length,
            res_bytes: resBytes,
            is_error: isError,
          }) + "\n", "utf8");
        }
      });
    });
    proxyReq.on("error", (err) => {
      const finishedAt = Date.now();
      if (method) {
        fs.appendFileSync(outFile, JSON.stringify({
          iso: new Date(startedAt).toISOString(),
          started_at: startedAt,
          finished_at: finishedAt,
          duration_ms: finishedAt - startedAt,
          ttfb_ms: null,
          status_code: 502,
          rpc_method: method,
          rpc_id: rpcId,
          tool,
          req_bytes: reqBuf.length,
          res_bytes: 0,
          is_error: true,
          error: err.message,
        }) + "\n", "utf8");
      }
      res.writeHead(502, { "content-type": "text/plain" });
      res.end("KT probe proxy upstream error: " + err.message);
    });
    proxyReq.end(reqBuf);
  });
});

server.listen(listenPort, "127.0.0.1", () => {
  console.log(`KT probe proxy listening on http://127.0.0.1:${listenPort} -> ${upstream.origin} (log: ${outFile})`);
});
