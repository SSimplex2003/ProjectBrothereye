# start-all.ps1 - BrotherEye for development (hot reload).
#
#   https://localhost:8443  <- the only port; open this in the browser
#
# What it does:
#   1. Creates .secrets\brothereye.env (AUTH_SECRET, AI_SERVER_TOKEN) and the
#      local CA + TLS certificate (certs\) on first run.
#   2. Starts Postgres in Docker, published on 127.0.0.1 only, and migrates it.
#   3. Starts the AI server (127.0.0.1:5000, token required), the API
#      (127.0.0.1:3001) and the HTTPS gateway with Next.js in dev mode.
# Nothing listens on a network interface other than loopback. For a production
# run (optimised build, HSTS, approval for new accounts, optional LAN access)
# use start-prod.ps1.
# Ctrl+C stops everything started here (the database container keeps running).

$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
. (Join-Path $PSScriptRoot "ops\common.ps1")
$frontendDir = Join-Path $PSScriptRoot "frontend"
$backendDir  = Join-Path $frontendDir "backend"

Write-Host ""
Write-Host "==== BrotherEye - development ====" -ForegroundColor Cyan
Write-Host ""

Initialize-BrotherEyeSecrets
Import-BrotherEyeSecrets
Assert-BrotherEyeCerts

# ---------------------------------------------------------------------------
# Database (factory-manager-db, Postgres 17) - loopback only
# ---------------------------------------------------------------------------
$containerName = "factory-manager-db"
$env:DB_HOST = "127.0.0.1"
$env:DB_PORT = "5432"
$env:DB_USER = "postgres"
$env:DB_NAME = "factory_manager"
if (-not $env:DB_PASSWORD) { $env:DB_PASSWORD = "mysecretpassword" } # dev only, never reachable off this machine
$env:PG_DSN = "postgresql://$($env:DB_USER):$($env:DB_PASSWORD)@127.0.0.1:$($env:DB_PORT)/$($env:DB_NAME)"

$dockerAvailable = Test-Docker

if (-not $dockerAvailable) {
    Write-Host "[db] Docker is not running - make sure Postgres is reachable at 127.0.0.1:$($env:DB_PORT)." -ForegroundColor Yellow
} else {
    $exists  = docker ps -a --format "{{.Names}}" | Where-Object { $_ -eq $containerName }
    $running = docker ps      --format "{{.Names}}" | Where-Object { $_ -eq $containerName }
    if (-not $exists) {
        Write-Host "[db] Creating Postgres container '$containerName' (127.0.0.1:$($env:DB_PORT))..." -ForegroundColor Yellow
        Invoke-Native {
            docker run -d `
                --name $containerName `
                -e POSTGRES_USER=$($env:DB_USER) `
                -e POSTGRES_PASSWORD=$($env:DB_PASSWORD) `
                -e POSTGRES_DB=$($env:DB_NAME) `
                -p "127.0.0.1:$($env:DB_PORT):5432" `
                -v "${containerName}-data:/var/lib/postgresql/data" `
                --security-opt no-new-privileges `
                postgres:17-alpine
        } | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Could not create the database container." }
        Start-Sleep -Seconds 8
    } elseif (-not $running) {
        Invoke-Native { docker start $containerName } | Out-Null
        Start-Sleep -Seconds 3
    }
    Test-DbPortBinding $containerName

    Write-Host "[db] Running migrations..." -ForegroundColor Yellow
    Invoke-Native { node (Join-Path $frontendDir "scripts/run-migrations.js") } | Write-Host
    if ($LASTEXITCODE -ne 0) { Write-Host "[db] Migrations failed - continuing anyway." -ForegroundColor Red }
}

# ---------------------------------------------------------------------------
# Dependencies
# ---------------------------------------------------------------------------
foreach ($dir in @($frontendDir, $backendDir)) {
    if (-not (Test-Path (Join-Path $dir "node_modules"))) {
        Write-Host "[npm] Installing dependencies in $dir (first run only)..." -ForegroundColor Yellow
        Push-Location $dir; Invoke-Native { npm install } | Write-Host; $code = $LASTEXITCODE; Pop-Location
        if ($code -ne 0) { Write-Host "npm install failed. Aborting." -ForegroundColor Red; exit 1 }
    }
}

# ---------------------------------------------------------------------------
# Services
# ---------------------------------------------------------------------------
$env:NODE_ENV = "development"
$env:HOST = "127.0.0.1"              # AI server and API: loopback only
$env:AI_SERVER_URL = "http://127.0.0.1:5000"
if (-not $env:GATEWAY_PORT) { $env:GATEWAY_PORT = "8443" }

Write-Host "[ai] AI server   -> http://127.0.0.1:5000 (token required, not reachable from the network)" -ForegroundColor Cyan
$ai = Start-Process -FilePath "$PSScriptRoot\.venv\Scripts\python.exe" `
    -ArgumentList "`"$PSScriptRoot\AI\server.py`"" -NoNewWindow -PassThru

Write-Host "[web] Dashboard  -> https://localhost:$($env:GATEWAY_PORT)" -ForegroundColor Cyan
$fe = Start-Process -FilePath "npm.cmd" -ArgumentList "run", "dev:all" `
    -WorkingDirectory $frontendDir -NoNewWindow -PassThru

Write-Host ""
Write-Host "Everything is up: https://localhost:$($env:GATEWAY_PORT)   (Ctrl+C to stop)" -ForegroundColor Green
Write-Host "First time? Trust the local CA once: powershell -File ops\trust-ca.ps1" -ForegroundColor DarkGray
Write-Host ""

try {
    Wait-BrotherEye -Main $fe -Ai $ai
} finally {
    Write-Host "Stopping AI server, API and gateway (the database container keeps running)..." -ForegroundColor Gray
    foreach ($p in @($ai, $fe)) {
        if ($p -and -not $p.HasExited) { taskkill /PID $p.Id /T /F 2>$null | Out-Null }
    }
}
