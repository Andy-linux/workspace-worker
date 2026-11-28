# Optional: Register GWW Core as a current-user logon background task (Windows Task Scheduler).
param(
  [string]$TaskName = "GWW-Core-Worker"
)
$action = New-ScheduledTaskAction -Execute "node.exe" -Argument ('"' + (Join-Path (Split-Path -Parent $PSScriptRoot) "dist\core\index.js") + '"') -WorkingDirectory (Split-Path -Parent $PSScriptRoot)
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Description "GitHub Workspace Worker (GWW v1.2) Core Daemon" -Force
Write-Output "Registered Task Scheduler job: $TaskName"
