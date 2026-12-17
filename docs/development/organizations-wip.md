# Organizations: work in progress

**Status:** partly done on branch `security`. This page lists what is already in place and what is still left.

## The model we are building

**Organizations and roles**
- Registering creates a new, empty **organization**. The person who registers is its **administrator**, and the only one: each organization has exactly one admin.
- There is no operator role, and nobody can be promoted to admin.

**What the administrator does**
- Adds and edits cameras, stations, shifts, planning, cycle templates and alerts.
- Invites viewers.

**Viewers**
- Viewers join **only through an email invitation**. The admin sends a single-use magic link; the viewer opens it and sets a password (2FA stays available).
- There is no other way in.
- Viewers see their organization's stations, cycle times, planning, alerts and history, read-only. The only thing they can change is their own dashboard layout.

**Isolation and sign-in**
- Organizations never see each other's data.
- The sign-in page has two entry points, *Organization admin* and *Viewer*, plus *Register organization*.

## Done

**Migration `frontend/scripts/007_organizations.sql`**
- Runs at backend start-up through `ensureAuthSchema`, and is safe to run again.
- Adds the `organizations` and `invitations` tables (invite tokens are stored only as a SHA-256 hash).
- Adds `organization_id` to users, cameras, stations, shifts, station_plan, cycle_templates, alerts, activity_state, activity_logs, cycle_logs and workflow_cycles.
- Converts an existing database once:
  - The oldest admin's new organization keeps all existing data.
  - Every other existing account becomes admin of its own empty organization.
  - Operators become viewers.
- Roles are now `admin` and `viewer`, with a unique index allowing one admin per organization.
- Station and camera names are unique per organization instead of globally.
- `cameras.ai_id` is the camera id the AI server uses. It is unique across organizations: new cameras get `o<org>_<name>`, and existing cameras keep their name so trained workflow files still match.
- Triggers stamp the organization onto rows the AI server writes, found from the camera id or the `<camera>_Op<n>` operator id. The AI server needs no changes.
- Tested on a copy of the local database: run twice, then checked that existing data belongs to the first admin's organization.

**Backend auth**
- `auth/config.js`:
  - Removed `REGISTRATION_REQUIRES_APPROVAL`.
  - Added `INVITE_TTL_HOURS` (default 72) and `APP_URL`.
  - Added SMTP settings: `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM`, and `SMTP_TLS_MIN_VERSION` (TLS 1.3 by default).
  - Added the invite rate limits.
- `auth/mailer.js` (new): sends invitations with nodemailer, STARTTLS required. When SMTP is not configured it sends nothing and the admin is shown the link. The link is never logged.
- `auth/sessions.js`: the session now carries `organization_id` and `organization_name`.
- `auth/middleware.js`:
  - Roles are `viewer < admin`.
  - Every write is admin-only, except `/api/dashboard/widgets`, which is personal.
- `nodemailer` was added to `backend/package.json`.

## Left to do

### 1. Auth routes (`backend/auth/routes.js`)

**Accounts**
- `POST /api/auth/register` takes `{ organization_name, email, password }`. In one transaction it creates the organization and its admin user, then signs them in. Remove the first-user-admin logic and the camera adoption.
- `POST /api/auth/login` takes an optional `account_type: "admin" | "viewer"`. A mismatch gives the same generic error as a wrong password.
- `GET /api/auth/config`: drop `first_user` and `approval_required`.
- `publicUser()` should return `organization: { id, name }`.

**Invites (no sign-in needed; rate-limited per IP)**
- `POST /api/auth/invite/inspect { token }` returns `{ email, organization_name }`.
- `POST /api/auth/invite/accept { token, password }` creates the viewer and signs them in.
  - The token is single-use, through an atomic `UPDATE ... WHERE accepted_at IS NULL AND revoked_at IS NULL AND expires_at > NOW() RETURNING`.
  - Accepting fails if the email already has an account.

**Users router (admin only, own organization only)**
- `GET /api/users`: members plus pending invitations.
- `POST /api/users/invite { email }`:
  - Revokes any earlier pending invite for that email.
  - Sends the mail, or returns `invite_url` when SMTP is off.
  - The link is `<APP_URL or gateway origin>/invite#token=…`. Putting the token in the fragment keeps it out of logs and the Referer header.
- `DELETE /api/users/invites/:id`: revoke an invitation.
- `PATCH /api/users/:id { is_active }`: viewers only. Remove role changes.
- `DELETE /api/users/:id`: remove a viewer and end their sessions.

**Organization router**
- `GET /api/organization` for any member, and `PATCH /api/organization { name }` for the admin only.

### 2. Scope every data route to `req.user.organization_id` (`backend/server.js`, `backend/streams.js`)

Until this is done, **new organizations still see all data**: the routes are not scoped yet.

**Main tables**
- **Cameras:** filter by organization instead of `owner_user_id`.
- **Stations:** add `WHERE organization_id = $org` to every SELECT, UPDATE and DELETE, and set `organization_id` on every INSERT.
- **Shifts, planning and cycle templates:** the same.
- **Cycle steps:** through their template's organization.
- **Alerts:** the same as stations.

**Cross-references**
- `station_id`, `shift_id`, `cycle_template_id` and `camera_id` in request bodies must belong to the same organization; otherwise answer 400 or 404.

**Imports and calculated data**
- **CSV import:** look up and create stations and shifts only inside the organization. `ON CONFLICT (name)` becomes `(organization_id, name)`.
- **Alert recompute:** use only the organization's stations, shifts, plans and activity.
- **Workers, activity and summary:** filter `activity_*` and `station_plan` by organization, and remove the hard-coded fallback list of names in `/api/workers`.

**Camera streams (`streams.js`)**
- Look cameras up by `(organization_id, name)`.
- Send `cameras.ai_id` to the AI server. New cameras get `ai_id = 'o' || org || '_' || name`.
- Map `ai_id` back to `name` in events.
- Viewers may watch the AI-annotated video, read-only. They never get `stream_url`, `source` or the raw `/rtsp` feed. Turning viewer video off entirely is a one-line change.
- Remove `hideForeignCamera` and `ownedCameraNames`: cameras are now shared within the organization.

### 3. Frontend

**Sign-in and invites**
- `/login`:
  - Tabs for *Organization admin* and *Viewer*, plus *Register organization* (organization name, email, password).
  - No other sign-up path.
  - Remove the "first user" and "pending approval" text.
- `/invite` (new, public):
  - Reads the token from `location.hash`, calls inspect, and shows the organization and email.
  - Takes a password and confirmation, then calls accept and opens the dashboard.
  - Add `/invite` to `PUBLIC_PATHS` in `lib/auth-client.ts` and to the public paths in `proxy.ts`.

**Admin pages**
- `/users`:
  - Shows the organization's members and an invite-by-email form with pending invites (revoke).
  - Viewers can be deactivated or removed.
  - Remove the role selector and the operator option.

**Roles in the rest of the UI**
- `lib/auth-client.ts`:
  - `Role = "admin" | "viewer"`; `SessionUser.organization`.
  - New functions for register, login, invite and users.
- **Hide write controls for viewers:** on stations, cameras, shifts, planning (CSV import), cycles and alerts. `planning/page.tsx` still checks for `"operator"`.
- **Labels:** the sidebar and the account page show the organization name and the role as *Administrator* or *Viewer*.

### 4. Tests

**`auth.e2e.mjs` and `attacks.e2e.mjs`**
- Move from alice, bob and carol as operators to two organizations, each with an admin and an invited viewer.

**New checks: isolation between organizations**
- Organization B cannot list, read, update or delete A's stations, cameras, shifts, plans, templates, steps or alerts.
- B cannot import a CSV into A, or reference A's ids in its own bodies.
- B gets no A activity and no A stream.

**New checks: invites**
- Accepting the same token twice fails.
- An expired token, a revoked token or a forged token fails.
- An email that already has an account cannot accept.
- Inspecting or accepting is rate-limited.
- A viewer cannot invite, cannot write, and cannot see camera URLs.
- No second admin can exist.

Then run every suite: `auth`, `attacks`, `static`, the AI server auth test, and `npm run build`.

### 5. Local data and docs

- Check the local database after restart: your account's organization owns all existing stations and cameras, and the second test account has its own empty organization. The migration does this automatically; nothing needs to be hard-coded.
- Optional: `scripts/assign-orphan-data.js --email <admin email>` hands rows with no organization (for example from seed SQL on a fresh install) to an organization.
- Update `docs/security/access-control.md`, `docs/api/*`, `docs/getting-started/*` and `docs/deployment/production.md` (SMTP variables), and `README.md`.

## Known state of this commit

- Existing accounts can sign in, because migration 007 runs at start-up and gives every account an organization.
- **Registering a new account is broken.** Registration still inserts a user with no organization, and sessions require one. Step 1 fixes this.
- Data is not yet isolated between organizations (step 2).
