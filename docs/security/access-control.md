# Access Control and Data

Who can see and change what, the one file upload BrotherEye accepts, and why SQL injection does not apply.

## Roles

| Role | Read | Write (POST/PUT/PATCH/DELETE) | Users page |
|---|---|---|---|
| `viewer` | yes | no (`403 Your role does not allow this action`) | no |
| `operator` | yes | yes | no |
| `admin` | yes | yes | yes |

Roles are checked by the API on every request (`auth/middleware.js` → `requireWriteRole`, `requireRole`). The
dashboard hides controls a role cannot use (for example the CSV import for viewers), but the API is the authority.

## Camera ownership

Each camera belongs to the account that added it (`cameras.owner_user_id`, migration `006_camera_owner.sql`).
**Nobody else can see it - including admins.**

| Request | For the owner | For anyone else |
|---|---|---|
| `GET /api/cameras`, `GET /api/stream/cameras` | listed | not listed |
| `GET/PUT/DELETE /api/cameras/:id`, `/api/stream/cameras/:id` | works | `404 Camera not found` |
| `GET /api/stream/video/:id`, `/snapshot/:id`, `/rtsp/:id` | video | `404` |
| `GET /api/stream/events`, `/events/:id` | the camera's events | filtered out / `404` |
| `GET /api/stations`, `/api/stations/:id` | `camera_id`, `camera_name`, stream URL | those fields are `null` |
| `POST/PUT /api/stations` with `camera_id` or `camera_stream_url` | allowed | `400 Unknown camera` |

Another user's camera answers exactly like a camera that does not exist, so camera names cannot be probed.

- The camera's source URL (which may contain the camera's own username and password) is only ever returned to its
  owner. Everyone, the owner included, watches video through `/api/stream/video/<name>`, never the source.
- A station may only reference one of the caller's own cameras, and its stream URL must be a relay path
  (`/api/stream/video/<name>` or `/api/stream/rtsp/<name>`). Migration 006 rewrites old stations that stored the AI
  server's direct URL, and clears any other value.
- Cameras that existed before accounts get the first administrator as owner (at migration time if an admin exists,
  otherwise when the first account is created).
- Deleting an account deletes that account's cameras (`ON DELETE CASCADE`).

Dashboard widgets are per user too: the API always uses the signed-in user's id and ignores any `user_id` the
client sends.

## Uploads: CSV only

The planning import (`POST /api/planning/import-csv`, operator or admin) is the **only** endpoint that accepts a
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
