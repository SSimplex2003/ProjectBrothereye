<#
.SYNOPSIS
  Creates BrotherEye's TLS material in certs\:
    ca.key / ca.crt          a private certificate authority for this installation
    server.key / server.crt  the gateway's certificate, signed by that CA

.DESCRIPTION
  Keys are ECDSA P-256. The CA may only sign end-entity certificates (pathlen 0)
  and only for the names this installation uses (X.509 name constraints), so even
  a stolen ca.key cannot mint a certificate for any other site. Both keys are
  readable by the current user only.

  Trust the CA once per machine/browser with ops\trust-ca.ps1 (or import
  certs\ca.crt on the client machines that use the dashboard over the LAN).

.PARAMETER Names
  Extra DNS names or IP addresses for the server certificate, e.g. a LAN address
  -Names 192.168.1.20,brothereye.lan
.PARAMETER Force
  Replace existing files (browsers that trusted the old CA must trust the new one).
.PARAMETER ServerOnly
  Renew only the server certificate, signed by the existing CA, so clients keep
  trusting it. Give the same -Names as when the CA was made: the CA's name
  constraints only allow those names.
#>
param(
    [string[]]$Names = @(),
    [switch]$Force,
    [switch]$ServerOnly
)
$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "common.ps1")

function Find-OpenSsl {
    $cmd = Get-Command openssl -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    foreach ($p in @("$env:ProgramFiles\Git\usr\bin\openssl.exe", "$env:ProgramFiles\Git\mingw64\bin\openssl.exe",
                     "${env:ProgramFiles(x86)}\Git\usr\bin\openssl.exe", "$env:ProgramFiles\OpenSSL-Win64\bin\openssl.exe")) {
        if (Test-Path $p) { return $p }
    }
    throw "OpenSSL not found. Install Git for Windows (it ships openssl.exe) or OpenSSL, then run this again."
}
$openssl = Find-OpenSsl

if (-not (Test-Path $CertDir)) { New-Item -ItemType Directory -Path $CertDir | Out-Null }
$caKey = Join-Path $CertDir "ca.key";     $caCrt = Join-Path $CertDir "ca.crt"
$key   = Join-Path $CertDir "server.key"; $crt   = Join-Path $CertDir "server.crt"
if ($ServerOnly -and -not ((Test-Path $caKey) -and (Test-Path $caCrt))) {
    throw "-ServerOnly needs the existing certs\ca.key and certs\ca.crt."
}
if ((Test-Path $crt) -and -not $Force -and -not $ServerOnly) {
    Write-Host "[tls] certs\server.crt already exists (use -Force to replace)." -ForegroundColor Green
    exit 0
}

# Subject alternative names: loopback, this computer, plus -Names.
$dns = [System.Collections.Generic.List[string]]@("localhost", $env:COMPUTERNAME.ToLower())
$ips = [System.Collections.Generic.List[string]]@("127.0.0.1", "::1")
foreach ($n in $Names) {
    $ip = $null
    if ([System.Net.IPAddress]::TryParse($n, [ref]$ip)) { $ips.Add($n) } else { $dns.Add($n.ToLower()) }
}
$dns = $dns | Select-Object -Unique
$ips = $ips | Select-Object -Unique
$san = (@($dns | ForEach-Object { "DNS:$_" }) + @($ips | ForEach-Object { "IP:$_" })) -join ","
$permitted = (@($dns | ForEach-Object { "permitted;DNS:$_" }) + @($ips | ForEach-Object {
    if ($_ -match ':') { "permitted;IP:$_/ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff" } else { "permitted;IP:$_/255.255.255.255" }
})) -join ","

$tmp = Join-Path $env:TEMP ("be-certs-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
    $caExt = Join-Path $tmp "ca.ext"
    @"
basicConstraints = critical, CA:TRUE, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
nameConstraints = critical, $permitted
"@ | Set-Content -Path $caExt -Encoding ascii

    $srvExt = Join-Path $tmp "server.ext"
    @"
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = serverAuth
subjectAltName = $san
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid
"@ | Set-Content -Path $srvExt -Encoding ascii

    if (-not $ServerOnly) {
        $stamp = Get-Date -Format "yyyy-MM-dd"
        Write-Host "[tls] Creating local CA..." -ForegroundColor Cyan
        & $openssl ecparam -name prime256v1 -genkey -noout -out $caKey
        $caCsr = Join-Path $tmp "ca.csr"
        & $openssl req -new -key $caKey -subj "/O=BrotherEye/CN=BrotherEye Local CA $env:COMPUTERNAME $stamp" -out $caCsr
        & $openssl x509 -req -in $caCsr -signkey $caKey -days 1825 -sha256 -extfile $caExt -out $caCrt
        if ($LASTEXITCODE -ne 0) { throw "CA creation failed" }
    } else {
        Write-Host "[tls] Reusing the existing CA (certs\ca.crt)." -ForegroundColor Cyan
    }

    Write-Host "[tls] Creating server certificate for: $($san -replace 'DNS:|IP:','')" -ForegroundColor Cyan
    & $openssl ecparam -name prime256v1 -genkey -noout -out $key
    $csr = Join-Path $tmp "server.csr"
    & $openssl req -new -key $key -subj "/O=BrotherEye/CN=localhost" -out $csr
    # 397 days: the longest validity browsers accept for a server certificate.
    & $openssl x509 -req -in $csr -CA $caCrt -CAkey $caKey -CAcreateserial -days 397 -sha256 -extfile $srvExt -out $crt
    if ($LASTEXITCODE -ne 0) { throw "Server certificate creation failed" }
    Remove-Item (Join-Path $CertDir "ca.srl") -ErrorAction SilentlyContinue

    Protect-BrotherEyePath $caKey
    Protect-BrotherEyePath $key
} finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}

Write-Host "[tls] Done: certs\ca.crt, certs\server.crt (+ keys, readable by you only)." -ForegroundColor Green
Write-Host "[tls] Trust the CA in this browser: powershell -File ops\trust-ca.ps1" -ForegroundColor Green
exit 0
