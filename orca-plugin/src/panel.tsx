import {
  Badge,
  Box,
  Button,
  Callout,
  Card,
  CodeView,
  Collapsible,
  EmptyState,
  Heading,
  Input,
  KeyValue,
  Markdown,
  Progress,
  Row,
  Separator,
  Spinner,
  Stack,
  Switch,
  Tab,
  Table,
  Tabs,
  Text,
  Toolbar,
  atom,
  plugin,
  read,
  set
} from 'orca'
import type { PanelContext, TableColumn, TableRow, Tone } from 'orca'
import type { GwwBlobSliceView, GwwRequestDetailView, GwwSnapshot } from './protocol'

const snapshotAtom = atom<GwwSnapshot | null>('gwwSnapshot', null)
const activeTabAtom = atom<string>('gwwActiveTab', 'requests')
const selectedReqIdAtom = atom<string | null>('gwwSelectedReqId', null)
const selectedDetailAtom = atom<GwwRequestDetailView | null>('gwwSelectedDetail', null)
const activeBlobAtom = atom<GwwBlobSliceView | null>('gwwActiveBlob', null)
const noticeAtom = atom<{ tone: Tone; text: string } | null>('gwwNotice', null)
const busyAtom = atom<boolean>('gwwBusy', false)

// Local workspace authorization form atoms (P0-04)
const newWsIdAtom = atom<string>('gwwNewWsId', '')
const newWsPathAtom = atom<string>('gwwNewWsPath', '')
const newWsExecAtom = atom<boolean>('gwwNewWsExec', true)

// Slack channel <-> workspace binding form atoms (v2.0)
const newChIdAtom = atom<string>('gwwNewChId', '')
const newChNameAtom = atom<string>('gwwNewChName', '#ws-')
const newChWsAtom = atom<string>('gwwNewChWs', '*')

function statusTone(status: string): Tone {
  switch (status) {
    case 'reported':
    case 'succeeded':
      return 'success'
    case 'running':
    case 'accepted':
      return 'accent'
    case 'partial':
    case 'pending':
      return 'warning'
    case 'failed':
    case 'rejected':
    case 'timeout':
    case 'interrupted':
      return 'danger'
    default:
      return 'neutral'
  }
}

async function loadRequestDetail(requestId: string): Promise<void> {
  set(selectedReqIdAtom, requestId)
  set(activeBlobAtom, null)
  try {
    const detail = await plugin.request('gww.requestDetail', { requestId })
    set(selectedDetailAtom, detail)
  } catch (err) {
    set(noticeAtom, { tone: 'danger', text: err instanceof Error ? err.message : String(err) })
  }
}

async function runControl(
  action: 'pause' | 'resume' | 'poll-now' | 'kill' | 'start-core' | 'refresh' | 'slack-reconnect'
): Promise<void> {
  set(busyAtom, true)
  try {
    const res = await plugin.request('gww.control', { action })
    set(snapshotAtom, res.snapshot)
    set(noticeAtom, { tone: res.ok ? 'success' : 'warning', text: res.message })
  } catch (err) {
    set(noticeAtom, { tone: 'danger', text: err instanceof Error ? err.message : String(err) })
  } finally {
    set(busyAtom, false)
  }
}

async function openBlobSlice(blobId: string, offsetLine = 1): Promise<void> {
  try {
    const slice = await plugin.request('gww.blobSlice', { blobId, offsetLine })
    set(activeBlobAtom, slice)
  } catch (err) {
    set(noticeAtom, { tone: 'danger', text: err instanceof Error ? err.message : String(err) })
  }
}

export function setup(ctx: PanelContext) {
  ctx.subscriptions.push(
    plugin.on('gww.snapshot', (snap) => {
      set(snapshotAtom, snap)
      const selected = read(selectedReqIdAtom)
      if (!selected && snap.requests.length > 0) {
        void loadRequestDetail(snap.requests[0]!.request_id)
      }
    })
  )

  void plugin
    .request('gww.state', undefined, { signal: ctx.signal })
    .then((snap) => {
      set(snapshotAtom, snap)
      if (snap.requests.length > 0) {
        void loadRequestDetail(snap.requests[0]!.request_id)
      }
    })
    .catch((err) => {
      set(noticeAtom, { tone: 'danger', text: err instanceof Error ? err.message : String(err) })
    })
}

const REQUEST_COLUMNS: readonly TableColumn[] = [
  { key: 'req', label: 'Request', width: 'md' },
  { key: 'source', label: 'Source', width: 'sm' },
  { key: 'status', label: 'Status', width: 'sm' },
  { key: 'steps', label: 'Steps', width: 'xs', align: 'end' },
  { key: 'duration', label: 'Duration', width: 'xs', align: 'end', hideBelow: 'sm' },
  { key: 'when', label: 'Time', width: 'sm', hideBelow: 'md' }
]

export default function GwwConsolePanel() {
  const snap = read(snapshotAtom)
  const tab = read(activeTabAtom)
  const selectedReqId = read(selectedReqIdAtom)
  const detail = read(selectedDetailAtom)
  const activeBlob = read(activeBlobAtom)
  const notice = read(noticeAtom)
  const busy = read(busyAtom)

  if (!snap) {
    return (
      <Stack gap="md" align="center">
        <Spinner label="Loading GWW Dispatch Console..." />
      </Stack>
    )
  }

  const t = snap.telemetry
  const requestRows: TableRow[] = snap.requests.map((r) => ({
    key: r.request_id,
    cells: {
      req: r.request_id,
      source: r.transport === 'slack' ? (r.channel_name || r.channel_id || 'Slack') : `#${r.issue_number}`,
      status: r.status,
      steps: r.steps_count,
      duration: r.duration_ms !== null ? `${r.duration_ms}ms` : '-',
      when: { type: 'relative', at: r.created_at, format: 'short' }
    }
  }))

  const ratePct =
    t && t.github_rate_limit && t.github_rate_remaining !== null
      ? Math.round((t.github_rate_remaining / t.github_rate_limit) * 100)
      : 100
  const writePct =
    t && t.write_budget_cap_1h > 0
      ? Math.min(100, Math.round((t.write_count_1h / t.write_budget_cap_1h) * 100))
      : 0
  const hit304Pct =
    t && t.poll_total > 0 ? `${Math.round((t.poll_304_count / t.poll_total) * 100)}%` : '0%'

  return (
    <Stack gap="sm">
      <Row justify="between" align="center" wrap>
        <Row gap="xs" align="center">
          <Heading level={2}>GWW Dispatch</Heading>
          <Badge tone={snap.online ? (t?.paused ? 'warning' : 'success') : 'danger'}>
            {snap.online ? (t?.paused ? 'Paused' : t?.running_request_id ? `Running (${t.active_requests_count})` : 'Online') : 'Offline'}
          </Badge>
          {t?.slack_enabled ? (
            <Badge
              tone={
                t.slack_connected
                  ? 'success'
                  : t.slack_lifecycle === 'reconnecting' || t.slack_lifecycle === 'connecting'
                    ? 'warning'
                    : 'danger'
              }
            >
              {t.slack_connected
                ? `Slack WSS${t.slack_last_downlink_ms !== null ? ` ${t.slack_last_downlink_ms}ms` : ''}`
                : t.slack_lifecycle === 'reconnecting'
                  ? `Slack Reconnecting (#${t.slack_ws_reconnects})`
                  : t.slack_lifecycle === 'connecting'
                    ? 'Slack Connecting'
                    : 'Slack Disconnected'}
            </Badge>
          ) : null}
          {t && t.outbox_pending > 0 ? (
            <Badge tone="warning">{`Outbox ${t.outbox_pending}`}</Badge>
          ) : null}
          {t?.github_enabled ? (
            <Badge tone={t.poll_tier === 'hot' ? 'accent' : 'neutral'}>
              {`GH ${t.poll_tier.toUpperCase()} ${Math.round(t.effective_interval_ms / 1000)}s`}
            </Badge>
          ) : null}
        </Row>
      </Row>

      <Toolbar label="Worker controls" gap="xs">
        {snap.online ? (
          <>
            {t?.slack_enabled ? (
              <Button
                size="xs"
                variant="solid"
                tone="accent"
                icon="plug"
                disabled={busy}
                onPress={() => void runControl('slack-reconnect')}
              >
                Reconnect Slack
              </Button>
            ) : (
              <Button
                size="xs"
                variant="solid"
                tone="accent"
                icon="zap"
                disabled={busy}
                onPress={() => void runControl('poll-now')}
              >
                Poll Now
              </Button>
            )}
            <Button
              size="xs"
              variant="outline"
              tone={t?.paused ? 'success' : 'warning'}
              icon={t?.paused ? 'play' : 'pause'}
              disabled={busy}
              onPress={() => void runControl(t?.paused ? 'resume' : 'pause')}
            >
              {t?.paused ? 'Resume' : 'Pause'}
            </Button>
            <Button
              size="xs"
              variant="solid"
              tone="danger"
              icon="stop"
              disabled={busy || !t?.running_request_id}
              onPress={() => void runControl('kill')}
            >
              Kill
            </Button>
          </>
        ) : (
          <Button
            size="xs"
            variant="solid"
            tone="success"
            icon="play"
            disabled={busy}
            onPress={() => void runControl('start-core')}
          >
            Start Core
          </Button>
        )}
        <Button size="xs" variant="ghost" icon="refresh" disabled={busy} onPress={() => void runControl('refresh')}>
          Refresh
        </Button>
      </Toolbar>

      {!snap.online && snap.error ? (
        <Callout tone="warning" title="GWW Core Offline" icon="warning">
          <Text size="sm">{snap.error}</Text>
        </Callout>
      ) : null}

      {notice ? (
        <Callout tone={notice.tone} title={notice.text} />
      ) : null}

      <Tabs label="GWW views" value={tab} onChange={(v) => set(activeTabAtom, v)}>
        <Tab value="requests" label={`Requests (${snap.requests.length})`} icon="activity">
          <Stack gap="sm">
            {requestRows.length === 0 ? (
              <EmptyState
                title="No requests yet"
                description="Post a gww-request comment on the configured repository to dispatch work."
                icon="activity"
              />
            ) : (
              <Table
                label="Recent requests"
                columns={REQUEST_COLUMNS}
                rows={requestRows}
                selectionMode="single"
                selected={selectedReqId ? [selectedReqId] : []}
                maxHeight="sm"
                onSelectionChange={({ keys }) => {
                  const first = keys[0]
                  if (first) void loadRequestDetail(first)
                }}
                onRowAction={({ key }) => void loadRequestDetail(key)}
              />
            )}

            {detail ? (
              <Card
                title={`#${detail.issue_number} · ${detail.request_id}`}
                description={`Session: ${detail.session_id} · ${detail.side_effect_class} · ${detail.duration_ms ?? 0} ms`}
              >
                <Stack gap="sm">
                  <Row gap="xs" align="center">
                    <Badge tone={statusTone(detail.status)}>{detail.status}</Badge>
                    <Badge tone="neutral">{`${detail.steps.length} steps`}</Badge>
                    {detail.blobs.length > 0 ? (
                      <Badge tone="accent">{`${detail.blobs.length} blobs`}</Badge>
                    ) : null}
                  </Row>

                  {detail.error_text ? (
                    <Callout tone="danger" title="Error">
                      <Text size="sm">{detail.error_text}</Text>
                    </Callout>
                  ) : null}

                  <Collapsible title="Request Context (Markdown)" defaultOpen>
                    <Markdown content={detail.context_markdown} />
                  </Collapsible>

                  <Collapsible title="Response Report (Markdown)" defaultOpen>
                    <Markdown content={detail.response_markdown} />
                  </Collapsible>

                  {detail.steps.map((s) => (
                    <Collapsible
                      key={s.id}
                      title={`${s.id}: ${s.op} (${s.status}, ${s.duration_ms}ms)`}
                      description={s.workspace ? `workspace: ${s.workspace}` : undefined}
                    >
                      <Stack gap="xs">
                        {s.error ? (
                          <Text tone="danger" size="sm">
                            {s.error}
                          </Text>
                        ) : null}
                        {s.output_preview ? (
                          <CodeView code={s.output_preview} language="json" maxHeight="sm" wrap />
                        ) : null}
                        {s.blob_id ? (
                          <Row gap="xs">
                            <Button
                              size="xs"
                              variant="outline"
                              icon="file-text"
                              onPress={() => void openBlobSlice(s.blob_id!, 1)}
                            >
                              Inspect Blob {s.blob_id}
                            </Button>
                          </Row>
                        ) : null}
                      </Stack>
                    </Collapsible>
                  ))}

                  {detail.blobs.length > 0 ? (
                    <Collapsible title={`Typed Blobs (${detail.blobs.length})`}>
                      <Stack gap="xs">
                        {detail.blobs.map((b) => (
                          <Row key={b.blob_id} justify="between" align="center" wrap>
                            <Text size="xs">
                              {`${b.blob_id} · ${b.mime_type} · ${Math.round(b.size_bytes / 1024)} KB`}
                              {b.width && b.height ? ` (${b.width}x${b.height})` : ''}
                            </Text>
                            <Row gap="xs">
                              {b.encoding !== 'binary' ? (
                                <Button size="xs" variant="ghost" onPress={() => void openBlobSlice(b.blob_id, 1)}>
                                  Read
                                </Button>
                              ) : null}
                              <Button
                                size="xs"
                                variant="outline"
                                icon="file"
                                onPress={() => {
                                  void plugin.request('gww.openFile', { filePath: b.file_path }).then((res) => {
                                    set(noticeAtom, { tone: res.ok ? 'success' : 'neutral', text: res.message })
                                  })
                                }}
                              >
                                Open File
                              </Button>
                            </Row>
                          </Row>
                        ))}
                      </Stack>
                    </Collapsible>
                  ) : null}

                  {activeBlob ? (
                    <Box border radius="sm" padding="sm" gap="xs">
                      <Row justify="between" align="center">
                        <Text weight="semibold" size="sm">
                          {`Blob ${activeBlob.blob_id} (${activeBlob.mime_type})`}
                        </Text>
                        <Row gap="xs">
                          {activeBlob.offset_line && activeBlob.offset_line > 1 ? (
                            <Button
                              size="xs"
                              variant="ghost"
                              onPress={() =>
                                void openBlobSlice(activeBlob.blob_id, Math.max(1, (activeBlob.offset_line ?? 1) - 120))
                              }
                            >
                              Prev
                            </Button>
                          ) : null}
                          {activeBlob.has_more ? (
                            <Button
                              size="xs"
                              variant="ghost"
                              onPress={() =>
                                void openBlobSlice(activeBlob.blob_id, (activeBlob.offset_line ?? 1) + 120)
                              }
                            >
                              Next
                            </Button>
                          ) : null}
                        </Row>
                      </Row>
                      {activeBlob.content ? (
                        <CodeView code={activeBlob.content} language="text" maxHeight="md" lineNumbers />
                      ) : (
                        <Text size="sm" muted>
                          Binary blob stored locally at {activeBlob.file_path}
                        </Text>
                      )}
                    </Box>
                  ) : null}

                  <Collapsible title="Raw Request Payload">
                    <CodeView code={detail.request_json_preview} language="json" maxHeight="sm" wrap />
                  </Collapsible>
                </Stack>
              </Card>
            ) : null}
          </Stack>
        </Tab>

        <Tab value="workspaces" label={`Workspaces (${snap.workspaces.length})`} icon="folder">
          <Stack gap="sm">
            {snap.pending_workspaces.length > 0 ? (
              <Card title="Pending Workspace Authorization" description="Remote requests awaiting local one-time approval">
                <Stack gap="xs">
                  {snap.pending_workspaces.map((p) => (
                    <Row key={p.id} justify="between" align="center" wrap>
                      <Stack gap="none">
                        <Text weight="semibold" size="sm">
                          {p.workspace_id}
                        </Text>
                        <Text size="xs" muted>
                          {p.path}
                        </Text>
                      </Stack>
                      <Row gap="xs">
                        <Button
                          size="xs"
                          tone="success"
                          onPress={() => {
                            void plugin
                              .request('gww.workspaceResolvePending', { id: p.id, approve: true })
                              .then((res) => {
                                set(snapshotAtom, res.snapshot)
                                set(noticeAtom, { tone: res.ok ? 'success' : 'danger', text: res.message })
                              })
                          }}
                        >
                          Approve
                        </Button>
                        <Button
                          size="xs"
                          variant="outline"
                          tone="danger"
                          onPress={() => {
                            void plugin
                              .request('gww.workspaceResolvePending', { id: p.id, approve: false })
                              .then((res) => {
                                set(snapshotAtom, res.snapshot)
                                set(noticeAtom, { tone: 'neutral', text: res.message })
                              })
                          }}
                        >
                          Deny
                        </Button>
                      </Row>
                    </Row>
                  ))}
                </Stack>
              </Card>
            ) : null}

            <Card title="Authorized Workspaces" description="Managed locally and ready for GWW">
              <Stack gap="xs">
                {snap.workspaces.map((w) => (
                  <Row key={w.workspace_id} justify="between" align="center" wrap>
                    <Stack gap="none">
                      <Row gap="xs" align="center">
                        <Text weight="semibold" size="sm">
                          {w.workspace_id}
                        </Text>
                        <Badge tone="neutral">{w.mode}</Badge>
                      </Row>
                      <Text size="xs" muted>
                        {w.path}
                      </Text>
                    </Stack>
                    <Button
                      size="xs"
                      variant="ghost"
                      tone="danger"
                      onPress={() => {
                        void plugin.request('gww.workspaceRemove', { workspaceId: w.workspace_id }).then((res) => {
                          set(snapshotAtom, res.snapshot)
                          set(noticeAtom, { tone: res.ok ? 'neutral' : 'danger', text: res.message })
                        })
                      }}
                    >
                      Remove
                    </Button>
                  </Row>
                ))}
              </Stack>
            </Card>

            {(snap.pending_channels ?? []).length > 0 ? (
              <Card
                title={`Pending Slack Channel Bindings (${(snap.pending_channels ?? []).length})`}
                description="Remote channel.request_bind submissions require local approval"
              >
                <Stack gap="xs">
                  {(snap.pending_channels ?? []).map((pc) => (
                    <Row key={pc.id} justify="between" align="center" wrap>
                      <Stack gap="none">
                        <Row gap="xs" align="center">
                          <Text weight="semibold" size="sm">
                            {pc.name}
                          </Text>
                          <Badge tone="accent">{pc.workspace}</Badge>
                        </Row>
                        <Text size="xs" muted>
                          {`${pc.channel_id} · req=${pc.requested_by_request_id}`}
                        </Text>
                      </Stack>
                      <Row gap="xs">
                        <Button
                          size="xs"
                          tone="success"
                          onPress={() => {
                            void plugin
                              .request('gww.slackChannelResolvePending', { id: pc.id, approve: true })
                              .then((res) => {
                                set(snapshotAtom, res.snapshot)
                                set(noticeAtom, { tone: res.ok ? 'success' : 'danger', text: res.message })
                              })
                          }}
                        >
                          Approve
                        </Button>
                        <Button
                          size="xs"
                          variant="outline"
                          tone="danger"
                          onPress={() => {
                            void plugin
                              .request('gww.slackChannelResolvePending', { id: pc.id, approve: false })
                              .then((res) => {
                                set(snapshotAtom, res.snapshot)
                                set(noticeAtom, { tone: 'neutral', text: res.message })
                              })
                          }}
                        >
                          Deny
                        </Button>
                      </Row>
                    </Row>
                  ))}
                </Stack>
              </Card>
            ) : null}

            <Card title="Slack Channel Bindings" description="1 private channel per workspace for isolated concurrency">
              <Stack gap="xs">
                {(snap.slack_channels ?? []).map((ch) => (
                  <Row key={ch.channel_id} justify="between" align="center" wrap>
                    <Stack gap="none">
                      <Row gap="xs" align="center">
                        <Text weight="semibold" size="sm">
                          {ch.name}
                        </Text>
                        <Badge tone="accent">{ch.workspace}</Badge>
                      </Row>
                      <Text size="xs" muted>
                        {ch.channel_id}
                      </Text>
                    </Stack>
                    <Button
                      size="xs"
                      variant="ghost"
                      tone="danger"
                      onPress={() => {
                        void plugin.request('gww.slackChannelRemove', { channelId: ch.channel_id }).then((res) => {
                          set(snapshotAtom, res.snapshot)
                          set(noticeAtom, { tone: res.ok ? 'neutral' : 'danger', text: res.message })
                        })
                      }}
                    >
                      Unbind
                    </Button>
                  </Row>
                ))}
                <Separator />
                <Input
                  label="Slack Channel ID"
                  value={read(newChIdAtom)}
                  placeholder="e.g. C0000000004"
                  onChange={(v) => set(newChIdAtom, v)}
                />
                <Input
                  label="Channel Display Name"
                  value={read(newChNameAtom)}
                  placeholder="#ws-example-5"
                  onChange={(v) => set(newChNameAtom, v)}
                />
                <Input
                  label="Bound Workspace (* for multi-workspace)"
                  value={read(newChWsAtom)}
                  placeholder="project-1 / nai / port / f-read / *"
                  onChange={(v) => set(newChWsAtom, v)}
                />
                <Button
                  size="sm"
                  tone="accent"
                  icon="link"
                  onPress={() => {
                    const channelId = read(newChIdAtom).trim()
                    const name = read(newChNameAtom).trim() || channelId
                    const workspace = read(newChWsAtom).trim() || '*'
                    if (!channelId) {
                      set(noticeAtom, { tone: 'warning', text: 'Channel ID is required' })
                      return
                    }
                    void plugin.request('gww.slackChannelBind', { channelId, name, workspace }).then((res) => {
                      set(snapshotAtom, res.snapshot)
                      set(noticeAtom, { tone: res.ok ? 'success' : 'danger', text: res.message })
                      if (res.ok) set(newChIdAtom, '')
                    })
                  }}
                >
                  Bind Channel
                </Button>
              </Stack>
            </Card>

            <Card title="Authorize New Workspace" description="One-time local registration (ready for GWW)">
              <Stack gap="xs">
                <Input
                  label="Workspace ID"
                  value={read(newWsIdAtom)}
                  placeholder="e.g. homm5-android"
                  onChange={(v) => set(newWsIdAtom, v)}
                />
                <Input
                  label="Directory Path (under configured root)"
                  value={read(newWsPathAtom)}
                  placeholder="D:\\workspaces\\example"
                  onChange={(v) => set(newWsPathAtom, v)}
                />
                <Switch
                  label="Allow Build / Script Execution"
                  checked={read(newWsExecAtom)}
                  onChange={(v) => set(newWsExecAtom, v)}
                />
                <Button
                  size="sm"
                  tone="accent"
                  icon="add"
                  onPress={() => {
                    const workspaceId = read(newWsIdAtom).trim()
                    const dirPath = read(newWsPathAtom).trim()
                    const allowExec = read(newWsExecAtom)
                    if (!workspaceId || !dirPath) {
                      set(noticeAtom, { tone: 'warning', text: 'Workspace ID and path are required' })
                      return
                    }
                    void plugin
                      .request('gww.workspaceAdd', { workspaceId, path: dirPath, allowExec })
                      .then((res) => {
                        set(snapshotAtom, res.snapshot)
                        set(noticeAtom, { tone: res.ok ? 'success' : 'danger', text: res.message })
                        if (res.ok) {
                          set(newWsIdAtom, '')
                          set(newWsPathAtom, '')
                        }
                      })
                  }}
                >
                  Authorize & Register
                </Button>
              </Stack>
            </Card>
          </Stack>
        </Tab>

        <Tab value="telemetry" label="Telemetry" icon="gauge">
          <Stack gap="sm">
            {t ? (
              <>
                <Card title="Slack WSS & Worker Telemetry">
                  <Stack gap="sm">
                    <KeyValue
                      items={[
                        { label: 'Slack Primary', value: t.slack_connected ? `Connected (${t.slack_team ?? 'workspace'}, bot=${t.slack_bot_user_id ?? '-'})` : `${t.slack_lifecycle ?? 'disconnected'}${t.slack_error ? ` — ${t.slack_error}` : ''}`, tone: t.slack_connected ? 'success' : 'warning' },
                        { label: 'WSS Downlink / Reconnects', value: `${t.slack_last_downlink_ms !== null ? `${t.slack_last_downlink_ms} ms` : '--'} / ${t.slack_ws_reconnects}` },
                        { label: 'GitHub Standby', value: t.github_enabled ? `${t.repository} (${t.poll_tier.toUpperCase()})` : `${t.repository} (Standby - polling off)`, code: true },
                        { label: 'ETag 304 Rate', value: `${t.poll_304_count}/${t.poll_total} (${hit304Pct})` },
                        { label: 'Active Requests / Outbox', value: `${t.active_requests_count} running / ${t.outbox_pending} outbox` },
                      ]}
                    />
                    <Separator />
                    <Progress
                      label={`GitHub Primary Quota (${t.github_rate_remaining ?? '--'} / ${t.github_rate_limit ?? 5000})`}
                      value={ratePct}
                    />
                    <Progress
                      label={`Hourly Content Write Budget (${t.write_count_1h} / ${t.write_budget_cap_1h}, warn ${t.write_budget_warn_1h})`}
                      value={writePct}
                    />
                  </Stack>
                </Card>

                <Card title="Recent Worker Logs">
                  {snap.logs.length === 0 ? (
                    <Text size="sm" muted>
                      No live log lines captured yet.
                    </Text>
                  ) : (
                    <CodeView
                      code={snap.logs
                        .slice(-25)
                        .map((l) => `[${new Date(l.ts).toISOString().slice(11, 19)}] [${l.level.toUpperCase()}] ${l.message}`)
                        .join('\n')}
                      language="text"
                      maxHeight="sm"
                      wrap
                    />
                  )}
                </Card>
              </>
            ) : (
              <EmptyState title="Telemetry unavailable" description="Start GWW Core to view live metrics." icon="gauge" />
            )}
          </Stack>
        </Tab>
      </Tabs>
    </Stack>
  )
}
