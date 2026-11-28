import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  GwwBlobSliceView,
  GwwBlobView,
  GwwLogLine,
  GwwRequestDetailView,
  GwwSnapshot,
  GwwStepDetailView,
  GwwTelemetryView
} from './protocol'

const MAX_MD_CHARS = 12000
const MAX_CODE_CHARS = 10000
const MAX_LOG_LINES = 60

function trimSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}\n\n...[truncated for panel display; open full file in editor]...`
}

// Orca's plugin bridge strictly rejects `undefined` property values as non-JSON.
function toJsonSafe<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function emptyOfflineSnapshot(error: string | null): GwwSnapshot {
  return {
    online: false,
    error,
    telemetry: null,
    requests: [],
    workspaces: [],
    pending_workspaces: [],
    slack_channels: [],
    pending_channels: [],
    threads: [],
    logs: []
  }
}

let stopSseLoop = false
let sseAbort: AbortController | null = null
let activeLogs: GwwLogLine[] = []
let lastSnapshot: GwwSnapshot = emptyOfflineSnapshot('Connecting to GWW Core...')

async function getConfig(orca: OrcaWorkerApi): Promise<{ coreUrl: string; coreRoot: string }> {
  const urlVal = await orca.settings.get('coreUrl').catch(() => undefined)
  const rootVal = await orca.settings.get('coreRoot').catch(() => undefined)
  const coreUrl = typeof urlVal === 'string' && urlVal.trim() ? urlVal.trim().replace(/\/+$/, '') : 'http://127.0.0.1:8788'
  const coreRoot = typeof rootVal === 'string' && rootVal.trim() ? rootVal.trim() : (process.env.GWW_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'))
  return { coreUrl, coreRoot }
}

function readLocalToken(coreRoot: string): string | null {
  try {
    const tokenPath = path.join(coreRoot, 'state', '.local-token')
    if (!fs.existsSync(tokenPath)) return null
    return fs.readFileSync(tokenPath, 'utf8').trim() || null
  } catch {
    return null
  }
}

async function coreFetch(
  orca: OrcaWorkerApi,
  endpoint: string,
  opts?: { method?: 'GET' | 'POST'; body?: unknown; timeoutMs?: number }
): Promise<Response> {
  const { coreUrl, coreRoot } = await getConfig(orca)
  const token = readLocalToken(coreRoot)
  const headers: Record<string, string> = { accept: 'application/json' }
  if (token) headers.authorization = `Bearer ${token}`
  if (opts?.body !== undefined) headers['content-type'] = 'application/json'

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts?.timeoutMs ?? 8000)
  try {
    return await fetch(`${coreUrl}${endpoint}`, {
      method: opts?.method ?? 'GET',
      headers,
      body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: controller.signal
    })
  } finally {
    clearTimeout(timer)
  }
}

async function updateStatusBar(orca: OrcaWorkerApi, snapshot: GwwSnapshot): Promise<void> {
  try {
    if (!snapshot.online || !snapshot.telemetry) {
      await orca.host.call('statusBar.update', {
        id: 'gww-status',
        text: 'GWW: Offline',
        tone: 'neutral',
        tooltip: snapshot.error ?? 'GWW Core daemon is not running'
      })
      return
    }
    const t: GwwTelemetryView = snapshot.telemetry
    let text: string
    let tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
    if (t.running_request_id) {
      text = `GWW: Running (${t.active_requests_count}) ${t.running_request_id.slice(0, 14)}`
      tone = 'accent'
    } else if (t.paused) {
      text = 'GWW: Paused'
      tone = 'warning'
    } else if (t.slack_enabled && !t.slack_connected) {
      text = 'GWW: Slack Offline'
      tone = 'warning'
    } else if (t.slack_enabled && t.slack_connected) {
      const msTxt = t.slack_last_downlink_ms !== null ? ` · ${t.slack_last_downlink_ms}ms` : ''
      text = `GWW: Slack WSS${msTxt}`
      tone = 'success'
    } else {
      text = `GWW: ${t.poll_tier.toUpperCase()} ${Math.round(t.effective_interval_ms / 1000)}s`
      tone = 'success'
    }
    await orca.host.call('statusBar.update', {
      id: 'gww-status',
      text,
      tone,
      tooltip: `Slack: ${t.slack_connected ? 'WSS Connected' : (t.slack_error ?? 'Off')} | GitHub: ${t.github_enabled ? 'On' : 'Standby'}`
    })
  } catch {
    // statusBar.update unavailable in unit test mock hosts without desktop app
  }
}

async function fetchSnapshot(orca: OrcaWorkerApi): Promise<GwwSnapshot> {
  // Support deterministic offline check snapshots in `orca plugin check` / tests
  const seeded = await orca.storage.get('__checkSnapshot').catch(() => null)
  if (seeded && typeof seeded === 'object') {
    const snap = seeded as unknown as GwwSnapshot
    lastSnapshot = snap
    await updateStatusBar(orca, snap)
    return snap
  }

  try {
    const resp = await coreFetch(orca, '/api/state', { timeoutMs: 4000 })
    if (!resp.ok) {
      const errText = await resp.text().catch(() => `HTTP ${resp.status}`)
      lastSnapshot = emptyOfflineSnapshot(`Core API error (${resp.status}): ${errText.slice(0, 140)}`)
      await updateStatusBar(orca, lastSnapshot)
      return lastSnapshot
    }
    const data = (await resp.json()) as {
      telemetry: GwwTelemetryView
      requests: GwwSnapshot['requests']
      workspaces: GwwSnapshot['workspaces']
      pending_workspaces: GwwSnapshot['pending_workspaces']
      slack_channels?: GwwSnapshot['slack_channels']
      pending_channels?: GwwSnapshot['pending_channels']
      threads: GwwSnapshot['threads']
    }
    lastSnapshot = toJsonSafe({
      online: true,
      error: null,
      telemetry: data.telemetry,
      requests: data.requests ?? [],
      workspaces: data.workspaces ?? [],
      pending_workspaces: data.pending_workspaces ?? [],
      slack_channels: data.slack_channels ?? [],
      pending_channels: data.pending_channels ?? [],
      threads: data.threads ?? [],
      logs: activeLogs.slice(-MAX_LOG_LINES)
    })
    await updateStatusBar(orca, lastSnapshot)
    return lastSnapshot
  } catch (err) {
    lastSnapshot = emptyOfflineSnapshot(
      `GWW Core unreachable (${err instanceof Error ? err.message : String(err)}). Click "Start Core" to launch.`
    )
    await updateStatusBar(orca, lastSnapshot)
    return lastSnapshot
  }
}

async function startCoreDaemon(orca: OrcaWorkerApi): Promise<{ ok: boolean; message: string }> {
  const { coreRoot } = await getConfig(orca)
  const entry = path.join(coreRoot, 'dist', 'core', 'index.js')
  if (!fs.existsSync(entry)) {
    return { ok: false, message: `Compiled Core not found at ${entry}. Run npm run build in ${coreRoot}.` }
  }
  const child = spawn('node.exe', [entry], {
    cwd: coreRoot,
    detached: true,
    windowsHide: true,
    stdio: 'ignore'
  })
  child.unref()
  await new Promise((r) => setTimeout(r, 1200))
  return { ok: true, message: `Launched GWW Core (PID ${child.pid ?? 'detached'})` }
}

function startSseSubscription(orca: OrcaWorkerApi): void {
  stopSseLoop = false
  const run = async () => {
    while (!stopSseLoop) {
      const seeded = await orca.storage.get('__checkSnapshot').catch(() => null)
      if (seeded) return

      try {
        const { coreUrl, coreRoot } = await getConfig(orca)
        const token = readLocalToken(coreRoot)
        if (!token) {
          await new Promise((r) => setTimeout(r, 4000))
          continue
        }
        sseAbort = new AbortController()
        const resp = await fetch(`${coreUrl}/api/events`, {
          headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' },
          signal: sseAbort.signal
        })
        if (!resp.ok || !resp.body) {
          await new Promise((r) => setTimeout(r, 4000))
          continue
        }

        const reader = resp.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''

        while (!stopSseLoop) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop() ?? ''
          for (const rawLine of lines) {
            const line = rawLine.trim()
            if (!line.startsWith('data:')) continue
            try {
              const ev = JSON.parse(line.slice(5).trim()) as {
                type: string
                telemetry?: GwwTelemetryView
                level?: 'info' | 'warn' | 'error'
                ts?: number
                message?: string
              }
              if (ev.type === 'log' && ev.message) {
                activeLogs = [...activeLogs.slice(-(MAX_LOG_LINES - 1)), {
                  level: ev.level ?? 'info',
                  ts: ev.ts ?? Date.now(),
                  message: ev.message.slice(0, 260)
                }]
              }
              if (ev.type === 'snapshot' || ev.type === 'request_updated' || ev.type === 'workspaces_updated') {
                const snap = await fetchSnapshot(orca)
                orca.panels.post('gww.snapshot', snap)
              } else if (ev.type === 'telemetry' && ev.telemetry && lastSnapshot.online) {
                lastSnapshot = { ...lastSnapshot, telemetry: ev.telemetry, logs: activeLogs.slice(-MAX_LOG_LINES) }
                await updateStatusBar(orca, lastSnapshot)
                orca.panels.post('gww.snapshot', lastSnapshot)
              }
            } catch {}
          }
        }
      } catch {
        // Reconnect quietly after brief delay
      }
      if (!stopSseLoop) {
        await new Promise((r) => setTimeout(r, 3000))
      }
    }
  }
  void run()
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  orca.log('GWW Dispatch Console worker activating')

  orca.panels.handle('gww.state', async () => {
    return toJsonSafe(await fetchSnapshot(orca))
  })

  orca.panels.handle('gww.requestDetail', async ({ requestId }) => {
    const seededDetails = await orca.storage.get('__checkDetails').catch(() => null)
    if (seededDetails && typeof seededDetails === 'object') {
      const map = seededDetails as Record<string, GwwRequestDetailView>
      return toJsonSafe(map[requestId] ?? null)
    }
    const resp = await coreFetch(orca, `/api/requests/${encodeURIComponent(requestId)}`)
    if (!resp.ok) return null
    const raw = (await resp.json()) as {
      request_id: string
      session_id: string
      issue_number: number
      status: string
      side_effect_class: string
      duration_ms: number | null
      context_markdown: string
      payload_json: string
      result_json: string | null
      response_markdown: string | null
      error_text: string | null
    }

    let steps: GwwStepDetailView[] = []
    let blobs: GwwBlobView[] = []
    if (raw.result_json) {
      try {
        const parsed = JSON.parse(raw.result_json) as {
          steps?: Array<Record<string, unknown>>
          blobs?: GwwBlobView[]
        }
        blobs = parsed.blobs ?? []
        steps = (parsed.steps ?? []).map((s) => {
          const outRaw = s.output !== undefined
            ? (typeof s.output === 'string' ? s.output : JSON.stringify(s.output, null, 2))
            : ''
          const stepView: GwwStepDetailView = {
            id: String(s.id ?? ''),
            op: String(s.op ?? ''),
            status: String(s.status ?? ''),
            duration_ms: Number(s.duration_ms ?? 0),
            exit_code: typeof s.exit_code === 'number' ? s.exit_code : null,
            output_preview: trimSafe(outRaw, MAX_CODE_CHARS),
            truncated: Boolean(s.truncated) || outRaw.length > MAX_CODE_CHARS
          }
          if (typeof s.workspace === 'string') stepView.workspace = s.workspace
          if (typeof s.blob_id === 'string') stepView.blob_id = s.blob_id
          if (typeof s.job_id === 'string') stepView.job_id = s.job_id
          if (typeof s.error === 'string') stepView.error = s.error
          return stepView
        })
      } catch {}
    }

    return toJsonSafe({
      request_id: raw.request_id,
      session_id: raw.session_id,
      issue_number: raw.issue_number,
      status: raw.status,
      side_effect_class: raw.side_effect_class,
      duration_ms: raw.duration_ms,
      context_markdown: trimSafe(raw.context_markdown || '_No context markdown_', MAX_MD_CHARS),
      response_markdown: trimSafe(raw.response_markdown || '_Pending response..._', MAX_MD_CHARS),
      request_json_preview: trimSafe(raw.payload_json || '{}', MAX_CODE_CHARS),
      steps,
      blobs,
      error_text: raw.error_text
    })
  })

  orca.panels.handle('gww.blobSlice', async ({ blobId, offsetLine }) => {
    const resp = await coreFetch(
      orca,
      `/api/blobs/${encodeURIComponent(blobId)}?offset=${encodeURIComponent(String(offsetLine ?? 1))}&lines=120`
    )
    if (!resp.ok) return null
    const data = (await resp.json()) as {
      info: GwwBlobView
      slice: {
        offset_line: number
        total_lines: number
        has_more: boolean
        content: string
      } | null
    }
    const result: GwwBlobSliceView = {
      blob_id: data.info.blob_id,
      mime_type: data.info.mime_type,
      encoding: data.info.encoding,
      size_bytes: data.info.size_bytes,
      file_path: data.info.file_path
    }
    if (data.slice) {
      result.offset_line = data.slice.offset_line
      result.total_lines = data.slice.total_lines
      result.has_more = data.slice.has_more
      result.content = trimSafe(data.slice.content, MAX_CODE_CHARS)
    }
    return toJsonSafe(result)
  })

  orca.panels.handle('gww.control', async ({ action }) => {
    if (action === 'start-core') {
      const started = await startCoreDaemon(orca)
      const snapshot = await fetchSnapshot(orca)
      orca.panels.post('gww.snapshot', snapshot)
      return { ok: started.ok, message: started.message, snapshot }
    }
    if (action === 'refresh') {
      const snapshot = await fetchSnapshot(orca)
      orca.panels.post('gww.snapshot', snapshot)
      return { ok: snapshot.online, message: snapshot.online ? 'Refreshed' : (snapshot.error ?? 'Offline'), snapshot }
    }
    if (action === 'slack-reconnect') {
      const resp = await coreFetch(orca, '/api/slack/reconnect', { method: 'POST', body: {} })
      const snapshot = await fetchSnapshot(orca)
      orca.panels.post('gww.snapshot', snapshot)
      return { ok: resp.ok, message: resp.ok ? 'Slack WSS reconnected' : `Slack reconnect failed (${resp.status})`, snapshot }
    }
    const resp = await coreFetch(orca, `/api/control/${action}`, { method: 'POST', body: {} })
    const ok = resp.ok
    const snapshot = await fetchSnapshot(orca)
    orca.panels.post('gww.snapshot', snapshot)
    return { ok, message: ok ? `Executed ${action}` : `Failed ${action} (HTTP ${resp.status})`, snapshot }
  })

  orca.panels.handle('gww.slackChannelBind', async ({ channelId, name, workspace }) => {
    const resp = await coreFetch(orca, '/api/slack/channels/bind', {
      method: 'POST',
      body: { channel_id: channelId, name, workspace }
    })
    const body = (await resp.json().catch(() => ({}))) as { error?: string }
    const snapshot = await fetchSnapshot(orca)
    orca.panels.post('gww.snapshot', snapshot)
    return {
      ok: resp.ok,
      message: resp.ok ? `Bound ${name || channelId} -> ${workspace}` : (body.error ?? `HTTP ${resp.status}`),
      snapshot
    }
  })

  orca.panels.handle('gww.slackChannelRemove', async ({ channelId }) => {
    const resp = await coreFetch(orca, '/api/slack/channels/remove', {
      method: 'POST',
      body: { channel_id: channelId }
    })
    const snapshot = await fetchSnapshot(orca)
    orca.panels.post('gww.snapshot', snapshot)
    return { ok: resp.ok, message: resp.ok ? `Unbound ${channelId}` : `HTTP ${resp.status}`, snapshot }
  })

  orca.panels.handle('gww.slackChannelResolvePending', async ({ id, approve }) => {
    const resp = await coreFetch(orca, '/api/slack/channels/resolve-pending', {
      method: 'POST',
      body: { id, approve }
    })
    const body = (await resp.json().catch(() => ({}))) as { error?: string }
    const snapshot = await fetchSnapshot(orca)
    orca.panels.post('gww.snapshot', snapshot)
    return {
      ok: resp.ok,
      message: resp.ok ? (approve ? `Approved channel bind #${id}` : `Denied channel bind #${id}`) : (body.error ?? `HTTP ${resp.status}`),
      snapshot
    }
  })

  orca.panels.handle('gww.workspaceAdd', async ({ workspaceId, path: dirPath, allowExec }) => {
    const resp = await coreFetch(orca, '/api/workspaces/add', {
      method: 'POST',
      body: { workspace_id: workspaceId, path: dirPath, allow_exec: allowExec }
    })
    const body = (await resp.json().catch(() => ({}))) as { error?: string }
    const snapshot = await fetchSnapshot(orca)
    orca.panels.post('gww.snapshot', snapshot)
    return {
      ok: resp.ok,
      message: resp.ok ? `Authorized workspace '${workspaceId}'` : (body.error ?? `HTTP ${resp.status}`),
      snapshot
    }
  })

  orca.panels.handle('gww.workspaceRemove', async ({ workspaceId }) => {
    const resp = await coreFetch(orca, '/api/workspaces/remove', {
      method: 'POST',
      body: { workspace_id: workspaceId }
    })
    const snapshot = await fetchSnapshot(orca)
    orca.panels.post('gww.snapshot', snapshot)
    return { ok: resp.ok, message: resp.ok ? `Removed '${workspaceId}'` : `HTTP ${resp.status}`, snapshot }
  })

  orca.panels.handle('gww.workspaceResolvePending', async ({ id, approve }) => {
    const resp = await coreFetch(orca, '/api/workspaces/resolve-pending', {
      method: 'POST',
      body: { id, approve }
    })
    const snapshot = await fetchSnapshot(orca)
    orca.panels.post('gww.snapshot', snapshot)
    return {
      ok: resp.ok,
      message: resp.ok ? (approve ? `Approved #${id}` : `Denied #${id}`) : `HTTP ${resp.status}`,
      snapshot
    }
  })

  orca.panels.handle('gww.openFile', async ({ filePath }) => {
    try {
      const wsList = await orca.host.call('workspace.list')
      const lower = filePath.toLowerCase()
      const matched = wsList.workspaces.find((w) => lower.startsWith(w.path.toLowerCase()))
      if (matched) {
        const rel = path.relative(matched.path, filePath)
        await orca.host.call('editor.open', { workspaceId: matched.id, path: rel })
        return { ok: true, message: `Opened ${rel} in Orca editor` }
      }
      return { ok: false, message: `File located at ${filePath} (add the configured GWW Core folder to Orca to open directly in tab)` }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  orca.commands.register('gww.pollNow', async () => {
    const resp = await coreFetch(orca, '/api/control/poll-now', { method: 'POST', body: {} }).catch(() => null)
    const snap = await fetchSnapshot(orca)
    orca.panels.post('gww.snapshot', snap)
    return resp?.ok ? 'GWW poll triggered (Hot tier)' : 'GWW Core offline'
  })

  orca.commands.register('gww.togglePause', async () => {
    const cur = await fetchSnapshot(orca)
    if (!cur.online || !cur.telemetry) return 'GWW Core offline'
    const action = cur.telemetry.paused ? 'resume' : 'pause'
    await coreFetch(orca, `/api/control/${action}`, { method: 'POST', body: {} })
    const snap = await fetchSnapshot(orca)
    orca.panels.post('gww.snapshot', snap)
    return `GWW ${action}d`
  })

  orca.commands.register('gww.killCurrent', async () => {
    await coreFetch(orca, '/api/control/kill', { method: 'POST', body: {} }).catch(() => null)
    const snap = await fetchSnapshot(orca)
    orca.panels.post('gww.snapshot', snap)
    return 'Kill signal sent to GWW Core'
  })

  orca.commands.register('gww.startCore', async () => {
    const res = await startCoreDaemon(orca)
    const snap = await fetchSnapshot(orca)
    orca.panels.post('gww.snapshot', snap)
    return res.message
  })

  await fetchSnapshot(orca)
  startSseSubscription(orca)
}

export async function deactivate(): Promise<void> {
  stopSseLoop = true
  sseAbort?.abort()
  sseAbort = null
}
