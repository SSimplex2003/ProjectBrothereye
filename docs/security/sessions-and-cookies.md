# Sessions, Cookies and CSRF

Code: `frontend/backend/auth/sessions.js`, `cookies.js`, `middleware.js`, `routes.js`;
browser side `frontend/lib/auth-client.ts`.

## Server-side sessions

BrotherEye uses opaque server-side sessions, not JWTs: signing out or deactivating a user takes effect at once.

- On login the backend creates a **256-bit random id** (`crypto.randomBytes(32)`, base64url) and a separate
  **256-bit CSRF token**.
- Table `auth_sessions` stores `SHA-256(id)` (never the id itself), the user id, the CSRF token,
  `created_at`, `last_seen`, the client IP and the User-Agent.
- On every request the cookie value is hashed and looked up. A session is valid only if the user is active,
  `last_seen` is newer than the idle timeout and `created_at` is newer than the absolute lifetime. A valid
  lookup refreshes `last_seen` (sliding expiry); an invalid one deletes the row.
- Expired rows are also purged every 10 minutes.

### Session lifetime

| Limit | Default | Variable |
|---|---|---|
| Idle timeout | 15 minutes without a request | `SESSION_IDLE_SECONDS` |
| Absolute lifetime | 12 hours after sign-in | `SESSION_ABSOLUTE_SECONDS` |

Every signed-in page checks for alerts every 30 seconds, so a dashboard left visible on a wall screen keeps its
session until the absolute limit (one shift), then asks for a new sign-in. Polling pauses while the browser tab
is hidden, so a tab left in the background for more than 15 minutes is signed out.

A session also ends on: sign out, sign out everywhere, password change (other sessions only), role change or
deactivation by an admin.

## Cookies

BrotherEye sets exactly two cookies, both strictly necessary. BrotherEye is always served over HTTPS
(`COOKIE_SECURE=true`, the default), so their names carry the `__Host-` prefix, which browsers only accept with
`Secure`, `Path=/` and no `Domain`.

| Name | Set by | Contents | Purpose |
|---|---|---|---|
| `__Host-be_sid` | `POST /api/auth/login` | session id | Identifies the signed-in session |
| `__Host-be_csrf` | `GET /api/auth/csrf` | random token | Double-submit token for login and registration |

`be_sid` / `be_csrf` (no prefix, no `Secure`) only appear with `COOKIE_SECURE=false`, which exists for running the
test suite against a bare HTTP API.

Flags on both:

| Flag | Value | Why |
|---|---|---|
| `HttpOnly` | yes | JavaScript (including injected scripts) cannot read them. |
| `SameSite` | `Strict` | Never sent on requests started by another site. |
| `Secure` | yes | Only sent over HTTPS. |
| `Path` | `/` | |
| `Domain` | not set | Host-only. |
| `Max-Age` / `Expires` | not set | Browser-session cookies; the real expiry is enforced on the server. |

Pages and API share one origin (the HTTPS gateway), so the cookie the API sets is sent with page requests too.
That is how `proxy.ts` can see it.

### Cookie policy and notice

- The policy is a page in the app: **`/cookies`** (`frontend/app/cookies/page.tsx`), reachable without signing in
  and linked from the sign-in page footer and the cookie notice.
- A notice at the bottom of the screen (`components/cookie-notice.tsx`) tells users that only strictly necessary
  cookies are used. It is information, not a consent prompt: strictly necessary cookies do not need consent
  under the ePrivacy Directive, and there are no optional categories to choose. *Got it* hides it.
- Two values are kept in `localStorage`, not in cookies, and never sent to the server:
  `theme` (light/dark) and `brothereye.cookie-notice` (the version of the notice the user dismissed).
- When the cookies change, update the policy page and bump `COOKIE_NOTICE_VERSION` in
  `components/cookie-notice.tsx` so everyone sees the notice again.
- The Vercel Analytics script that the project template included was removed, so nothing else is set.

## CSRF protection

Three layers, as in the reference project.

**1. Before login: double-submit cookie.** The sign-in page calls `GET /api/auth/csrf`, which sets `be_csrf`
and returns the same value. `POST /api/auth/login` and `/register` must send it back in `X-CSRF-Token`; the server
compares header and cookie in constant time and requires the format `[A-Za-z0-9_-]{32,64}`. Another site cannot
read the token (no CORS: other origins cannot read responses) and cannot make the browser send the cookie
(`SameSite=Strict`).

**2. After login: synchronizer token.** Each session has its own CSRF token, returned by `/login` and
`/api/auth/me`. The browser keeps it in a JavaScript variable (never in storage) and `apiFetch` adds it as
`X-CSRF-Token` to every `POST`, `PUT`, `PATCH` and `DELETE`. The server compares it in constant time with the
session's token. Missing or wrong: `403 Invalid CSRF token`. If the token is stale (for example after a sign-in
in another tab), `apiFetch` fetches a fresh one and retries once.

**3. Same-origin guard.** Every non-`GET` request is refused with `403 Cross-site request blocked` if the browser
marks it `Sec-Fetch-Site` anything other than `same-origin` (or `none`), or if its `Origin` is not the origin the
gateway was reached on (`https://<X-Forwarded-Host>`, set by the gateway, plus `PUBLIC_ORIGINS`). A page on another
port or subdomain of the same host is `same-site`, not `same-origin`, and is refused too.

## No CORS

The dashboard and the API share one origin, so the API has no CORS middleware at all: no response carries
`Access-Control-Allow-Origin`, and the browser never lets another origin read an API response.

## Request pipeline

For every request to the backend, in this order (`frontend/backend/auth/index.js`):

0. The gateway: TLS 1.3, allowed `Host` names and methods, path filter, fresh `X-Forwarded-*` headers
1. Request id (`X-Request-ID`) and security headers
2. JSON body parsing (2 MB limit)
3. (no CORS)
4. Cookie parsing
5. General per-IP rate limit (`/api/*`)
6. Content-type check (`application/json`, or `text/csv` on the CSV import; anything else `415`) and JSON shape
   check (`__proto__`/`constructor`/`prototype` keys, nesting deeper than 8: `400`)
7. Cross-site guard (non-`GET`)
8. Session lookup (sets `req.user`)
9. `/api/auth/*` and `/api/users/*` routes, with their own checks
10. Everything else under `/api`: session required (except `GET /api/health`), then CSRF token for writes,
    then operator-or-admin role for writes; numeric `:id` path parameters must be positive 32-bit integers
11. Unknown `/api` path: JSON `404`
