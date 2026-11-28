# Save Slack App-Level Token (xapp-...) and Bot User OAuth Token (xoxb-...) encrypted via Windows DPAPI.
param(
  [string]$StateDir = (Join-Path (Split-Path -Parent $PSScriptRoot) 'state')
)
Add-Type -AssemblyName System.Security
New-Item -ItemType Directory -Force -Path $StateDir | Out-Null
$outPath = Join-Path $StateDir ".slack.dpapi"

$existing = @{ app_token = ""; bot_token = "" }
if (Test-Path $outPath) {
  try {
    $b = [Convert]::FromBase64String((Get-Content -Raw -Path $outPath).Trim())
    $raw = [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($b, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser))
    $parsed = $raw | ConvertFrom-Json
    if ($parsed.app_token) { $existing.app_token = [string]$parsed.app_token }
    if ($parsed.bot_token) { $existing.bot_token = [string]$parsed.bot_token }
  } catch {}
}

function Read-SecretLine([string]$prompt) {
  $sec = Read-Host -Prompt $prompt -AsSecureString
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr).Trim() }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

$appPrompt = if ($existing.app_token) { "Paste Slack App-Level Token xapp-... (Enter to keep existing)" } else { "Paste Slack App-Level Token (xapp-...)" }
$botPrompt = if ($existing.bot_token) { "Paste Slack Bot User OAuth Token xoxb-... (Enter to keep existing)" } else { "Paste Slack Bot User OAuth Token (xoxb-...)" }

$appIn = Read-SecretLine $appPrompt
$botIn = Read-SecretLine $botPrompt
if ($appIn) { $existing.app_token = $appIn }
if ($botIn) { $existing.bot_token = $botIn }

$json = ($existing | ConvertTo-Json -Compress)
$bytes = [Text.Encoding]::UTF8.GetBytes($json)
$enc = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[IO.File]::WriteAllText($outPath, [Convert]::ToBase64String($enc), [Text.Encoding]::ASCII)
Write-Output "Saved DPAPI-encrypted Slack tokens to $outPath (app_token=$([bool]$existing.app_token), bot_token=$([bool]$existing.bot_token))"
