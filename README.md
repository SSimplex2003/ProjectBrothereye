# BrotherEye

BrotherEye monitors factory workstations through IP and USB cameras. An AI server recognises what each operator
is doing (screwing, cutting, measuring, milling, placing parts, moving, idle), counts production cycles, checks that work
steps happen in the right order, and blurs people in the video. Supervisors follow it live in a signed-in web
dashboard with stations, shift planning, cycle templates, alerts and history.

## Features

**Monitoring**
- Live video with per-person privacy blur
- Action recognition: YOLO pose + tool classifier + wrist-motion heuristic + action classifier
- Cycle counting and workflow-order tracking, learnable from a reference video
- Stations, shifts, operator planning (CSV import), cycle templates, alerts, activity history

**Security**
- **One encrypted door:** a single HTTPS gateway (TLS 1.3 only, certificate from your own name-constrained CA);
  the API, AI server and database listen on 127.0.0.1 only. By default nothing at all is reachable from the network.
- **Organizations:** each organization sees only its own cameras, stations, planning, alerts and history. Whoever
  registers an organization is its one **admin**; **viewers** join only through a single-use email invitation
  and can only read (camera URLs stay hidden from them).
- Argon2id hashing, optional TOTP two-factor
- Server-side sessions in `__Host-` cookies (`Secure`, `HttpOnly`, `SameSite=Strict`), 15-minute idle and
  12-hour absolute expiry; CSRF tokens and a same-origin check on every write; no CORS
- **CSV-only upload** with type, name, size and content checks; every other request body must be JSON;
  parameterised SQL everywhere
- AI server requires a shared token on every route; no HTML pages, no source maps, no exposed files
- Nonce-based CSP (injected scripts never run), rate limits, strict headers, JSON audit log, cookie policy with no tracking
- Attack test suites: SQL injection, XSS, account switching (forged/JWT cookies, identity headers), IDOR, CSRF,
  prototype pollution and gateway spoofing - see [Testing](docs/development/testing.md)

Account and session design modelled on the [WebAppSecurity](https://github.com/SSimplex2003/WebAppSecurity)
reference project.

## Architecture

| Service | Folder | Listens on |
|---|---|---|
| HTTPS gateway + dashboard (Next.js 16) | `frontend/server.mjs` | `127.0.0.1:8443` (prod `-Lan`: `0.0.0.0:443`) |
| Backend API (Express) | `frontend/backend/` | `127.0.0.1:3001` |
| AI server (Python, Flask, YOLOv8) | `AI/` | `127.0.0.1:5000` + token |
| Postgres 17 (Docker) | — | `127.0.0.1:5432` (prod `:5433`) |

See [System overview](docs/architecture/overview.md) and [Network and TLS](docs/security/network-and-tls.md).

## Quick start (Windows)

Requires Node.js 20.9+, Python 3.10+, Docker Desktop and Git for Windows (for OpenSSL).

```powershell
python -m venv .venv
```

```powershell
.venv\Scripts\pip install -r requirements.txt
```

```powershell
.\start-all.ps1
```

The first run generates the secrets (`.secrets\`) and certificates (`certs\`). Trust the local certificate
authority once so the browser accepts the certificate:

```powershell
powershell -File ops\trust-ca.ps1
```

Open <https://localhost:8443> and create the **administrator account** (the first account is always admin).
Full steps and troubleshooting: [Installation](docs/getting-started/installation.md).

For real use run `.\start-prod.ps1` (add `-Lan` to serve other machines): see
[Production deployment](docs/deployment/production.md).

## Documentation

| Topic | |
|---|---|
| Getting started | [Installation](docs/getting-started/installation.md) · [Configuration](docs/getting-started/configuration.md) |
| Deployment | [Production](docs/deployment/production.md) |
| Architecture | [System overview](docs/architecture/overview.md) · [AI pipeline](docs/architecture/ai-pipeline.md) |
| Security | [Overview & limitations](docs/security/README.md) · [Network & TLS](docs/security/network-and-tls.md) · [Authentication](docs/security/authentication.md) · [Sessions, cookies & CSRF](docs/security/sessions-and-cookies.md) · [Access control & data](docs/security/access-control.md) · [Rate limiting](docs/security/rate-limiting.md) · [Hardening](docs/security/hardening.md) |
| API | [Backend API](docs/api/backend-api.md) · [AI server API](docs/api/ai-server.md) |
| AI | [Training guide](docs/ai/training.md) |
| Integrations | [Cameras](docs/integrations/cameras.md) · [n8n](docs/integrations/n8n.md) |
| Development | [Testing](docs/development/testing.md) |

Index of everything: [docs/README.md](docs/README.md).

## Known limitations

Listed honestly in [Security overview → Known limitations](docs/security/README.md#known-limitations)
(in-memory rate limits, inline-script CSP, no password reset, and others).
