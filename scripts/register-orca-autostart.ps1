# Register or remove the Windows Logon Scheduled Task that opens Orca + GWW Core terminal + GWW Console panel.
param(
  [string]$TaskName = "GWW-Orca-Workspace",
  [switch]$Uninstall
)

if ($Uninstall) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  Write-Output "Removed Scheduled Task: $TaskName"
  exit 0
}

$action = New-ScheduledTaskAction `
  -Execute "powershell.exe" `
  -Argument ('-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + (Join-Path $PSScriptRoot 'autostart-orca-gww.ps1') + '"') `
  -WorkingDirectory (Split-Path -Parent $PSScriptRoot)

# Fire 35 seconds after logon (5s after KohakuTerrarium MCP Serve's 30s logon trigger)
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$trigger.Delay = "PT35S"

$principal = New-ScheduledTaskPrincipal `
  -UserId $env:USERNAME `
  -LogonType Interactive `
  -RunLevel Limited

$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 5) `
  -StartWhenAvailable

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $action `
  -Trigger $trigger `
  -Principal $principal `
  -Settings $settings `
  -Description "Auto-launch Orca with persistent GWW Core terminal and GWW Console plugin panel at Windows logon." `
  -Force | Out-Null

$t = Get-ScheduledTask -TaskName $TaskName
[PSCustomObject]@{
  TaskName = $t.TaskName
  State = $t.State
  LogonType = $t.Principal.LogonType
  RunLevel = $t.Principal.RunLevel
  TriggerDelay = $t.Triggers[0].Delay
  Execute = $t.Actions[0].Execute
  Arguments = $t.Actions[0].Arguments
} | Format-List
