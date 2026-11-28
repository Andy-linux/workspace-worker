import { defineCheck } from 'orca/testing'

const activeSnapshot = {
  online: true,
  error: null,
  telemetry: {
    worker_name: 'worker-fixture',
    repository: 'example-owner/example-repo',
    repository_id: 123456789,
    github_enabled: false,
    slack_enabled: true,
    slack_connected: true,
    slack_lifecycle: 'connected' as const,
    slack_bot_user_id: 'U0BOT',
    slack_team: 'worker-fixture',
    slack_ws_reconnects: 0,
    slack_last_event_at: 1795724395000,
    slack_last_downlink_ms: 92,
    slack_error: null,
    paused: false,
    running_request_id: null,
    running_started_at: null,
    active_requests_count: 0,
    poll_tier: 'hot',
    effective_interval_ms: 2000,
    last_poll_at: 1795724400000,
    next_poll_at: 1795724402000,
    poll_total: 42,
    poll_304_count: 38,
    github_rate_remaining: 4994,
    github_rate_limit: 5000,
    github_rate_reset_at: 1795728000000,
    github_backoff_until: null,
    write_count_1m: 1,
    write_count_1h: 12,
    write_budget_warn_1h: 250,
    write_budget_cap_1h: 300,
    outbox_pending: 0,
    active_threads: 1,
    requests_total: 1
  },
  requests: [
    {
      request_id: 'req-demo-001',
      session_id: 'lunarium-dev',
      issue_number: 1,
      comment_id: 1001,
      status: 'reported',
      side_effect_class: 'readonly',
      steps_count: 3,
      duration_ms: 184,
      created_at: 1795724395000,
      finished_at: 1795724395184,
      summary_text: 'Check workspace status, git log, and adb devices',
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
      created_at: 1795724000000
    },
    {
      workspace_id: 'nai',
      path: 'D:\\workspaces\\project-2',
      mode: 'readwrite',
      allow_exec: true,
      authorized_by: 'config',
      created_at: 1795724000000
    }
  ],
  pending_workspaces: [],
  slack_channels: [
    { channel_id: 'C0000000004', name: '#ws-example-4', workspace: '*', updated_at: 1795724000000 }
  ],
  threads: [
    {
      issue_number: 1,
      session_id: 'lunarium-dev',
      seq: 1,
      state: 'open',
      turn_count: 1,
      total_chars: 1420,
      updated_at: 1795724395184
    }
  ],
  logs: [
    { level: 'info', ts: 1795724395000, message: 'Verified private repository example-owner/example-repo' }
  ]
}

const activeDetails = {
  'req-demo-001': {
    request_id: 'req-demo-001',
    session_id: 'lunarium-dev',
    issue_number: 1,
    status: 'reported',
    side_effect_class: 'readonly',
    duration_ms: 184,
    context_markdown: 'Check **project-1** workspace status and connected ADB devices.',
    response_markdown: '### ✅ SUCCEEDED · `req-demo-001` (184 ms)\n\n- 3/3 steps succeeded',
    request_json_preview: '{"protocol":"gww/1.2","steps":[]}',
    steps: [
      {
        id: 's1',
        op: 'workspace.status',
        workspace: 'project-1',
        status: 'succeeded',
        duration_ms: 42,
        output_preview: '{"exists": true, "git_branch": "main"}',
        truncated: false
      }
    ],
    blobs: [],
    error_text: null
  }
}

export default defineCheck({
  offline: {
    storage: {
      __checkSnapshot: {
        online: false,
        error: 'GWW Core is stopped (preview scenario)',
        telemetry: null,
        requests: [],
        workspaces: [],
        pending_workspaces: [],
        slack_channels: [],
        threads: [],
        logs: []
      }
    }
  },
  active: {
    storage: {
      __checkSnapshot: activeSnapshot,
      __checkDetails: activeDetails
    }
  }
})
