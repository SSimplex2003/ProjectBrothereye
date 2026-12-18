<#
.SYNOPSIS
  Optional, run as Administrator: Windows Firewall rules that back up the
  loopback-only bindings. Even if a service is ever misconfigured to listen on
  all interfaces, other machines still cannot reach it.

  - Blocks inbound TCP 3000, 3001, 5000, 5432, 5433 (Next dev, API, AI server, Postgres dev/prod)
  - With -AllowGatewayFromLan: allows inbound TCP to the gateway port on the
    Private network profile only (never Public / Domain).

.PARAMETER GatewayPort   The gateway's port (default 443, the start-prod.ps1 -Lan default).
.PARAMETER Remove        Deletes the BrotherEye rules again.
#>
param(
    [int]$GatewayPort = 443,
    [switch]$AllowGatewayFromLan,
    [switch]$Remove
)
$ErrorActionPreference = "Stop"
$group = "BrotherEye"
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw "Run this from an elevated PowerShell (Run as administrator)."
}

Get-NetFirewallRule -Group $group -ErrorAction SilentlyContinue | Remove-NetFirewallRule
if ($Remove) { Write-Host "BrotherEye firewall rules removed." -ForegroundColor Green; exit 0 }

New-NetFirewallRule -Group $group -DisplayName "BrotherEye - block internal services" `
    -Direction Inbound -Action Block -Protocol TCP -LocalPort 3000,3001,5000,5432,5433 -Profile Any | Out-Null
if ($AllowGatewayFromLan) {
    New-NetFirewallRule -Group $group -DisplayName "BrotherEye - HTTPS gateway (LAN)" `
        -Direction Inbound -Action Allow -Protocol TCP -LocalPort $GatewayPort -Profile Private | Out-Null
}
Get-NetFirewallRule -Group $group | Format-Table DisplayName, Action, Profile, Enabled
