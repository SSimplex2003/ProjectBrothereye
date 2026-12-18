<#
.SYNOPSIS
  Trusts BrotherEye's local CA (certs\ca.crt) for the current Windows user, so
  Edge/Chrome accept https://localhost:8443 without a warning. Windows asks you
  to confirm. Firefox uses its own store: import certs\ca.crt under
  Settings > Privacy & Security > Certificates > View Certificates > Authorities.

  Run this on every machine that opens the dashboard. Remove it again with
  certmgr.msc (Trusted Root Certification Authorities > "BrotherEye Local CA ...").
#>
$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "common.ps1")
$ca = Join-Path $CertDir "ca.crt"
if (-not (Test-Path $ca)) { throw "certs\ca.crt not found - run ops\new-certs.ps1 first" }
Import-Certificate -FilePath $ca -CertStoreLocation Cert:\CurrentUser\Root | Out-Null
Write-Host "BrotherEye CA trusted for $env:USERNAME. Restart the browser." -ForegroundColor Green
