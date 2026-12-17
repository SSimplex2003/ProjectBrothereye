# Network and TLS

What another machine on the network can see of BrotherEye, and how that is enforced.

## One door

```
             network                           this computer (loopback only)
  ────────────────────────────┐   ┌──────────────────────────────────────────────────────┐
  browser ── TLS 1.3 ── :8443 ─┼──▶│ gateway ──▶ API :3001 ──▶ AI server :5000 (+ token)  │
  (or :443 with -Lan)          │   │                     └──▶ Postgres :5432 / :5433      │
  ────────────────────────────┘   └──────────────────────────────────────────────────────┘
```

| Port | Process | Bound to | From the network |
|---|---|---|---|
| 8443 (dev, prod default) / 443 (prod `-Lan`) | HTTPS gateway | `127.0.0.1` / `0.0.0.0` | only with `-Lan`, TLS only |
| 3001 | API | `127.0.0.1` | unreachable |
| 5000 | AI server | `127.0.0.1` | unreachable |
| 5432 / 5433 | Postgres | `127.0.0.1` (Docker `-p 127.0.0.1:…`) | unreachable |

By default the gateway is on loopback too, so **nothing at all is reachable from the network**: the dashboard is
used on the server itself. `start-prod.ps1 -Lan` publishes the gateway, and only the gateway.

What someone with a packet capture on the LAN sees with `-Lan`: TLS 1.3 connections to port 443. Not the pages, not
the API calls, not the video, not the cookies. HSTS stops the browser from ever trying plain HTTP, and the gateway
has no plain-HTTP listener to redirect from.

What a browser's developer tools show: requests to its own origin (`/api/...`), as for any web app. They contain
only what that signed-in user is allowed to see. They never show the AI server, a camera address (except the
owner's own camera on the Cameras page) or the database.

## The gateway (`frontend/server.mjs`)

- `https.createServer` with `minVersion: "TLSv1.3"`. TLS 1.2 and older are refused during the handshake.
- The `Host` header must be one of the names in the gateway's certificate (or `GATEWAY_HOSTS`), otherwise `421
  Misdirected Request`. That stops DNS-rebinding and forged-Host tricks before a page or the API runs.
- Only `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE` and `OPTIONS` are served; `TRACE` and others get `405`.
- Requests for dotfiles (`.env`, `.git/…`), source maps, and server-side script, config, key or backup
  extensions (`.php`, `.asp`, `.jsp`, `.cgi`, `.sh`, `.ps1`, `.sql`, `.bak`, `.pem`, …) are answered `404` before
  anything else runs. So are source-like files (`.js`, `.ts`, `.json`, `.md`, `.csv`, `.xml`, …) outside Next's
  `/_next/` build folder.
- `/api/*` is relayed to the API. The gateway removes any `X-Forwarded-*`, `Forwarded` and `X-Real-IP` the client
  sent and sets its own (`X-Forwarded-For` = the TCP peer, `-Host` = the requested host, `-Proto` = `https`). The API
  trusts those headers from loopback only (`TRUST_PROXY=loopback`), so the client IP used for rate limiting and the
  origin used for the CSRF check cannot be spoofed.
- Everything else is served by Next.js in the same process; `proxy.ts` sends visitors without a session to
  `/login`.
- `Strict-Transport-Security: max-age=31536000; includeSubDomains` in production.

## Certificates (`ops\new-certs.ps1`)

| File | What | Notes |
|---|---|---|
| `certs\ca.crt` | Local certificate authority, ECDSA P-256, 5 years | Distribute to client machines and trust it. |
| `certs\ca.key` | CA private key | Readable by your account and SYSTEM only. Keep a backup offline. |
| `certs\server.crt` | Gateway certificate, ECDSA P-256, 397 days | `serverAuth` only; names: `localhost`, the computer name, `127.0.0.1`, `::1`, plus `-Names`. |
| `certs\server.key` | Gateway private key | Readable by your account and SYSTEM only. |

The CA certificate carries **critical X.509 name constraints** listing exactly the names above, and `pathlen:0`.
A browser that trusts it will therefore accept it *only* for this server: even a stolen `ca.key` cannot be used to
impersonate any other website, and it cannot create intermediate CAs.

```powershell
# Add a LAN address or DNS name (re-creates CA and certificate: trust the new ca.crt again)
powershell -File ops\new-certs.ps1 -Force -Names 192.168.1.20,brothereye.lan
```

```powershell
# Trust the CA for the current Windows user (Edge, Chrome)
powershell -File ops\trust-ca.ps1
```

The server certificate is valid for 397 days, the maximum browsers accept. Renew it before then with the same CA
(`ops\new-certs.ps1 -ServerOnly -Names <same names>`, see [Production](../deployment/production.md#renewing-the-certificate)) (`certs\server.crt` shows the date: `openssl x509 -in certs\server.crt -noout -enddate`).

On Windows, `curl.exe` (Schannel) checks revocation and fails with `CERT_TRUST_REVOCATION_STATUS_UNKNOWN` because a
private CA publishes no CRL; use `curl --ssl-no-revoke --cacert certs\ca.crt …`. Browsers do not have this problem.

## Firewall (`ops\firewall.ps1`, optional, run as Administrator)

The loopback bindings already keep the internal services off the network. The firewall rules are a second layer
in case one is ever misconfigured:

- block inbound TCP 3000, 3001, 5000, 5432, 5433 on all profiles;
- with `-AllowGatewayFromLan`: allow inbound TCP to the gateway port on the **Private** profile only.

`ops\firewall.ps1 -Remove` deletes the rules again (they are in the firewall group `BrotherEye`).

## Database container

Both the development container (`start-all.ps1`) and the production one (`prod/docker-compose.yml`) publish Postgres
on `127.0.0.1` only. The production container also runs with a read-only root filesystem, `no-new-privileges`,
all Linux capabilities dropped except the five the entrypoint needs, and SCRAM-SHA-256 password authentication.

A development container created before this setup may still publish `0.0.0.0:5432`; the start script detects that
and tells you to recreate it (`docker rm -f factory-manager-db`; the data volume is kept).
