# Installation

BrotherEye is four local processes. Only one of them, the HTTPS gateway, is meant to be reached by a browser:

| Process | Folder | Listens on | Reachable from |
|---|---|---|---|
| HTTPS gateway + dashboard (Next.js) | `frontend/server.mjs` | `127.0.0.1:8443` (dev), `127.0.0.1:8443` or `0.0.0.0:443` (prod) | browsers |
| Backend API (Express) | `frontend/backend/` | `127.0.0.1:3001` | the gateway only |
| AI server (Python / Flask) | `AI/` | `127.0.0.1:5000` + token | the API only |
| Postgres 17 (Docker) | `factory-manager-db` / `brothereye-db` | `127.0.0.1:5432` / `127.0.0.1:5433` | the API and AI server |

See [System overview](../architecture/overview.md) for how they talk to each other, and
[Network and TLS](../security/network-and-tls.md) for why it is laid out this way.

## Prerequisites

- **Windows 10/11** with PowerShell (the scripts are PowerShell; the services themselves also run on Linux/macOS).
- **Node.js 20.9 or newer** (required by Next.js 16).
- **Python 3.10+**.
- **Docker Desktop**, for Postgres.
- **OpenSSL**, to create the certificates. Git for Windows ships it; `ops\new-certs.ps1` finds it automatically.
- Optional: an NVIDIA GPU with CUDA. The AI server uses it automatically when PyTorch can see it.

## 1. Python environment (once)

From the repository root:

```powershell
python -m venv .venv
```

```powershell
.venv\Scripts\pip install -r requirements.txt
```

`requirements.txt` installs the CPU build of PyTorch. For a GPU, install the CUDA build of PyTorch first
(<https://pytorch.org/get-started/locally/>), then remove the `--extra-index-url` line and run the command again.

The YOLO base models and the trained classifiers under `AI/runs/` are committed, so nothing has to be downloaded
or trained to get started.

## 2. Start everything (development)

```powershell
.\start-all.ps1
```

On the first run the script:

1. Creates `.secrets\brothereye.env` with random `AUTH_SECRET`, `AI_SERVER_TOKEN` and `PROD_DB_PASSWORD`
   (readable by your Windows account only, ignored by git).
2. Creates a private certificate authority and the gateway's TLS certificate in `certs\` (`ops\new-certs.ps1`).

Then, every run:

3. Starts the `factory-manager-db` Postgres container **published on 127.0.0.1 only**, and runs the migrations in
   `frontend/scripts/` (`001`-`006`).
4. Installs npm dependencies on first run.
5. Starts the AI server, the API and the HTTPS gateway (Next.js in dev mode, with hot reload).

Open **<https://localhost:8443>**. Ctrl+C stops everything except the database container.

### Trust the local certificate authority (once per machine)

The certificate is signed by your own CA, so the browser warns until you trust it:

```powershell
powershell -File ops\trust-ca.ps1
```

Windows asks you to confirm. Firefox has its own certificate store: import `certs\ca.crt` under
*Settings → Privacy & Security → Certificates → View Certificates → Authorities*.
The CA can only sign certificates for this computer's names (X.509 name constraints), so trusting it does not let
it impersonate any other site.

## 3. Create the administrator account

1. Open <https://localhost:8443>. The landing page has a **Sign in** button.
2. While no accounts exist, the sign-in page shows **Create the administrator account**. The first account created is
   always an **admin**, and adopts any cameras that existed before accounts did.
3. Sign in with that account.

Later accounts start as **viewer** (read-only). In production they also start **deactivated** until an admin switches
them on in **Users**. See [Authentication](../security/authentication.md).

## Production

```powershell
.\start-prod.ps1
```

Builds the dashboard, uses a separate production database (`prod/docker-compose.yml`, password from
`.secrets\brothereye.env`), and runs everything with `NODE_ENV=production`. See [Production deployment](../deployment/production.md),
including how to let other machines on the LAN use the dashboard (`-Lan`).

## Starting services one by one

Each service needs the secrets in its environment. Load them into the current PowerShell first:

```powershell
. .\ops\common.ps1; Import-BrotherEyeSecrets
```

```powershell
# AI server (refuses to start without AI_SERVER_TOKEN)
.venv\Scripts\python.exe AI\server.py
```

```powershell
# API + gateway together, from frontend/
npm run dev:all
```

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Browser shows *Your connection is not private* | The local CA is not trusted yet: run `ops\trust-ca.ps1`, then restart the browser. |
| Gateway exits with `Missing …\certs\server.key` | Run `ops\new-certs.ps1` (the start scripts do this automatically). |
| Sign-in page says *Cannot reach the BrotherEye API* | The API on 127.0.0.1:3001 is not running; the gateway answers `502 API unavailable`. |
| AI server exits with *AI_SERVER_TOKEN is missing* | Start it through `start-all.ps1` / `start-prod.ps1`, or load the secrets as shown above. |
| Cameras show as offline, events fail with 503 | The AI server is not running, or its token differs from the API's (both read `AI_SERVER_TOKEN`). |
| *Too many attempts. Try again in N minutes.* | Login rate limit. Wait, or restart the API in development (limits are in memory). |
| Start script warns *publishes Postgres on 0.0.0.0* | The container predates this setup. `docker rm -f factory-manager-db` (the data volume is kept) and start again. |
| A colleague has no way to sign up | Viewers join only by invitation: the admin invites them on **Members**. Registering creates a new, separate organization. |
| An invitation link says it is invalid or expired | It was used, revoked or is older than `INVITE_TTL_HOURS`; the admin sends a new one on **Members**. |
