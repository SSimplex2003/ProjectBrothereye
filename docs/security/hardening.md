# Hardening

Security headers, input validation, error handling and the audit log.

## Security headers

### HTTPS gateway (`frontend/server.mjs`)

Every response, page or API: `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`,
and in production `Strict-Transport-Security: max-age=31536000; includeSubDomains`. For relayed API responses the
gateway only adds a header the API did not set, and strips `X-Powered-By`.

### Backend API (`auth/middleware.js` → `securityHeaders`)

| Header | Value |
|---|---|
| `Content-Security-Policy` | `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'` (the API only returns JSON or video) |
| `X-Content-Type-Options` | `nosniff` |
| `X-Frame-Options` | `DENY` |
| `Referrer-Policy` | `no-referrer` |
| `Cross-Origin-Opener-Policy` | `same-origin` |
| `Cross-Origin-Resource-Policy` | `same-origin` |
| `Permissions-Policy` | `camera=(), microphone=(), geolocation=()` |
| `Cache-Control` | `no-store` on `/api/*` |
| `X-Request-ID` | a UUID per request, also written to the audit log |
| `Strict-Transport-Security` | with `ENABLE_HSTS=true` (the gateway sends it in production anyway) |

There is no CORS middleware: the dashboard and the API share one origin, so no response carries
`Access-Control-Allow-Origin` and no other site can read API responses.

### AI server (`AI/brothereye/streaming.py`)

`X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, `X-Frame-Options: DENY`,
`Content-Security-Policy: default-src 'none'`, no `Server` header. CORS is off unless `CORS_ORIGINS` is set.

### Dashboard (`frontend/next.config.mjs`, `frontend/proxy.ts`)

| Header | Value |
|---|---|
| `Content-Security-Policy` | pages: per-request nonce policy (below); build chunks and the icon: `default-src 'none'` |
| `X-Content-Type-Options` | `nosniff` |
| `X-Frame-Options` | `DENY` |
| `Referrer-Policy` | `no-referrer` |
| `Cross-Origin-Opener-Policy` | `same-origin` |
| `Cross-Origin-Resource-Policy` | `same-origin` |
| `X-DNS-Prefetch-Control` | `off` |
| `Permissions-Policy` | `camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()` |

`poweredByHeader: false` and `productionBrowserSourceMaps: false`.

### Content Security Policy

Every page response gets its own policy from `proxy.ts`, with a fresh random nonce (production build):

```
default-src 'self';
script-src 'self' 'nonce-<random per response>' 'strict-dynamic';
script-src-attr 'none';
style-src 'self' 'unsafe-inline';
img-src 'self' data: blob:;
font-src 'self';
connect-src 'self';
media-src 'self';
worker-src 'self' blob:;
manifest-src 'self';
frame-src 'none';
object-src 'none';
base-uri 'none';
form-action 'self';
frame-ancestors 'none';
upgrade-insecure-requests
```

- Everything is `'self'`: pages, API calls and camera video all come from the gateway's origin, so a page cannot
  load from, or send data to, any other host, port or scheme.
- **Only scripts carrying the response's nonce run.** Next.js reads the nonce from the request and stamps it on
  every script it emits; anything injected into a page - a `<script>` tag, an `onerror=` attribute
  (`script-src-attr 'none'`), a `javascript:` URL - has no nonce and the browser refuses it. `'strict-dynamic'` lets
  the stamped bootstrap load the app's own chunks. Pages are therefore rendered per request
  (`export const dynamic = "force-dynamic"` in `app/layout.tsx`): a page built ahead of time could not carry a
  per-response nonce.
- `style-src` keeps `'unsafe-inline'` for style *attributes* (React `style` props, Radix positioning). CSS cannot
  run script.
- Responses that are never HTML (`/_next/static/*`, `/icon.svg`) get `default-src 'none'` without any script source.
- In development `'unsafe-eval'` (fast refresh) and `wss:` (the hot-reload socket) are added.
- Fonts (IBM Plex Sans and Mono, SIL Open Font License) are bundled with the app (`@fontsource` npm packages) and served from `/_next/static`; no font CDN,
  analytics or other third-party request exists.

## Input validation

Auth and user-management bodies are validated with [zod](https://zod.dev) in strict mode (`auth/routes.js`):

| Field | Rule |
|---|---|
| `email` | trimmed, lower-cased, at most 254 characters, `^[^@\s]+@[^@\s]+\.[^@\s]+$` |
| new password | 12 to 128 characters |
| login password | 1 to 128 characters |
| TOTP code | exactly 6 digits |
| role | `admin` or `viewer` |
| unknown fields | rejected |

Invalid input returns `422 { "error": "Validation failed", "errors": [{ "field", "message" }] }` and never
echoes the submitted value back.

Other checks:

- **Content types:** request bodies must be `application/json` (`text/csv` on the CSV import); anything else is
  `415`, on every `/api` route including sign-in. See [Uploads](access-control.md#uploads-csv-only).
- JSON bodies are limited to 2 MB (`413` beyond); malformed JSON gives `400 Malformed JSON body`.
- **Prototype pollution:** JSON bodies containing the keys `__proto__`, `constructor` or `prototype` at any depth,
  or nested deeper than 8 levels, are refused with `400` (`auth/index.js` → `jsonShapeGuard`).
- **Ids in paths** must be plain positive 32-bit integers (`1`-`2147483647`); `1 OR 1=1`, `abc`, `-1`, `1.5`, `0x1`
  and over-long numbers get `404` before any query runs.
- Unknown `/api` paths get a JSON `404` that does not repeat the path.
- Camera names: `^[A-Za-z0-9][A-Za-z0-9 _.-]{0,63}$`. Camera sources: `rtsp://`, `rtsps://`, `http://`, `https://`
  or a device index `0`-`9` (validated with zod in `streams.js`).
- Station stream URLs: only `/api/stream/video/<name>` or `/api/stream/rtsp/<name>` of one of your own cameras.
- All SQL is parameterised; see [SQL injection](access-control.md#sql-injection).
- The post-login `next` redirect (`lib/safe-next.ts`) only returns a path on this same site: other hosts,
  `//host`, backslashes, `javascript:`/`data:` URLs and control characters that browsers strip (tab, CR, LF) all
  fall back to `/dashboard`.

## Error handling

The final Express error handler (`auth/index.js` → `errorHandler`) returns
`500 { "error": "Internal server error", "request_id": "…" }`. The stack trace is printed to the server log
with the same request id, so a user can report the id and an operator can find the trace. Authentication
failures always use fixed messages (see [Authentication](authentication.md#login)).

## Audit log

`auth/audit.js` writes one JSON object per line to the backend's stdout:

```json
{"timestamp":"2026-12-17T09:56:41.120Z","level":"warn","event":"login","request_id":"6f0e…","ip":"::1","outcome":"failure","reason":"bad_password","email_hash":"a1b2c3d4e5f6"}
```

| Field | Meaning |
|---|---|
| `event` | `register`, `login`, `logout`, `logout_all`, `password_change`, `mfa_setup`, `mfa_enable`, `mfa_disable`, `user_update`, `access_denied`, `csrf_rejected`, `cross_site_blocked`, `rate_limited`, `sensitive_action`, `unhandled_exception` |
| `outcome` | `success`, `failure` or `blocked`; `level` is `warn` for the last two |
| `reason` | for failures, e.g. `unknown_email`, `bad_password`, `inactive`, `bad_totp`, `rate_limited`, `duplicate`, `registration_closed` |
| `user_id`, `target_user_id`, `role` | who acted and on whom |
| `email_hash` | first 12 hex characters of SHA-256 of the email, so attempts can be correlated without storing addresses |

Never logged: passwords, session ids, CSRF tokens, TOTP secrets or codes, plain email addresses.

`reason` separates *unknown email* from *bad password* for the operator only; the client always gets the same
message.
