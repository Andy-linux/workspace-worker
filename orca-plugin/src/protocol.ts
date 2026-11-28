export type PollTier = 'hot' | 'active' | 'warm' | 'idle'
export type SlackLifecycleState =
  | 'disabled'
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnecting'

export type GwwTelemetryView = {
  worker_name: string
  repository: string
  repository_id: number
  github_enabled: boolean
  slack_enabled: boolean
  slack_connected: boolean
  slack_lifecycle?: SlackLifecycleState
  slack_bot_user_id: string | null
  slack_team: string | null
  slack_ws_reconnects: number
  slack_last_event_at: number | null
  slack_last_downlink_ms: number | null
  slack_error: string | null
  paused: boolean
  running_request_id: string | null
  running_started_at: number | null
  active_requests_count: number
  poll_tier: PollTier
  effective_interval_ms: number
  last_poll_at: number | null
  next_poll_at: number | null
  poll_total: number
  poll_304_count: number
  github_rate_remaining: number | null
  github_rate_limit: number | null
  github_rate_reset_at: number | null
  github_backoff_until: number | null
  write_count_1m: number
  write_count_1h: number
  write_budget_warn_1h: number
  write_budget_cap_1h: number
  outbox_pending: number
  active_threads: number
  requests_total: number
}

export type GwwSlackChannelItem = {
  channel_id: string
  name: string
  workspace: string
  updated_at: number
}

export type GwwRequestItem = {
  request_id: string
  session_id: string
  transport?: 'slack' | 'github'
  channel_id?: string | null
  channel_name?: string | null
  thread_ts?: string | null
  issue_number: number
  comment_id: number | null
  status: string
  side_effect_class: 'readonly' | 'mutating'
  steps_count: number
  duration_ms: number | null
  created_at: number
  finished_at: number | null
  summary_text: string
  error_text: string | null
}

export type GwwWorkspaceItem = {
  workspace_id: string
  path: string
  mode: 'readwrite' | 'readonly'
  allow_exec: boolean
  authorized_by: string
  created_at: number
}

export type GwwPendingWorkspaceItem = {
  id: number
  workspace_id: string
  path: string
  requested_by_request_id: string
  status: 'pending' | 'approved' | 'denied'
  created_at: number
}

export type GwwPendingChannelBindItem = {
  id: number
  channel_id: string
  name: string
  workspace: string
  requested_by_request_id: string
  status: 'pending' | 'approved' | 'denied'
  created_at: number
}

export type GwwThreadItem = {
  issue_number: number
  session_id: string
  seq: number
  state: string
  turn_count: number
  total_chars: number
  updated_at: number
}

export type GwwLogLine = {
  level: 'info' | 'warn' | 'error'
  ts: number
  message: string
}

export type GwwSnapshot = {
  online: boolean
  error: string | null
  telemetry: GwwTelemetryView | null
  requests: GwwRequestItem[]
  workspaces: GwwWorkspaceItem[]
  pending_workspaces: GwwPendingWorkspaceItem[]
  slack_channels: GwwSlackChannelItem[]
  pending_channels?: GwwPendingChannelBindItem[]
  threads: GwwThreadItem[]
  logs: GwwLogLine[]
}

export type GwwBlobView = {
  blob_id: string
  step_id: string
  mime_type: string
  encoding: string
  size_bytes: number
  sha256: string
  file_path: string
  width?: number
  height?: number
}

export type GwwStepDetailView = {
  id: string
  op: string
  workspace?: string
  status: string
  duration_ms: number
  exit_code?: number | null
  output_preview: string
  truncated: boolean
  blob_id?: string
  job_id?: string
  error?: string
}

export type GwwRequestDetailView = {
  request_id: string
  session_id: string
  issue_number: number
  status: string
  side_effect_class: string
  duration_ms: number | null
  context_markdown: string
  response_markdown: string
  request_json_preview: string
  steps: GwwStepDetailView[]
  blobs: GwwBlobView[]
  error_text: string | null
}

export type GwwBlobSliceView = {
  blob_id: string
  mime_type: string
  encoding: string
  size_bytes: number
  file_path: string
  offset_line?: number
  total_lines?: number
  has_more?: boolean
  content?: string
}

declare module 'orca' {
  interface PluginRequests {
    'gww.state': { output: GwwSnapshot }
    'gww.requestDetail': { input: { requestId: string }; output: GwwRequestDetailView | null }
    'gww.blobSlice': { input: { blobId: string; offsetLine?: number }; output: GwwBlobSliceView | null }
    'gww.control': {
      input: { action: 'pause' | 'resume' | 'poll-now' | 'kill' | 'start-core' | 'refresh' | 'slack-reconnect' }
      output: { ok: boolean; message: string; snapshot: GwwSnapshot }
    }
    'gww.workspaceAdd': {
      input: { workspaceId: string; path: string; allowExec: boolean }
      output: { ok: boolean; message: string; snapshot: GwwSnapshot }
    }
    'gww.workspaceRemove': {
      input: { workspaceId: string }
      output: { ok: boolean; message: string; snapshot: GwwSnapshot }
    }
    'gww.workspaceResolvePending': {
      input: { id: number; approve: boolean }
      output: { ok: boolean; message: string; snapshot: GwwSnapshot }
    }
    'gww.slackChannelBind': {
      input: { channelId: string; name: string; workspace: string }
      output: { ok: boolean; message: string; snapshot: GwwSnapshot }
    }
    'gww.slackChannelRemove': {
      input: { channelId: string }
      output: { ok: boolean; message: string; snapshot: GwwSnapshot }
    }
    'gww.slackChannelResolvePending': {
      input: { id: number; approve: boolean }
      output: { ok: boolean; message: string; snapshot: GwwSnapshot }
    }
    'gww.openFile': {
      input: { filePath: string }
      output: { ok: boolean; message: string }
    }
  }
  interface PluginPanelEvents {
    'gww.snapshot': GwwSnapshot
  }
}
