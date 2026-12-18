# System Overview

BrotherEye watches factory workstations through IP or USB cameras, recognises what each operator
is doing, counts production cycles and raises alerts. Supervisors use a signed-in web dashboard.

## Components

```
   Browser ──── HTTPS (TLS 1.3), one port ────┐
                                              ▼
              ┌────────────────────────────────────────────────┐
              │ HTTPS gateway   frontend/server.mjs            │  127.0.0.1:8443
              │  • pages (Next.js, same process)               │  (prod -Lan: 0.0.0.0:443)
              │  • /api/*  ──relay──┐                          │
              │  • 404 for dotfiles, sources, scripts          │
              └─────────────────────┼──────────────────────────┘
                                    ▼
              ┌────────────────────────────────────────────────┐
              │ Backend API (Express)   frontend/backend/      │  127.0.0.1:3001
              │  auth, sessions, CSRF, roles, rate limits,     │
              │  camera ownership, CSV import, ffmpeg RTSP     │
              └──────────┬─────────────────────────┬───────────┘
                         │ X-BrotherEye-Token      │
                         ▼                         │
              ┌────────────────────────────┐       │
              │ AI server (Flask)   AI/    │       │            127.0.0.1:5000
              │ YOLO pose / seg /          │       │
              │ classifiers, MJPEG         │       │
              └──────────┬─────────────────┘       │
                         ▼                         ▼
              ┌────────────────────────────────────────────────┐
              │ Postgres 17 (Docker)  factory_manager          │  127.0.0.1:5432 (dev)
              └────────────────────────────────────────────────┘  127.0.0.1:5433 (prod)
```

| Component | Role |
|---|---|
| **HTTPS gateway** (`frontend/server.mjs`) | The only process a browser talks to. Terminates TLS 1.3 with the local CA's certificate, serves the Next.js pages in-process, and relays `/api/*` to the API, overwriting `X-Forwarded-For/-Host/-Proto` with the real values. Answers 404 for dotfiles, source and script paths before anything else runs. |
| **Dashboard** (`frontend/`, Next.js 16, React 19) | The UI. `/` is the public landing page; `/login` and `/cookies` are the other public pages. `proxy.ts` sends visitors without a session cookie to `/login` for everything else, images included. All data calls are same-origin `fetch("/api/...")`. |
| **Backend API** (`frontend/backend/`, Express 4) | All dashboard data, and the only client of the AI server. Owns authentication (accounts, server-side sessions, CSRF, roles, rate limits, audit log), camera ownership (`streams.js`), the CSV-only planning import (`csv-import.js`), and RTSP→MJPEG transcoding with ffmpeg. |
| **AI server** (`AI/`, Python, Flask) | Reads the cameras, runs the [AI pipeline](ai-pipeline.md), writes activity to Postgres and produces annotated, privacy-blurred MJPEG. Every route requires the shared `AI_SERVER_TOKEN`; it has no browser-facing pages. |
| **Postgres** | Shared by the API (all tables) and the AI server (`activity_state`, `activity_logs`, `cycle_logs`, `workflow_cycles`). Schema: `frontend/scripts/*.sql`. |

## Request flow for a signed-in page

1. The browser requests `https://localhost:8443/live`. The gateway hands it to Next.js; `proxy.ts` sees the session
   cookie (`__Host-be_sid`) and lets the page render.
2. `AuthProvider` calls `GET /api/auth/me`. The gateway relays it to the API, which checks the session in
   `auth_sessions` and returns the user plus the session's CSRF token (kept in memory by the page).
3. The page fetches `/api/...`; writes add `X-CSRF-Token`. The API checks the session, the CSRF token, the role,
   the content type and that the request's `Origin` is the gateway's own origin.
4. If any call returns `401`, the browser is sent to `/login?next=/live`.

## Camera video flow

```
<img src="/api/stream/video/cam1">  →  gateway  →  API: session? owner of cam1?  →  AI server /stream/cam1 (+ token)
                                                         └─ no → 404 (same as a camera that does not exist)
```

The browser never learns the AI server's address or a camera's RTSP URL (only the owner sees their camera's source,
on the Cameras page). See [Network and TLS](../security/network-and-tls.md).

## Repository layout

```
ProjectBrothereye/
├── README.md
├── start-all.ps1              development: secrets, certs, database, all services
├── start-prod.ps1             production: build, prod database, optional LAN exposure
├── requirements.txt           Python dependencies
├── yolov8n-*.pt               YOLO base models
│
├── ops/                       new-certs.ps1, trust-ca.ps1, firewall.ps1, common.ps1
├── prod/                      docker-compose.yml for the production database
├── certs/                     local CA + gateway certificate (generated, not committed)
├── .secrets/                  brothereye.env (generated, not committed)
│
├── AI/                        Python AI server
│   ├── server.py              entry point (refuses to start without AI_SERVER_TOKEN)
│   ├── brothereye/            config, camera loop, detection, tracking, streaming (Flask routes), database
│   ├── training/              dataset extraction, training and evaluation scripts
│   ├── tests/                 test_server_auth.py
│   └── runs/                  trained classifier weights and saved workflows
│
├── actions_dataset/           training videos (not committed) and extracted crops
│
├── frontend/
│   ├── server.mjs             HTTPS gateway
│   ├── app/                   pages: / (landing), login, cookies, dashboard, live, cameras, …
│   ├── components/            UI, AuthProvider, AppShell, sidebar, brand
│   ├── lib/                   api.ts, auth-client.ts (session + CSRF), stream-server.ts (video URLs)
│   ├── proxy.ts               sign-in gate for every page and asset
│   ├── next.config.mjs        security headers and CSP ('self' only)
│   ├── scripts/               SQL migrations (001-006), run-migrations.js, dev.js
│   └── backend/               Express API
│       ├── server.js          data routes
│       ├── streams.js         owner-only cameras, video relay, RTSP, events
│       ├── csv-import.js      CSV upload validation and parsing
│       ├── auth/              config, crypto, sessions, cookies, middleware, rate limiter, audit log, routes
│       └── tests/             security end-to-end suite
│
└── docs/                      this documentation
```
