import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { GwwRequestDetailView, GwwSnapshot } from './protocol'

const mockSnap: GwwSnapshot = {
  online: true,
  error: null,
  telemetry: {
    worker_name: 'worker-fixture',
    repository: 'example-owner/example-repo',
    repository_id: 123456789,
    github_enabled: false,
    slack_enabled: true,
    slack_connected: true,
    slack_lifecycle: 'connected',
    slack_bot_user_id: 'U0BOT',
    slack_team: 'worker-fixture',
    slack_ws_reconnects: 0,
    slack_last_event_at: Date.now(),
    slack_last_downlink_ms: 85,
    slack_error: null,
    paused: false,
    running_request_id: null,
    running_started_at: null,
    active_requests_count: 0,
    poll_tier: 'hot',
    effective_interval_ms: 2000,
    last_poll_at: Date.now(),
    next_poll_at: Date.now() + 2000,
    poll_total: 10,
    poll_304_count: 8,
    github_rate_remaining: 4998,
    github_rate_limit: 5000,
    github_rate_reset_at: Date.now() + 3600_000,
    github_backoff_until: null,
    write_count_1m: 1,
    write_count_1h: 5,
    write_budget_warn_1h: 250,
    write_budget_cap_1h: 300,
    outbox_pending: 0,
    active_threads: 1,
    requests_total: 1
  },
  requests: [
    {
      request_id: 'req-001',
      session_id: 'lunarium-dev',
      issue_number: 1,
      comment_id: 10,
      status: 'reported',
      side_effect_class: 'readonly',
      steps_count: 2,
      duration_ms: 120,
      created_at: Date.now() - 5000,
      finished_at: Date.now() - 4880,
      summary_text: 'Inspect lunarium workspace',
      error_text: null
    }
  ],
  workspaces: [
    {
      workspace_id: 'project-1',
      path: 'D:\\workspaces\\project-1',
      mode: 'readwrite',
      allow_exec: true,
      authorized_by: 'config',
      created_at: Date.now() - 10000
    }
  ],
  pending_workspaces: [],
  slack_channels: [],
  threads: [],
  logs: [{ level: 'info', ts: Date.now(), message: 'Worker started' }]
}

const mockDetail: GwwRequestDetailView = {
  request_id: 'req-001',
  session_id: 'lunarium-dev',
  issue_number: 1,
  status: 'reported',
  side_effect_class: 'readonly',
  duration_ms: 120,
  context_markdown: 'Check **project-1**',
  response_markdown: '### ✅ SUCCEEDED',
  request_json_preview: '{"protocol":"gww/1.2"}',
  steps: [
    {
      id: 's1',
      op: 'workspace.status',
      workspace: 'project-1',
      status: 'succeeded',
      duration_ms: 50,
      output_preview: '{"exists":true}',
      truncated: false
    }
  ],
  blobs: [],
  error_text: null
}

test('renders live GWW snapshot, Markdown details, and handles pause control', async () => {
  let paused = false
  const host = mockHost({
    requests: {
      'gww.state': () => ({ ...mockSnap, telemetry: { ...mockSnap.telemetry!, paused } }),
      'gww.requestDetail': () => mockDetail,
      'gww.control': ({ action }) => {
        if (action === 'pause') paused = true
        if (action === 'resume') paused = false
        return {
          ok: true,
          message: `Executed ${action}`,
          snapshot: { ...mockSnap, telemetry: { ...mockSnap.telemetry!, paused } }
        }
      }
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Online' }))

  await view.press({ text: 'Pause' })
  assert.ok(view.find({ text: 'Paused' }))

  await view.press({ text: 'Resume' })
  assert.ok(view.find({ text: 'Online' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
