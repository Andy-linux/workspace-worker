param(
  [Parameter(Mandatory=$true, Position=0)]
  [ValidateSet('status','pause','resume','kill','workspaces','channels','approve-workspace','deny-workspace','approve-channel','deny-channel')]
  [string]$Command,
  [Parameter(Position=1)][string]$Target,
  [string]$ConfigPath
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not $ConfigPath) { $ConfigPath = if ($env:GWW_CONFIG) { $env:GWW_CONFIG } else { Join-Path $root 'config.toml' } }
$ConfigPath = (Resolve-Path -LiteralPath $ConfigPath).Path
Push-Location $root
try {
  $metadata = & node (Join-Path $PSScriptRoot 'control-config.mjs') $ConfigPath
  if ($LASTEXITCODE -ne 0) { throw 'Cannot load GWW config' }
  $cfg = $metadata | ConvertFrom-Json
  if ($cfg.host -notin @('127.0.0.1','localhost','::1')) { throw 'gww-ctl requires a loopback control endpoint' }
  $hostPart = if ($cfg.host -eq '::1') { '[::1]' } else { $cfg.host }
  $base = 'http://{0}:{1}' -f $hostPart,$cfg.port
  $state = if ([IO.Path]::IsPathRooted($cfg.state)) { $cfg.state } else { Join-Path $root $cfg.state }
  $token = [IO.File]::ReadAllText((Join-Path $state '.local-token')).Trim()
  if ($token.Length -lt 32) { throw 'Invalid local control token' }
  $headers = @{ Authorization = "Bearer $token" }
  function Get-State { Invoke-RestMethod -Uri "$base/api/state" -Headers $headers -TimeoutSec 10 }
  function Send-Control($route,$body) {
    Invoke-RestMethod -Method Post -Uri "$base$route" -Headers $headers -ContentType 'application/json' -Body ($body | ConvertTo-Json -Compress) -TimeoutSec 60
  }
  switch ($Command) {
    'status' { $result = (Get-State).telemetry }
    'workspaces' { $s = Get-State; $result = @{workspaces=$s.workspaces;pending=$s.pending_workspaces} }
    'channels' { $s = Get-State; $result = @{channels=$s.slack_channels;pending=$s.pending_channels} }
    'pause' { $result = Send-Control '/api/control/pause' @{} }
    'resume' { $result = Send-Control '/api/control/resume' @{} }
    'kill' { $body = @{}; if ($Target) { $body.request_id=$Target }; $result=Send-Control '/api/control/kill' $body }
    default {
      $id = 0
      if (-not [int]::TryParse($Target,[ref]$id) -or $id -lt 1) { throw 'A positive pending request ID is required' }
      $route = if ($Command.EndsWith('-workspace')) { '/api/workspaces/resolve-pending' } else { '/api/slack/channels/resolve-pending' }
      $result = Send-Control $route @{id=$id;approve=$Command.StartsWith('approve-')}
    }
  }
  $result | ConvertTo-Json -Depth 12
} finally {
  Remove-Variable token,headers -ErrorAction SilentlyContinue
  Pop-Location
}
