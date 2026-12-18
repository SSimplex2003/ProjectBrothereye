# Organizations

BrotherEye is multi-tenant: every account and every row of data belongs to one organization, and organizations
never see each other's data. This page is the design summary and a map of where each piece lives. The user-facing
rules are in [Authentication](../security/authentication.md) and [Access control](../security/access-control.md).

## The model

- Registering creates a new, empty **organization**. The person who registers is its **administrator**, and the
  only one: a unique index allows exactly one admin per organization, and nobody can be promoted.
- The administrator adds and edits cameras, stations, shifts, planning, cycle templates and alerts, and invites
  viewers.
- **Viewers** join only through a single-use email invitation (magic link). They read their organization's
  stations, cycle times, planning, alerts and history; the only thing they can change is their own dashboard
  layout (plus their password and two-factor). They may watch the AI-annotated video but never get a camera's
  source URL or the raw RTSP feed.
- The sign-in page has two entry points, *Organization admin* and *Viewer*, plus *Register organization*.

## Where it is implemented

| Piece | Files |
|---|---|
| Schema and conversion of an existing database | `frontend/scripts/007_organizations.sql` (runs at start-up through `ensureAuthSchema`, safe to run again) |
| Configuration (`INVITE_TTL_HOURS`, `APP_URL`, `SMTP_*`, invite rate limits) | `backend/auth/config.js` |
| Invitation mail (nodemailer, STARTTLS required, link never logged) | `backend/auth/mailer.js` |
| Session carries `organization_id` / `organization_name` | `backend/auth/sessions.js` |
| Register, login `account_type`, invite inspect/accept, members, organization | `backend/auth/routes.js` |
| Roles `viewer < admin`, writes admin-only except dashboard widgets | `backend/auth/middleware.js` |
| Every data route scoped to `req.user.organization_id`; body references checked (`checkRefs`) | `backend/server.js` |
| Cameras by `(organization_id, name)`, `ai_id` for the AI server, viewers without `source` / RTSP | `backend/streams.js` |
| Browser client: roles, `canEdit`, register / invite / members / organization calls | `frontend/lib/auth-client.ts` |
| Pages: sign-in tabs and registration, `/invite`, Members, organization on Account | `app/login`, `app/invite`, `app/users`, `app/account` |
| Viewer UI | add/edit/delete hidden; alert controls and the schedule CSV upload enabled; camera pages replaced by an "Ask for camera access" card unless the admin allowed cameras |

### Migration 007 in short

- Adds the `organizations` and `invitations` tables (invite tokens stored only as SHA-256).
- Adds `organization_id` to users, cameras, stations, shifts, station_plan, cycle_templates, alerts,
  activity_state, activity_logs, cycle_logs and workflow_cycles (creating the last two if they are missing).
- Converts an existing database once: the oldest admin's new organization keeps all existing data, every other
  account becomes admin of its own empty organization, and operators become viewers.
- Station and camera names become unique per organization.
- `cameras.ai_id` is the id the AI server uses: `o<org>_<name>` for new cameras; existing cameras keep their name so
  trained workflow files still match. Triggers stamp the organization onto rows the AI server writes, found from the
  camera id or the `<camera>_Op<n>` operator id, so the AI server needs no changes.

## Tests

- `frontend/backend/tests/auth.e2e.mjs` (239 checks): two organizations, each with an admin and an invited viewer;
  isolation of every table and route, invitations (single use, revoked, expired, forged, existing email), viewers
  read-only and without camera URLs, no second admin, rate limits.
- `frontend/backend/tests/attacks.e2e.mjs` (248 checks against the API alone): three organizations and an invited
  viewer; forged invitation tokens and the new routes added to the protected-route list.
- `frontend/backend/tests/static-scan.mjs`: allows the fixed `COLS` and `MEMBER_COLS` column lists in SQL.

See [Testing](testing.md) for how to run them.

## Notes from the live walkthrough (2026-12-18)

Run on the dev stack with two organizations, an IP camera and a USB webcam both named `camera-1`, viewers in each,
and a third organization as intruder. Fixed along the way:

- Migration 006 handed cameras with no owner to the oldest admin on every API start, so the first organization to
  register could receive pre-existing cameras with their credentials. It now only does that while upgrading a
  database that has no organizations yet.
- Camera sources could point the AI server at loopback or metadata addresses (SSRF); now refused.
- The invitation token is removed from the address bar as soon as `/invite` reads it.
- `/api/stream/health` passes `db_enabled` again (the "DB" indicator was always red).
- Dialogs scroll when taller than the window; the camera-id input pattern is valid in current browsers.

## Not done / possible follow-ups

- Rows with no organization (for example inserted by seed SQL on a fresh install after migration 007) are visible
  to nobody. A helper such as `scripts/assign-orphan-data.js --email <admin email>` that hands them to an
  organization was planned as optional and is not written yet.
- Viewers see cameras only when the admin turns on **Cameras** for them on Members; see
  [access control](../security/access-control.md).
