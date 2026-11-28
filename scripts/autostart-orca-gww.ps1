# Idempotent logon & desktop bootstrap for GWW Core (in Orca terminal) + Orca GWW Console side panel.
param(
  [int]$OrcaWaitSeconds = 60
)

$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
$orca = $(if ($env:ORCA_CLI) { $env:ORCA_CLI } else { Join-Path $env:LOCALAPPDATA 'Programs\orca\resources\bin\orca.exe' })
$logDir = Join-Path $root 'logs'
$logFile = Join-Path $logDir 'autostart.log'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

function Write-Log([string]$msg) {
  $line = "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $msg"
  [IO.File]::AppendAllText($logFile, "$line`r`n", [Text.UTF8Encoding]::new($false))
}

function Test-CoreHealth {
  try {
    $h = Invoke-RestMethod -Uri 'http://127.0.0.1:8788/health' -TimeoutSec 2
    return [bool]$h.ok
  } catch {
    return $false
  }
}

Write-Log "=== GWW Orca autostart begin ==="


# 2. Ensure Core build exists
$entry = Join-Path $root 'dist\core\index.js'
if (-not (Test-Path $entry)) {
  Write-Log "dist\core\index.js missing; running tsc build..."
  Push-Location $root
  $buildOut = & (Join-Path $root 'node_modules\.bin\tsc.cmd') 2>&1
  Write-Log ("tsc output: " + ($buildOut -join ' '))
  Pop-Location
}

# 3. Launch Orca desktop app and wait until runtime & worktrees are reachable
$openLines = & $orca open 2>&1
Write-Log ("orca open: " + (($openLines | Select-Object -First 3) -join ' | '))

$worktreePath = $null
$orcaDeadline = (Get-Date).AddSeconds($OrcaWaitSeconds)
while ((Get-Date) -lt $orcaDeadline) {
  try {
    $raw = & $orca worktree list --json 2>$null | ConvertFrom-Json
    if ($raw.ok -and $raw.result.worktrees.Count -gt 0) {
      $preferred = $raw.result.worktrees | Where-Object { $_.path -eq $root } | Select-Object -First 1
      if ($preferred) {
        $worktreePath = $preferred.path
      } else {
        $worktreePath = $raw.result.worktrees[0].path
      }
      break
    }
  } catch {}
  Start-Sleep -Seconds 3
}

if (-not $worktreePath) {
  Write-Log "ERROR: Timed out waiting for Orca worktree readiness."
  exit 1
}
Write-Log "Orca ready; target worktree=$worktreePath"

# 4. Start GWW Core inside a visible Orca terminal tab (idempotent: checks both /health and node.exe)
$existing = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
  $_.CommandLine -match 'dist[\\/]core[\\/]index\.js'
})
$alreadyHealthy = Test-CoreHealth
if ($alreadyHealthy -or $existing.Count -gt 0) {
  Write-Log ("GWW Core already running (healthy=$alreadyHealthy, PIDs=" + ($existing.ProcessId -join ',') + "); skipping duplicate terminal launch.")
} else {
  Write-Log "Creating visible Orca terminal tab 'GWW Core' with auto-restart supervisor..."
  $termOut = & $orca terminal create --worktree ("path:" + $worktreePath) --title "GWW Core" --shell cmd.exe --command (Join-Path $PSScriptRoot 'core-supervisor.cmd') --focus --json 2>&1
  Write-Log ("terminal create result: " + ($termOut -join ' '))

  $coreHealthy = $false
  $coreDeadline = (Get-Date).AddSeconds(15)
  while ((Get-Date) -lt $coreDeadline) {
    if (Test-CoreHealth) { $coreHealthy = $true; break }
    Start-Sleep -Seconds 1
  }
  Write-Log "GWW Core /health ready=$coreHealthy"
}

# 5. Open GWW Console sidebar panel in Orca (retry a few times while plugin finishes activating)
$panelOpened = $false
for ($i = 1; $i -le 5; $i++) {
  try {
    $openOut = & $orca plugin open local.gww-console --panel gww-console --json 2>&1
    $parsed = $openOut | ConvertFrom-Json -ErrorAction Stop
    if ($parsed.ok) {
      $panelOpened = $true
      break
    }
  } catch {}
  Start-Sleep -Seconds 2
}
Write-Log "Orca GWW Console panel opened=$panelOpened"
Write-Log "=== GWW Orca autostart complete ==="
