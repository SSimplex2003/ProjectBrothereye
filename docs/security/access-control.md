# Access Control and Data

Who can see and change what, the one file upload BrotherEye accepts, and why SQL injection does not apply.

## Organizations and roles

Every account belongs to exactly one **organization**, and every row of data (cameras, stations, shifts,
planning, cycle templates and steps, alerts, activity and cycle logs) carries the organization it belongs to
(migration `007_organizations.sql`). Organizations never see each other's data.

| Role | Who | Read | Write (POST/PUT/PATCH/DELETE) | Members page |
|---|---|---|---|---|
| `admin` | the person who registered the organization; exactly one per organization | yes | yes | yes |
| `viewer` | someone the admin invited by email | stations, planning, cycle templates, alerts, history; **cameras only if the admin allows it** | alerts (change status, flag one, re-check), the schedule CSV upload, their own dashboard layout; `403` for everything else | no |

There is no other role and nobody can be promoted: a unique index allows one admin per organization. Roles and
organization are checked by the API on every request (`auth/middleware.js` → `requireWriteRole`, `requireRole`,
`hasCameraAccess`). The dashboard hides the controls a viewer cannot use (add/edit/delete buttons, the Members
page, camera pages), but the API is the authority.

What a viewer may change is an explicit list in `auth/middleware.js` (`VIEWER_WRITES`):

| Method | Path |
|---|---|
| `PUT` | `/api/alerts/<id>/status` |
| `POST` | `/api/alerts`, `/api/alerts/recompute` |
| `POST` | `/api/planning/import-csv` (fills in existing stations only; an unknown station is reported, never created) |
| `POST/PUT/DELETE` | `/api/dashboard/widgets...` (their own layout) |

The CSV export on History is built in the browser from data the viewer can already read.

**Camera access.** A viewer sees no camera, video, snapshot or camera event until the organization's admin turns
on **Cameras** for them on the Members page (`PATCH /api/users/<id> {"can_view_cameras": true}`, migration
`008_viewer_camera_access.sql`). Without it `/api/cameras*` and every `/api/stream/*` route answer `403`, and
stations come back with `camera_id`, `camera_name` and the stream URLs set to `null`. A viewer can ask for access
(`POST /api/auth/camera-access/request`, body `{}`); the admin sees it as **Requested** on Members. A request
grants nothing by itself. Access is checked on every request, so removing it applies at once, and any video
stream the viewer still has open is cut (`backend/live-streams.js`); deactivating or removing the viewer does the
same. Even with access, a viewer never gets the camera's source URL or the raw RTSP feed and cannot add, edit or
delete cameras.

## Organization isolation

Every data route filters by `req.user.organization_id`, which comes from the server-side session, never from the
request (`backend/server.js`, `backend/streams.js`).

| Request | Own organization | Another organization |
|---|---|---|
| `GET` lists (`/api/cameras`, `/api/stations`, `/api/shifts`, `/api/planning`, `/api/cycle-templates`, `/api/alerts`, `/api/workers`, `/api/activity`, `/api/summary`, `/api/stream/cameras`, `/api/stream/events`) | listed | not listed |
| `GET/PUT/DELETE` on an id (`/api/cameras/:id`, `/api/stations/:id`, ...), video, snapshot, RTSP, events | works | `404`, exactly like an id that does not exist |
| `station_id`, `shift_id`, `cycle_template_id`, `camera_id` in a request body | allowed | `400 Unknown <kind>` |
| CSV import, alert recompute | only the organization's stations, shifts, plans and activity | never touched |

Station and camera names are unique per organization, so two organizations can both have a "Station 1".

**Cameras.** The AI server knows each camera by `cameras.ai_id`: `o<organization>_<name>` for new cameras, the
plain name for cameras that existed before organizations (so trained workflow files still match). The API maps
`ai_id` back to the camera name in events, and database triggers stamp the organization onto rows the AI server
writes, so the AI server needs no changes.

- The camera's source URL (which may contain the camera's own username and password) is returned only to the
  organization's admin. Viewers never get `source`, `stream_url` or the raw `/api/stream/rtsp/<name>` feed
  (`403`). Video goes through `/api/stream/video/<name>`, for the admin and for viewers the admin gave camera
  access. The AI server's log shows camera sources with the username and password replaced by `***`.
- A camera source must not point the AI server at this machine or at link-local / cloud-metadata addresses:
  `localhost`, `127.0.0.0/8`, `0.0.0.0`, `::1`, `169.254.0.0/16`, `fe80::/10` and multicast are refused, also when
  written as `2130706433` or `0x7f.1` or reached through a public name that resolves there (`backend/camera-source.js`).
  Private LAN addresses stay allowed, since that is where IP cameras live. A name that does not resolve when the
  camera is saved is accepted, so DNS that changes later (rebinding) is not covered.
- A station may only reference one of its organization's cameras, and its stream URL must be a relay path
  (`/api/stream/video/<name>` or `/api/stream/rtsp/<name>`).

**Existing data.** On an existing database, migration 007 gives the oldest admin a new organization that keeps all
existing data; every other existing account becomes the admin of its own empty organization, and operators become
viewers. Rows without an organization (for example from seed SQL on a fresh install) are visible to nobody.

Dashboard widgets are per user too: the API always uses the signed-in user's id and ignores any `user_id` the
client sends.

## Uploads: CSV only

The planning import (`POST /api/planning/import-csv`, admin only) is the **only** endpoint that accepts a
file. Every other endpoint accepts `application/json` bodies only; anything else - XML, `multipart/form-data`,
form posts, `text/plain`, `application/octet-stream` - is refused with `415` before a handler runs
(`auth/index.js` → `contentTypeGuard`). There is no endpoint that accepts PHP, scripts, images or archives, and no
code path that writes an uploaded file to disk.

The CSV endpoint checks, in this order (`backend/csv-import.js`):

| Check | Rule | Failure |
|---|---|---|
| Content type | exactly `text/csv` | `415` |
| File name (`X-File-Name`) | plain name, exactly one dot, ends in `.csv` (`plan.php.csv`, `plan.csv.php`, `../plan.csv`, `.csv` are refused) | `415` |
| Size | at most 1 MB (the body parser stops reading beyond that) | `413` |
| Signature sniffing | the start of the file must not look like XML, HTML/SVG, PHP (`<?php`, `<?=`), a script, a shebang, PDF, Windows/ELF executable, ZIP/Office, gzip, an image or JSON | `415` |
| Encoding | valid UTF-8, no NUL or other control bytes | `415` |
| Content | no `<?php`, `<?=`, `<script` or `<?xml` anywhere, and no `<` or `>` character at all (a planning sheet never needs them), so no HTML, SVG or script fragment can be imported | `415` |
| Structure | RFC 4180 CSV (quoted fields, `""` escapes); a stray quote is an error; at most 5,000 rows | `400` / `413` |
| Header | must contain `date` and `station` columns (`operator`, `shift number` optional) | `400` |
| Each row | ISO date that exists, station 1-100 characters, operator up to 100, shift number 1-9 | row skipped, reported |
| Formula injection | a cell starting with `=`, `+`, `-`, `@`, tab or CR is refused, so a later export opened in Excel cannot run anything | row skipped, reported |

The dashboard validates the name, browser-reported type and size first for a quick error message, then asks the
server for a dry run (`?dry_run=1`) and shows exactly the rows the server will import. Confirming sends the same
file again without `dry_run`. Browsers report `.csv` files as `text/csv` or, on Windows with Excel,
`application/vnd.ms-excel`; the dashboard accepts both and always sends `text/csv`.

XML is not accepted anywhere: not as an upload, not as a request body. There is no XML parser in the request path,
so XXE and similar attacks have nothing to target.

## SQL injection

Every query is parameterised: values travel separately from the SQL text (`pool.query(sql, [values])` in Node,
`cursor.execute(sql, params)` in Python), so input can never change a query's structure. This was checked for the
whole API:

- no query is assembled from request data; the only interpolations are a fixed column list in `streams.js`;
- the queries with optional filters (`/api/alerts`, `/api/cycle-templates`) append placeholders (`$2`, `$3`), not values;
- inputs are also validated before they reach SQL (zod schemas for auth, the camera-name pattern, ISO dates, ids).

The security suite sends classic payloads (`' OR '1'='1' --` as email and password, `x'; DROP TABLE users; --` as a
camera name, `1 OR 1=1` as an id, a quote in a date filter) and checks that none returns data or succeeds.
Logging in as another user needs that user's password (and code, with 2FA): see [Authentication](authentication.md).

## Hidden assets

- The AI server has no pages: its old HTML dashboard was removed, and every route, `/api/docs` included, requires
  the token.
- Pages and files in `public/` are behind sign-in (`proxy.ts`). Only `/`, `/login`, `/cookies`, the app icon and
  Next's own build chunks (`/_next/static/…`) are served to visitors without a session.
- No source maps are produced for the browser (`productionBrowserSourceMaps: false`) and the gateway refuses `.map`
  requests.
- Directory listings do not exist: neither the gateway, Next.js nor Express serves directories.
- The gateway refuses dotfiles, server-side script extensions and source files (see [Network and TLS](network-and-tls.md#the-gateway-frontendservermjs)).
