# Testing

## Security end-to-end suite

`frontend/backend/tests/auth.e2e.mjs` drives a **running** API - directly, or through the HTTPS gateway - and
checks 111 behaviours:

- public vs protected routes, security headers, `Cache-Control: no-store`, `Secure` + `__Host-` cookies
- registration: CSRF required, first user becomes admin, later users viewers, duplicate email, password length,
  extra fields rejected, and (in production mode) that an unapproved account cannot sign in until an admin activates it
- login: generic error for wrong password and unknown email, session fixation defence, cookie flags
- CSRF: writes without the token, from a foreign `Origin`, or marked `Sec-Fetch-Site: cross-site` / `same-site`
  are refused
- no CORS: no origin, not even the API's own, gets `Access-Control-Allow-Origin`
- content types: XML, form, multipart (a `.php` "upload") and `text/plain` bodies are `415`
- SQL injection payloads in login, camera names, ids and query strings get no data
- roles: viewers read but cannot write or upload, operators write, only admins manage users, admins cannot demote
  themselves, role changes and deactivation end sessions
- camera ownership: another user's camera is `404` on every camera, video, snapshot, RTSP and event route, is
  hidden on stations and cannot be attached to a station; dashboard widgets are per user
- CSV import: a valid file (with quoted commas) parses; wrong content types, `.php` / double-extension / path
  names, PHP, XML (with an XXE payload), HTML, `<script>`, shebang, EXE, ZIP, JSON and binary contents are `415`;
  formula cells are skipped; bad dates, wrong headers and stray quotes are `400`; over 1 MB is `413`; a real import
  writes rows; the old JSON bulk-import endpoint is gone
- the old raw-URL RTSP proxy is gone
- two-factor: setup, wrong code, enable, login without code, replayed code rejected, next code accepted
- password change ends other sessions but keeps the current one; logout
- rate limiting: the sixth failed login for an email is `429` with `Retry-After`, even with the right password

It **creates accounts and expects the first one to become admin**, so run it against a database with no users and
with migrations `001`-`006` applied. Two ways to run it:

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
