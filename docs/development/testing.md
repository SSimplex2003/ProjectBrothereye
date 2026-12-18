# Testing

## Security end-to-end suite

`frontend/backend/tests/auth.e2e.mjs` drives a **running** API - directly, or through the HTTPS gateway - and
checks 239 behaviours:

- public vs protected routes, security headers, `Cache-Control: no-store`, `Secure` + `__Host-` cookies
- registration: CSRF required, each registration creates an organization and its admin, duplicate email, password
  length, extra fields (`role`, `organization_id`) rejected; `account_type` must match the role
- invitations: invite, inspect, accept, single use, revoked / expired / forged tokens, an existing email cannot
  accept, no second admin, inspect/accept rate limits
- login: generic error for wrong password and unknown email, session fixation defence, cookie flags
- CSRF: writes without the token, from a foreign `Origin`, or marked `Sec-Fetch-Site: cross-site` / `same-site`
  are refused
- no CORS: no origin, not even the API's own, gets `Access-Control-Allow-Origin`
- content types: XML, form, multipart (a `.php` "upload") and `text/plain` bodies are `415`
- SQL injection payloads in login, camera names, ids and query strings get no data
- roles: viewers read but cannot write, upload or invite and never see camera URLs; only the admin manages members;
  the admin cannot deactivate themselves; deactivation and removal end sessions
- organization isolation: organization B cannot list, read, change or delete A's cameras, stations, shifts, plans,
  templates, steps or alerts, cannot reference A's ids, gets none of A's activity or video; dashboard widgets are
  per user
- CSV import: a valid file (with quoted commas) parses; wrong content types, `.php` / double-extension / path
  names, PHP, XML (with an XXE payload), HTML, `<script>`, shebang, EXE, ZIP, JSON and binary contents are `415`;
  formula cells are skipped; bad dates, wrong headers and stray quotes are `400`; over 1 MB is `413`; a real import
  writes rows; the old JSON bulk-import endpoint is gone
- the old raw-URL RTSP proxy is gone
- two-factor: setup, wrong code, enable, login without code, replayed code rejected, next code accepted
- password change ends other sessions but keeps the current one; logout
- rate limiting: the sixth failed login for an email is `429` with `Retry-After`, even with the right password

It **registers fixed test organizations** (`admin@example.com`, `adminb@example.com`), so run it against a fresh
database with migrations `001`-`007` applied. With `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER` and `DB_PASSWORD`
set it also checks the database (invite tokens stored hashed, rows stamped with the right organization). Two ways
to run it:

**Through the HTTPS gateway (closest to real use):**

```powershell
# API in production mode on the empty database (the secrets are only for this run)
$env:NODE_ENV="production"; $env:AUTH_SECRET="test-only-secret-0123456789abcdefghij"; $env:AI_SERVER_TOKEN="test-only-token-0123456789abcdefghijkl"
node frontend/backend/server.js
```

```powershell
# gateway (after npm run build in frontend/)
cd frontend; $env:NODE_ENV="production"; node server.mjs
```

```powershell
# the suite, trusting the local CA
cd frontend/backend; $env:NODE_EXTRA_CA_CERTS="..\..\certs\ca.crt"; node tests/auth.e2e.mjs https://localhost:8443
```

**Against the API alone over plain HTTP** (no certificates needed): start the API with `COOKIE_SECURE=false`, then
`npm run test:auth` (defaults to `http://127.0.0.1:3001`).

It prints `PASS` / `FAIL` per check and exits with code 1 if anything failed.

## Attack suite

`frontend/backend/tests/attacks.e2e.mjs` attacks a running BrotherEye the way an intruder would. It ports the test
cases of the [WebAppSecurity](https://github.com/SSimplex2003/WebAppSecurity) reference suite (`ST-SQLI`, `ST-XSS`,
`ST-CSRF`, `ST-AC`, `ST-ERR`, session tests) to BrotherEye's routes and adds BrotherEye-specific ones - 248 checks
against the API alone, plus the gateway checks when run through the gateway. It registers three organizations
(admin, alice, bob) and has alice invite a viewer (carol):

| Area | What is tried |
|---|---|
| SQL injection | The reference payloads (`' OR '1'='1`, `'; DROP TABLE users; --`, `UNION SELECT ...`, `xp_cmdshell`, comment tricks) as login emails and passwords, registration emails (then used again: second-order), station fields, query strings and path ids (`1 OR 1=1`, `abc`, `-1`, `2147483648`, ...). Afterwards: no session for the attacker, payloads stored verbatim, tables intact (checked in the database too). |
| XSS | 14 payloads (`<script>`, `<img onerror>`, `<svg onload>`, `javascript:` links, template syntax, entity-encoded tags, ...) stored and read back as inert JSON with `nosniff`; camera names refused; 12 dangerous URL schemes refused for cameras and stations; validation errors and unknown paths do not echo input; CSV with HTML refused; on pages, every `<script>` carries the response's nonce, the nonce changes every time, `script-src` has no `unsafe-inline`, and `?next=<script>` is not reflected. |
| Switching accounts | Forged session cookies (random, empty, 4 KB, SQL, JSON claiming admin, JWT `alg=none`, JWT HS256 signed with guessed secrets, a real id with one character changed, the **SHA-256 stored in the database**, upper-cased); bearer/basic tokens and other cookie names; the real id under the non-`__Host-` name; duplicate cookies; identity headers (`X-User-Id`, `X-Role`, `X-Forwarded-User`, `X-Original-URL`, ...) and `user_id` parameters on a low-privilege session; CSRF token swapped between users; self-promotion, mass assignment, method-override headers; forged invitation tokens; replaying a logged-out session; sessions of deactivated users; ids are 256-bit and stored hashed. |
| Access control | Another organization's camera: read, change, delete, enumerate ids, video/snapshot/RTSP/events, owner fields in the body, filter parameters; widgets of another user; the organization, member and invitation routes and the other protected routes without a session. |
| SSRF | Camera sources pointing at loopback (`127.0.0.1`, `localhost`, `::1`, `2130706433`, `0x7f.1`, `*.localhost`), `0.0.0.0` or cloud metadata (`169.254.169.254`) refused on both camera routes. |
| Errors and input | `__proto__` / `constructor.prototype` pollution, deep nesting, malformed and over-size JSON, wrong value types, duplicate keys, XML/XXE, form and PHP content types: generic answers, never SQL, stack traces or file paths. |
| Gateway | Forged `Host` (DNS rebinding) → `421`; `TRACE` and friends refused; spoofed `X-Forwarded-Host`; spoofed `X-Forwarded-For` / `X-Real-IP` / `Forwarded` cannot dodge the per-IP login limit. |

Run it like the security suite (fresh database, fresh API):

```powershell
cd frontend/backend; $env:NODE_EXTRA_CA_CERTS="..\..\certs\ca.crt"; node tests/attacks.e2e.mjs https://localhost:8443
```

With `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER` and `DB_PASSWORD` set to the API's database it also checks the
database directly (payloads stored verbatim, tables intact, only session-id hashes stored). Against the API alone
(`http://127.0.0.1:3001`, `COOKIE_SECURE=false`) the gateway checks are skipped.

The suite uses exactly the registration allowance (10 per IP per hour) and most of the login-failure allowance,
so run it on a freshly started API.

## Static scan

`frontend/backend/tests/static-scan.mjs` needs no server:

```powershell
node frontend/backend/tests/static-scan.mjs
```

- no HTML or code sinks in the dashboard (`dangerouslySetInnerHTML`, `innerHTML`, `eval`, `new Function`,
  `document.write`, string timers, `javascript:` URLs, ...), and the page CSP is nonce-based;
- every SQL string in the API interpolates only placeholder numbers or the fixed column lists, never values, and the
  AI server never builds SQL with f-strings, `%`, `.format` or `+`;
- `lib/safe-next.ts` keeps same-site paths and refuses 25 open-redirect tricks (`//evil`, `/\evil`, tab/newline
  tricks, `javascript:`, ...);
- no private keys, real camera credentials or secret values in tracked source.

## AI server access control

`AI/tests/test_server_auth.py` builds the Flask app without models or cameras and checks that every route
(streams, snapshots, `/api/*`, `/api/docs`) answers `401` without the token or with a wrong one, `200` with the
right one, that the old HTML dashboard is gone, and that there are no CORS headers. The ML libraries are stubbed
when they are not installed, so only Flask is needed:

```powershell
.venv\Scripts\python.exe AI\tests\test_server_auth.py
```

### Creating the empty test database with Docker

```powershell
docker exec factory-manager-db psql -U postgres -c "CREATE DATABASE brothereye_test"
$env:DB_HOST = "127.0.0.1"; $env:DB_NAME = "brothereye_test"; node frontend/scripts/run-migrations.js
```

### Without Docker

[PGlite](https://pglite.dev) runs an in-memory Postgres in Node and can serve it over the Postgres wire protocol.
Use a scratch folder outside the repository:

```powershell
mkdir $env:TEMP\be-pg; cd $env:TEMP\be-pg
npm init -y; npm install @electric-sql/pglite @electric-sql/pglite-socket
node node_modules/@electric-sql/pglite-socket/dist/scripts/server.js --port=55432 --max-connections=20
```

Then, in another terminal, point the migrations and the backend at it:

```powershell
$env:DB_HOST = "127.0.0.1"; $env:DB_PORT = "55432"; $env:DB_NAME = "postgres"
node frontend/scripts/run-migrations.js
node frontend/backend/server.js
```

The database is gone when the PGlite process stops, which makes it handy for repeated test runs.

## Dashboard build

```powershell
cd frontend
npx next build
```

`next.config.mjs` sets `typescript.ignoreBuildErrors`, so type errors do not fail the build. Check them separately:

```powershell
npx tsc --noEmit -p .
```

## AI model accuracy

See [Training guide → Honest accuracy](../ai/training.md#honest-accuracy-hold-out-whole-videos) for
`AI/training/evaluate_holdout.py`, which measures the classifiers on whole videos they never saw.
