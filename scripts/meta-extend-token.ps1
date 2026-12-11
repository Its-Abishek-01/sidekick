# Turn the short Meta user token in META_ADS_TOKEN into a ~60 day token (read-only use).
# Run in YOUR PowerShell:  powershell -ExecutionPolicy Bypass -File D:\dev_abishek\sidekick\scripts\meta-extend-token.ps1
# The app secret is typed into a hidden prompt, used once, never printed or saved.
# The new token replaces META_ADS_TOKEN (user environment variable). Nothing is printed except the expiry.
param([string]$AppId = $env:META_APP_ID, [string]$Version = 'v27.0')

if (-not $AppId) { $AppId = Read-Host 'App ID (Meta app dashboard, not secret)' }
$short = [Environment]::GetEnvironmentVariable('META_ADS_TOKEN', 'User')
if (-not $short) { Write-Host 'META_ADS_TOKEN is not set.'; exit 1 }

$sec = Read-Host 'Paste the APP SECRET (hidden, from App settings > Basic > App secret > Show)' -AsSecureString
$secret = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
if (-not $secret) { Write-Host 'No secret entered.'; exit 1 }

try {
  $u = "https://graph.facebook.com/$Version/oauth/access_token?grant_type=fb_exchange_token&client_id=$AppId&client_secret=$([uri]::EscapeDataString($secret))&fb_exchange_token=$([uri]::EscapeDataString($short))"
  $r = Invoke-RestMethod -Uri $u -Method Get
} catch {
  $msg = $_.ErrorDetails.Message
  if (-not $msg) { $msg = $_.Exception.Message }
  $msg = $msg.Replace($secret, '[secret]').Replace($short, '[token]')
  Write-Host "Meta refused: $msg"
  exit 1
} finally { $secret = $null }

if (-not $r.access_token) { Write-Host 'No token returned.'; exit 1 }
[Environment]::SetEnvironmentVariable('META_ADS_TOKEN', $r.access_token, 'User')

$d = Invoke-RestMethod -Uri "https://graph.facebook.com/$Version/debug_token?input_token=$([uri]::EscapeDataString($r.access_token))&access_token=$([uri]::EscapeDataString($r.access_token))"
$exp = $d.data.expires_at
if ($exp -eq 0) { Write-Host 'New token stored. It does not expire (data access limits still apply).' }
else { Write-Host ('New token stored. Expires: ' + [DateTimeOffset]::FromUnixTimeSeconds($exp).ToLocalTime().ToString('dd MMM yyyy HH:mm')) }
Write-Host 'Open a NEW terminal window before using it.'
