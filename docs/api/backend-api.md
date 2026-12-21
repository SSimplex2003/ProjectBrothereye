# Backend API (Express)

Base URL: the HTTPS gateway, `https://localhost:8443` (or the address you published with `start-prod.ps1 -Lan`).
The API itself listens on `127.0.0.1:3001` and is reached only through the gateway. Code:
`frontend/backend/server.js` (data routes), `frontend/backend/streams.js` (cameras and video),
`frontend/backend/csv-import.js` (CSV upload) and `frontend/backend/auth/routes.js` (auth, invitations, members
and organization).

## Conventions

- JSON in, JSON out. Request bodies must be `Content-Type: application/json` (the CSV import takes `text/csv`);
  anything else is `415 Unsupported content type`. Errors are `{ "error": "<message>" }`; validation errors add
  `"errors": [{ "field", "message" }]` with status `422`.
- **Authentication**: send the session cookie (browsers: `credentials: "include"`). Without a valid session
  every route except those marked *public* returns `401 Authentication required`.
- **Same origin**: writes must come from the gateway's own origin (`Origin` header, `Sec-Fetch-Site`), otherwise
  `403 Cross-site request blocked`. There are no CORS headers.
- **CSRF**: every `POST`, `PUT`, `PATCH` and `DELETE` needs `X-CSRF-Token`, otherwise `403 Invalid CSRF token`.
  Login and register use the pre-session token from `GET /api/auth/csrf`; everything else uses the session token
  from `/login` or `/me`. See [Sessions, cookies and CSRF](../security/sessions-and-cookies.md).
- **Organization**: every data route works only on the signed-in user's organization. Another organization's ids
  answer `404`, and its ids in a request body `400 Unknown <kind>`.
- **Roles**: `GET` routes need any role. Non-`GET` data routes need `admin`
  (`403 Your role does not allow this action`); the only exception is `/api/dashboard/widgets`, which is per user.
  `/api/users` needs `admin`.
- **Rate limits** return `429` with `Retry-After`; see [Rate limiting](../security/rate-limiting.md).
- Every response has `X-Request-ID`.

## Authentication — `/api/auth`

| Method | Path | Auth | Body | Success |
|---|---|---|---|---|
| GET | `/api/auth/config` | public | — | `200 { registration_open, password_min_length, password_max_length }` |
| GET | `/api/auth/csrf` | public | — | `200 { csrf_token }`, sets the `__Host-be_csrf` cookie |
| POST | `/api/auth/register` | public + pre-session CSRF | `{ organization_name, email, password }` | `201 { user, csrf_token }`: new organization, signed in as its admin |
| POST | `/api/auth/login` | public + pre-session CSRF | `{ email, password, account_type?, totp_code? }` | `200 { user, csrf_token }`, sets the `__Host-be_sid` cookie |
| POST | `/api/auth/invite/inspect` | public + pre-session CSRF | `{ token }` | `200 { email, organization_name, expires_at }` |
| POST | `/api/auth/invite/accept` | public + pre-session CSRF | `{ token, password }` | `201 { user, csrf_token }`: viewer created and signed in |
| GET | `/api/auth/me` | session | — | `200 { user, csrf_token }` |
| POST | `/api/auth/logout` | session + CSRF | — | `204`, clears the cookie |
| POST | `/api/auth/logout-all` | session + CSRF | — | `204`, ends every session of the user |
| POST | `/api/auth/password` | session + CSRF | `{ current_password, new_password }` | `204`, ends the user's other sessions |
| POST | `/api/auth/mfa/setup` | session + CSRF | — | `200 { secret, otpauth_uri }` |
| POST | `/api/auth/mfa/enable` | session + CSRF | `{ code }` | `204` |
| POST | `/api/auth/mfa/disable` | session + CSRF | `{ code }` | `204` |

`user` is `{ id, email, role, mfa_enabled, organization: { id, name } }`; `role` is `admin` or `viewer`, and
`account_type` must match it.

Error responses:

| Route | Status | When |
|---|---|---|
| register | `403` | Registration of new organizations closed (`ALLOW_REGISTRATION=false`) |
| register, invite/accept | `409` | Email already registered |
| invite/inspect, invite/accept | `400` | Unknown, used, revoked, expired or forged token: always `This invitation link is invalid or has expired` |
| register, login | `422` | Invalid email, password length, code format or unknown field |
| login | `401` | Any wrong credential, wrong `account_type`, inactive account or bad code: always `Invalid email, password or authentication code` |
| password | `400` | Current password wrong |
| mfa/enable, mfa/disable | `400` | Wrong code |
| mfa/setup, mfa/enable | `409` | Two-factor already on |
| mfa/disable | `409` | Two-factor not on |
| login, register, invite, password, mfa | `429` | Rate limited |

### Example: signing in with curl

```bash
B=https://localhost:8443; C="--cacert certs/ca.crt --ssl-no-revoke"   # --ssl-no-revoke: Windows curl only
# 1. pre-session CSRF token (stored in the cookie jar and printed)
curl -s $C -c jar.txt $B/api/auth/csrf
# 2. log in with that token (Origin must be the gateway's own)
curl -s $C -b jar.txt -c jar.txt -X POST $B/api/auth/login \
  -H "Origin: $B" -H "Content-Type: application/json" -H "X-CSRF-Token: <csrf_token from step 1>" \
  -d '{"email":"admin@example.com","password":"<password>"}'
# 3. authenticated read
curl -s $C -b jar.txt $B/api/cameras
```

Writes from curl need the `csrf_token` returned by step 2 in `X-CSRF-Token`, and the `Origin` header.

## Members — `/api/users` (admin, own organization only)

| Method | Path | Body | Success |
|---|---|---|---|
| GET | `/api/users` | — | `200 { members: [{ id, email, role, is_active, mfa_enabled, created_at, last_login_at }], invitations: [{ id, email, created_at, expires_at }], mail_configured }` |
| POST | `/api/users/invite` | `{ email }` | `201 { invitation, emailed, invite_url?, mail_error? }`; `invite_url` only when the mail was not sent |
| DELETE | `/api/users/invites/:id` | — | `204`, the invitation is revoked |
| PATCH | `/api/users/:id` | `{ is_active }` | `200` updated viewer; their sessions are ended |
| DELETE | `/api/users/:id` | — | `204`, viewer, their sessions and dashboard layout removed |

Only viewers of your own organization can be changed: your own id returns `400`; an admin, an unknown id or
another organization's user returns `404`. Inviting someone who is already a member returns `409`.

## Organization — `/api/organization`

| Method | Path | Auth | Body | Success |
|---|---|---|---|---|
| GET | `/api/organization` | any member | — | `200 { id, name, created_at, member_count }` |
| PATCH | `/api/organization` | admin + CSRF | `{ name }` (2–120 characters) | `200` the organization |

## Health

| Method | Path | Auth | Response |
|---|---|---|---|
| GET | `/api/health` | public | `{ status: "ok", timestamp }` |

## Data routes

All need a session and work only on the caller's organization. Rows marked *write* need `admin` and the CSRF
token.

| Area | Routes |
|---|---|
| Cameras | `GET /api/cameras`, `GET /api/cameras/:id`; *write*: `POST /api/cameras`, `PUT /api/cameras/:id`, `DELETE /api/cameras/:id`. See [Camera and video routes](#camera-and-video-routes--apistream). |
| Workers and activity | `GET /api/workers`, `GET /api/workers/current`, `GET /api/activity?worker_name=&date=` (or `start_date`/`end_date`), `GET /api/summary?date=` (or `start_date`/`end_date`) |
| Stations | `GET /api/stations`, `GET /api/stations/:id` (camera fields are `null` unless the camera is yours); *write*: `POST /api/stations`, `PUT /api/stations/:id`, `DELETE /api/stations/:id` |
| Shifts | `GET /api/shifts`; *write*: `POST /api/shifts`, `PUT /api/shifts/:id`, `DELETE /api/shifts/:id` |
| Planning | `GET /api/planning?date=`; *write*: `POST /api/planning`, `POST /api/planning/import-csv[?dry_run=1]` (see below), `DELETE /api/planning/:id` |
| Cycle templates | `GET /api/cycle-templates[?station_type=]`, `GET /api/cycle-templates/:id/steps`; *write*: `POST /api/cycle-templates`, `PUT /api/cycle-templates/:id`, `DELETE /api/cycle-templates/:id`, `POST /api/cycle-templates/:id/steps`, `PUT /api/cycle-steps/:id`, `DELETE /api/cycle-steps/:id` |
| Alerts | `GET /api/alerts?date=&status=`; *write*: `POST /api/alerts`, `PUT /api/alerts/:id/status`, `POST /api/alerts/recompute` (planning alerts from status intervals and `cycle_logs`: MissingOperator, OperatorNotRegistered, OperatorNotPresent (only when known AWAY/checked out, never when unobserved), OvertimeAlert, CycleTooSlow, FastCycleRecord; inactivity and stale-data alerts come from the AI and the watchdog) |
| Operators (registered people) | `GET /api/operators[?include_archived=1]`, `GET /api/operators/:id/summary\|timeline\|transitions\|actions?date=`, `GET /api/operators/:id/breaks`; *write*: `POST /api/operators` (409 on duplicate name), `PATCH /api/operators/:id`, `DELETE /api/operators/:id[?erase=1]`, `POST /api/operators/:id/breaks/start\|breaks/end\|check-in\|check-out`, `PUT /api/breaks/:id` `{action: confirm\|reject}`, `POST /api/operators/:id/corrections`. Totals come from status intervals: `active + idle + break + away + unknown = elapsed`. See [docs/ai/overhaul.md](../ai/overhaul.md). |
| Self-service breaks | `GET /api/me/operator` (the operator linked to your account, or `{ operator: null }`); `POST /api/me/breaks/start` `{break_type}`, `POST /api/me/breaks/end`. Allowed for viewers, but only for the operator the administrator linked to their own account (`PATCH /api/operators/:id {user_id}`, admin only; one account per operator). Audited as `user:<id>`, reason "… by the operator". |
| Monitoring settings | `GET /api/monitoring-settings`; *write*: `PUT /api/monitoring-settings` (see [docs/ai/monitoring-settings.md](../ai/monitoring-settings.md)) |
| System health | `GET /api/system/health` (camera heartbeats, open technical incidents) |
| Dashboard widgets (own only) | `GET /api/dashboard/widgets`; *write*: `POST /api/dashboard/widgets`, `PUT /api/dashboard/widgets/bulk-reorder`, `PUT /api/dashboard/widgets/:id`, `DELETE /api/dashboard/widgets/:id` |

The dashboard's typed client for these routes is `frontend/lib/api.ts`. It also contains functions for
`GET /api/workers/:name/schedule`, `GET /api/workers/:name/cycle-records` and `GET /api/workers/overtime`,
which the backend does **not** implement (they return `404`).

## Planning CSV import

`POST /api/planning/import-csv` (operator or admin) is the only upload. Send the file's bytes as the body with
`Content-Type: text/csv` and the file name in `X-File-Name`. With `?dry_run=1` nothing is written.

```
date,operator,station,shift number
2026-12-18,Ana Pop,Assembly 1,1
2026-12-18,,Assembly 2,2
```

Columns: `date` (ISO, required), `station` (required), `operator` (optional, empty = unassigned), `shift number`
(optional, 1-9, default 1). Header names are case-insensitive; also accepted: `plan date`, `station name`,
`operator name`, `worker`, `worker name`, `shift`, `shift no`. Unknown stations are created.

Responses: dry run `200 { file, rows: [...], errors: [...] }`; import
`200 { success, imported, stations_created, errors: [...] }`, where `errors` lists skipped rows (at most 20). Rejections: `415` (type, name,
sniffed content, encoding), `413` (over 1 MB or 5,000 rows), `400` (malformed CSV, missing columns, no valid rows).
Every rule: [Uploads: CSV only](../security/access-control.md#uploads-csv-only).

## Camera and video routes — `/api/stream`

All need a session and only ever show **your own** cameras; another user's camera is `404`. `:id` is the camera
name. Writes need operator or admin.

| Method | Path | Does |
|---|---|---|
| GET | `/api/stream/cameras` | Your cameras with live status from the AI server (registers any that the AI server lost) |
| POST | `/api/stream/cameras` | `{ name, stream_url }`: saves the camera as yours and starts it on the AI server |
| GET | `/api/stream/cameras/:id` | One camera with status |
| PUT | `/api/stream/cameras/:id` | Change `stream_url`; restarts it on the AI server |
| DELETE | `/api/stream/cameras/:id` | Removes it from the AI server and the database |
| GET | `/api/stream/video/:id` | Annotated, privacy-blurred MJPEG (`multipart/x-mixed-replace`) relayed from the AI server |
| GET | `/api/stream/snapshot/:id` | One JPEG |
| GET | `/api/stream/rtsp/:id` | The camera's raw source converted to MJPEG by ffmpeg, from the URL stored for it (no URL parameter) |
| GET | `/api/stream/events`, `/api/stream/events/:id` | Recent events of your cameras |
| GET | `/api/stream/health` | AI server reachability |

Use the video routes directly in an `<img src>`; the session cookie authenticates them. If the AI server is down or
its token is wrong, the routes answer `503`.
