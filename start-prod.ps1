<#
.SYNOPSIS
  BrotherEye in production mode: optimised build, Secure/__Host- cookies, HSTS,
  admin approval for new accounts, a separate production database.

.DESCRIPTION
  Network exposure, by default: none. Everything (database, AI server, API and
  the HTTPS gateway) listens on 127.0.0.1, so only this computer can open
  https://localhost:8443.

  -Lan publishes the HTTPS gateway - and nothing else - to the network on port
  443, so operators can use the dashboard from other machines. The certificate
  must then name the address they type: run ops\new-certs.ps1 -Force -Names <ip-or-name>,
  trust certs\ca.crt on those machines, and (as Administrator) lock the rest down
  with ops\firewall.ps1 -AllowGatewayFromLan.

.PARAMETER Lan    Listen on all interfaces (port 443 unless -Port is given).
.PARAMETER Port   Gateway port (default 8443, or 443 with -Lan).
.PARAMETER Build  Force a fresh `next build` (otherwise only when none exists).
#>
param(
    [switch]$Lan,
    [int]$Port = 0,
    [switch]$Build
)
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
. (Join-Path $PSScriptRoot "ops\common.ps1")
$frontendDir = Join-Path $PSScriptRoot "frontend"
$backendDir  = Join-Path $frontendDir "backend"

Write-Host ""
Write-Host "==== BrotherEye - production ====" -ForegroundColor Cyan
Write-Host ""

Initialize-BrotherEyeSecrets
Import-BrotherEyeSecrets
Assert-BrotherEyeCerts

# ---------------------------------------------------------------------------
# Environment (inherited by every process started below)
# ---------------------------------------------------------------------------
$env:NODE_ENV = "production"
$env:COOKIE_SECURE = "true"
$env:ENABLE_HSTS = "true"
$env:REGISTRATION_REQUIRES_APPROVAL = "true"
$env:HOST = "127.0.0.1"
$env:AI_SERVER_URL = "http://127.0.0.1:5000"
$env:NEXT_TELEMETRY_DISABLED = "1"
$env:GATEWAY_HOST = if ($Lan) { "0.0.0.0" } else { "127.0.0.1" }
$env:GATEWAY_PORT = if ($Port -gt 0) { "$Port" } elseif ($Lan) { "443" } else { "8443" }

$env:DB_HOST = "127.0.0.1"
$env:DB_PORT = "5433"
$env:DB_USER = "brothereye"
$env:DB_NAME = "factory_manager"
$env:DB_PASSWORD = $env:PROD_DB_PASSWORD
$env:PG_DSN = "postgresql://brothereye:$($env:PROD_DB_PASSWORD)@127.0.0.1:5433/factory_manager"

# ---------------------------------------------------------------------------
# Database
# ---------------------------------------------------------------------------
if (-not (Test-Docker)) { throw "Docker is not running - start Docker Desktop first." }
Write-Host "[db] Starting production database (127.0.0.1:5433)..." -ForegroundColor Yellow
Invoke-Native { docker compose -f (Join-Path $PSScriptRoot "prod\docker-compose.yml") up -d --wait } | Write-Host
if ($LASTEXITCODE -ne 0) { throw "Database did not become healthy." }
Invoke-Native { node (Join-Path $frontendDir "scripts/run-migrations.js") } | Write-Host
if ($LASTEXITCODE -ne 0) { throw "Migrations failed." }

# ---------------------------------------------------------------------------
# Build
# ---------------------------------------------------------------------------
foreach ($dir in @($frontendDir, $backendDir)) {
    if (-not (Test-Path (Join-Path $dir "node_modules"))) {
        Push-Location $dir; Invoke-Native { npm ci } | Write-Host; $code = $LASTEXITCODE; Pop-Location
        if ($code -ne 0) { throw "npm ci failed in $dir" }
    }
}
if ($Build -or -not (Test-Path (Join-Path $frontendDir ".next\BUILD_ID"))) {
    Write-Host "[web] Building the dashboard..." -ForegroundColor Yellow
    Push-Location $frontendDir; Invoke-Native { npm run build } | Write-Host; $code = $LASTEXITCODE; Pop-Location
    if ($code -ne 0) { throw "next build failed" }
}

# ---------------------------------------------------------------------------
# Services
# ---------------------------------------------------------------------------
$ai = Start-Process -FilePath "$PSScriptRoot\.venv\Scripts\python.exe" `
    -ArgumentList "`"$PSScriptRoot\AI\server.py`"" -NoNewWindow -PassThru
$api = Start-Process -FilePath "node" -ArgumentList "server.js" -WorkingDirectory $backendDir -NoNewWindow -PassThru
$gw = Start-Process -FilePath "node" -ArgumentList "server.mjs" -WorkingDirectory $frontendDir -NoNewWindow -PassThru

$where = if ($Lan) { "https://<this-machine>:$($env:GATEWAY_PORT)  (LAN)" } else { "https://localhost:$($env:GATEWAY_PORT)  (this computer only)" }
Write-Host ""
Write-Host "BrotherEye is running: $where   (Ctrl+C to stop)" -ForegroundColor Green
if ($Lan) {
    Write-Host "Only the gateway is published. Lock the rest down as Administrator: ops\firewall.ps1 -AllowGatewayFromLan -GatewayPort $($env:GATEWAY_PORT)" -ForegroundColor DarkGray
}
Write-Host ""

try {
    while (-not $api.HasExited -and -not $gw.HasExited) {
        if ($ai.HasExited -and -not $aiWarned) { Write-Host "[ai] The AI server stopped (exit code $($ai.ExitCode))." -ForegroundColor Red; $aiWarned = $true }
        Start-Sleep -Seconds 1
    }
} finally {
    Write-Host "Stopping AI server, API and gateway (the database keeps running: docker compose -f prod\docker-compose.yml stop)" -ForegroundColor Gray
    foreach ($p in @($ai, $api, $gw)) {
        if ($p -and -not $p.HasExited) { taskkill /PID $p.Id /T /F 2>$null | Out-Null }
    }
}
