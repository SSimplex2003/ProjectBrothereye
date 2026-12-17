# ops/common.ps1 - helpers shared by the start scripts (dot-source it).

$script:RepoRoot   = Split-Path -Parent $PSScriptRoot
$script:SecretsDir = Join-Path $RepoRoot ".secrets"
$script:SecretsEnv = Join-Path $SecretsDir "brothereye.env"
$script:CertDir    = Join-Path $RepoRoot "certs"

# Restricts a file or folder to the current user (and SYSTEM): no inherited ACLs.
function Protect-BrotherEyePath([string]$Path) {
    $me = "$env:USERDOMAIN\$env:USERNAME"
    icacls $Path /inheritance:r /grant:r "${me}:(OI)(CI)F" "SYSTEM:(OI)(CI)F" 2>$null | Out-Null
    if (-not (Test-Path $Path -PathType Container)) {
        icacls $Path /inheritance:r /grant:r "${me}:F" "SYSTEM:F" 2>$null | Out-Null
    }
}

function New-RandomSecret([int]$Bytes = 48) {
    $buf = New-Object byte[] $Bytes
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($buf)
    # base64url without padding: safe in env files, URLs and connection strings
    return [Convert]::ToBase64String($buf).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}

# Creates .secrets/brothereye.env on first run and adds any key that is missing.
# Existing values are never changed (sessions, TOTP secrets and the prod database
# depend on them).
function Initialize-BrotherEyeSecrets {
    if (-not (Test-Path $SecretsDir)) {
        New-Item -ItemType Directory -Path $SecretsDir | Out-Null
        Protect-BrotherEyePath $SecretsDir
    }
    $existing = @{}
    if (Test-Path $SecretsEnv) {
        foreach ($line in Get-Content $SecretsEnv) {
            if ($line -match '^\s*([A-Z0-9_]+)=(.*)$') { $existing[$Matches[1]] = $Matches[2] }
        }
    }
    $wanted = [ordered]@{
        AUTH_SECRET     = { New-RandomSecret 48 }   # session cookies + TOTP encryption key
        AI_SERVER_TOKEN = { New-RandomSecret 48 }   # API -> AI server shared secret
        PROD_DB_PASSWORD = { New-RandomSecret 32 }  # production Postgres (prod/docker-compose.yml)
    }
    $added = @()
    foreach ($k in $wanted.Keys) {
        if (-not $existing.ContainsKey($k) -or [string]::IsNullOrWhiteSpace($existing[$k])) {
            Add-Content -Path $SecretsEnv -Value "$k=$(& $wanted[$k])" -Encoding ascii
            $added += $k
        }
    }
    if ($added.Count -gt 0) {
        Protect-BrotherEyePath $SecretsEnv
        Write-Host "[secrets] Generated $($added -join ', ') in .secrets\brothereye.env" -ForegroundColor Yellow
    }
}

# Loads .secrets/brothereye.env into this process (and so into every child it starts).
function Import-BrotherEyeSecrets {
    foreach ($line in Get-Content $SecretsEnv) {
        if ($line -match '^\s*([A-Z0-9_]+)=(.*)$') {
            [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2], "Process")
        }
    }
}

function Assert-BrotherEyeCerts {
    $key = Join-Path $CertDir "server.key"
    $crt = Join-Path $CertDir "server.crt"
    if (-not ((Test-Path $key) -and (Test-Path $crt))) {
        Write-Host "[tls] No certificate yet - creating a local CA and server certificate..." -ForegroundColor Yellow
        & (Join-Path $PSScriptRoot "new-certs.ps1")
        if ($LASTEXITCODE -ne 0) { throw "Certificate generation failed" }
    }
}

# Warns when an existing Postgres container publishes its port on every interface.
function Test-DbPortBinding([string]$Container) {
    $ports = Invoke-Native { docker port $Container 5432 }
    if ($ports -and ($ports | Where-Object { $_ -notmatch '^127\.0\.0\.1:' })) {
        Write-Host "[db] WARNING: '$Container' publishes Postgres on: $($ports -join ', ')" -ForegroundColor Red
        Write-Host "[db]          Other machines on the network can reach it. Recreate it bound to 127.0.0.1:" -ForegroundColor Red
        Write-Host "[db]          docker rm -f $Container   (the data volume is kept), then run this script again." -ForegroundColor Red
    }
}

# Windows PowerShell 5.1 turns anything a native program writes to stderr (docker
# pull progress, warnings) into an error, which "Stop" makes fatal. Run native
# tools through this and judge them by their exit code instead.
function Invoke-Native {
    param([scriptblock]$Command)
    $old = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try { & $Command 2>&1 | ForEach-Object { "$_" } } finally { $ErrorActionPreference = $old }
}

function Test-Docker {
    Invoke-Native { docker version --format "{{.Server.Version}}" } | Out-Null
    return ($LASTEXITCODE -eq 0)
}

# Waits while the main process runs; reports (but survives) the AI server stopping.
function Wait-BrotherEye {
    param($Main, $Ai)
    $warned = $false
    while (-not $Main.HasExited) {
        if (-not $warned -and $Ai.HasExited) {
            Write-Host "[ai] The AI server stopped (exit code $($Ai.ExitCode)); video and events are unavailable until it is restarted." -ForegroundColor Red
            $warned = $true
        }
        Start-Sleep -Seconds 1
    }
}
