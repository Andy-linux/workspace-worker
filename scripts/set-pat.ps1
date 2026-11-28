# Save a dedicated Fine-grained GitHub PAT encrypted with Windows DPAPI (CurrentUser scope).
# Recommended PAT permissions: ONLY the configured private repository -> Metadata: Read, Issues: Read & write.
param(
  [string]$StateDir = (Join-Path (Split-Path -Parent $PSScriptRoot) 'state')
)
Add-Type -AssemblyName System.Security
New-Item -ItemType Directory -Force -Path $StateDir | Out-Null
$sec = Read-Host -Prompt "Paste Fine-grained GitHub PAT (input hidden)" -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
try {
  $plain = [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr).Trim()
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
}
if (-not $plain) { throw "Empty token aborted." }
$bytes = [Text.Encoding]::UTF8.GetBytes($plain)
$enc = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
$outPath = Join-Path $StateDir ".gh-pat.dpapi"
[IO.File]::WriteAllText($outPath, [Convert]::ToBase64String($enc), [Text.Encoding]::ASCII)
Write-Output "Saved DPAPI-encrypted PAT to $outPath"
