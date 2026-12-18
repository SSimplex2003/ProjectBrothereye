# Configuration

Every setting is an environment variable. `start-all.ps1` (development) and `start-prod.ps1` (production) set all of
them, so normally there is nothing to configure. The secrets come from `.secrets\brothereye.env`, which the scripts
create on first run (see [Secrets](#secrets)). `frontend/.env.example` and `frontend/backend/.env.example` list the
variables as a template for running a service by hand (`node --env-file=.env server.js`).

## Secrets

`.secrets\brothereye.env` (ignored by git, readable by your Windows account only):

| Key | Used by | Purpose |
|---|---|---|
| `AUTH_SECRET` | API | Key material for encrypting two-factor secrets at rest. Changing it makes existing 2FA enrolments unreadable (those users must be reset). |
| `AI_SERVER_TOKEN` | API, AI server | Shared secret the API sends in `X-BrotherEye-Token`; the AI server answers `401` to anything else. |
| `PROD_DB_PASSWORD` | prod database, API, AI server | Password of the production Postgres user `brothereye`. Set once when the production volume is created. |

Existing values are never overwritten; a missing key is generated. To rotate `AI_SERVER_TOKEN`, delete its line and
restart. Do not rotate `PROD_DB_PASSWORD` this way: the database keeps the old one.

## HTTPS gateway (`frontend/server.mjs`)

| Variable | Default | Description |
|---|---|---|
| `GATEWAY_HOST` | `127.0.0.1` | Bind address. `start-prod.ps1 -Lan` sets `0.0.0.0`. |
| `GATEWAY_PORT` | `8443` | HTTPS port (`443` with `-Lan`). |
| `GATEWAY_HOSTS` | *(empty)* | Extra host names the gateway answers to, comma-separated. The names in the certificate are always allowed; any other `Host` gets `421`. |
| `TLS_KEY` / `TLS_CERT` | `certs/server.key` / `certs/server.crt` | PEM key and certificate (`ops\new-certs.ps1`). |
| `BACKEND_URL` | `http://127.0.0.1:3001` | Where `/api/*` is relayed. |
| `NODE_ENV` | `development` | `production` serves the built dashboard and always sends HSTS. |
| `ENABLE_HSTS` | `false` | Also send `Strict-Transport-Security` in development. |

## Backend API (`frontend/backend`, Express)

### Server, database, AI server

| Variable | Default | Description |
|---|---|---|
| `HOST` | `127.0.0.1` | Bind address. Keep it on loopback: browsers come through the gateway. |
| `PORT` | `3001` | HTTP port. |
| `DB_HOST` / `DB_PORT` | `localhost` / `5432` | Postgres. Production uses `127.0.0.1:5433`. |
| `DB_USER` / `DB_PASSWORD` / `DB_NAME` | `postgres` / `mysecretpassword` / `factory_manager` | Development credentials; the dev container only listens on 127.0.0.1. Production uses `brothereye` / `PROD_DB_PASSWORD`. |
| `AI_SERVER_URL` | `http://127.0.0.1:5000` | The AI server, for camera status, events and video. |
| `AI_SERVER_TOKEN` | *(empty)* | Shared secret for the AI server (32+ characters). Without it every AI request fails. |

### Authentication and security

| Variable | Default | Description |
|---|---|---|
| `NODE_ENV` | *(unset)* | `production` makes `AUTH_SECRET` mandatory. |
| `AUTH_SECRET` | built-in development value | See [Secrets](#secrets). **Required in production**, at least 32 characters. |
| `COOKIE_SECURE` | `true` | `Secure` flag and `__Host-` cookie names. BrotherEye is always served over HTTPS, so leave it on; `false` exists only for running the test suite against a bare HTTP API. |
| `SESSION_IDLE_SECONDS` | `900` (15 min) | A session ends after this long without a request. |
| `SESSION_ABSOLUTE_SECONDS` | `43200` (12 h) | A session ends this long after sign-in, regardless of activity. |
| `ALLOW_REGISTRATION` | `true` | Whether new organizations can be registered (*Register organization* on the sign-in page). Each registration creates an organization and its admin. Viewers always join by invitation, whatever this says. |
| `APP_URL` | *(gateway origin of the request)* | Base address put in invitation links, for example `https://brothereye.factory.local`. Must be `https://` and a bare origin; the API refuses to start otherwise, and links are only emailed when they are HTTPS. |
| `INVITE_TTL_HOURS` | `72` | How long an invitation link stays valid. |
| `SMTP_HOST` | *(empty)* | Mail server for invitations. Empty: nothing is emailed and the admin is shown the link to pass on. |
| `SMTP_PORT` | `587` | Mail server port. |
| `SMTP_SECURE` | `false` | `true` for implicit TLS (port 465). With `false`, STARTTLS is required; a server without it is refused. |
| `SMTP_USER`, `SMTP_PASSWORD` | *(empty)* | Mail server login, if it needs one. Keep the password in `.secrets\brothereye.env`. |
| `SMTP_FROM` | *(empty)* | Sender address of the invitation emails. |
| `SMTP_TLS_MIN_VERSION` | `TLSv1.3` | Set `TLSv1.2` only for a mail server that cannot do TLS 1.3. |

**Sending invitations through Gmail.** Put this in `.secrets\brothereye.env` and restart:
`SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=587`, `SMTP_SECURE=false`, `SMTP_USER=<the Gmail address>`,
`SMTP_PASSWORD=<an app password>`, `SMTP_FROM=BrotherEye <the same address>`. Gmail needs an *app password*
(Google Account → Security → 2-Step Verification → App passwords), not the account password. The email's
subject is "Invite to BrotherEye: join <organization>", with a button and the plain link. The mailer refuses a
server without STARTTLS or with a certificate it cannot verify, so the link never travels in clear text.
Invitation tokens are 64 random characters, stored only as a SHA-256 hash, carried in the URL fragment (never
sent to a server or kept in the address bar after the page reads it) and marked spent on first use.
| `RATE_INVITES_MAX` | `20` | Invitations one admin may send per hour. |
| `RATE_INVITE_TOKEN_IP_MAX` | `20` | Failed invitation-link attempts allowed per IP per 15 minutes. |
| `RATE_LOGIN_IP_MAX` | `20` | Failed logins allowed per IP per 15 minutes. |
| `RATE_LOGIN_EMAIL_MAX` | `5` | Failed logins allowed per email per 15 minutes. |
| `RATE_REGISTER_IP_MAX` | `10` | Registration attempts allowed per IP per hour. |
| `RATE_API_PER_MIN` | `1000` | Requests per IP per minute across the whole `/api`. |
| `TRUST_PROXY` | `loopback` | Whose `X-Forwarded-*` headers are believed. The gateway on loopback overwrites them with the real client address, host and scheme; nobody else can set them. `false` ignores them entirely. |
| `PUBLIC_ORIGINS` | *(empty)* | Extra browser origins allowed to send writes, besides the one the gateway was reached on. Rarely needed. |
| `ENABLE_HSTS` | `false` | Sends `Strict-Transport-Security` on API responses (the gateway already does in production). |

The session-lifetime text on the Account page states the defaults (15 minutes / 12 hours); update it if you change them.

## AI server (`AI/`, Python)

| Variable | Default | Description |
|---|---|---|
| `HOST` | `127.0.0.1` | Bind address. Keep it on loopback: only the API talks to it. |
| `PORT` | `5000` | HTTP port. |
| `AI_SERVER_TOKEN` | *(required)* | Shared secret, 32+ characters. The server refuses to start without it. |
| `CORS_ORIGINS` | *(empty = CORS off)* | Comma-separated origins. Browsers never call the AI server, so leave it empty. |
| `PG_DSN` | `postgresql://postgres:mysecretpassword@localhost:5432/factory_manager` | Postgres connection string (the start scripts set it). Empty disables database writes. |
| `DEVICE` | auto (`cuda` if available, else `cpu`) | PyTorch device. |
| `ENABLE_ACTION_MODEL` | `1` | Load the action classifier (`0` to disable). |
| `TOOL_CONF_MIN` | `0.60` | Minimum confidence to trust the tool classifier. |
| `POSE_CONF` | `0.35` | YOLO pose detection threshold. |
| `POSE_IOU` | `0.50` | YOLO pose NMS IoU threshold. |
| `SEG_CONF` | `0.25` | Segmentation (privacy blur) detection threshold. |
| `SEG_INFER_EVERY` | `3` | Run segmentation every N frames. |
| `JPEG_QUALITY` | `75` | Stream JPEG quality (1-100). |
| `PROCESS_WIDTH` | `1280` | Frames wider than this are downscaled before processing (`0` keeps native resolution). |
| `STREAM_FPS` | `30` | Maximum stream frame rate. |
| `INIT_CAMERAS` | *(empty)* | Cameras to start at boot: comma-separated `id:source` pairs. Cameras added in the dashboard are registered by the API instead, and only their owner can see them. |
| `N8N_ENABLED` | `0` | Forward events to n8n (`1` to enable). See [n8n](../integrations/n8n.md). |
| `N8N_URL` | `http://localhost:5678/webhook/work-monitor` | n8n webhook URL. |
| `SEND_EVERY_SEC` | `1.0` | Minimum seconds between two n8n batches per camera. |
