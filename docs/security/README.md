# Security Overview

BrotherEye shows live video of people at work, so the design goal is simple: **from the network there is one
encrypted port, and behind it every person sees only what they are allowed to.**

The account and session design follows the [WebAppSecurity](https://github.com/SSimplex2003/WebAppSecurity)
reference project (server-side sessions, Argon2id, `__Host-` cookies, CSRF tokens, sliding-window rate limits,
strict headers, JSON audit log, TOTP), translated to Express and Next.js.

| Page | Covers |
|---|---|
| [Network and TLS](network-and-tls.md) | The HTTPS gateway, loopback-only services, certificates, firewall, what the LAN can see |
| [Authentication](authentication.md) | Accounts, roles, registration and approval, login, password hashing, two-factor, recovery |
| [Sessions, cookies and CSRF](sessions-and-cookies.md) | Session lifetime, cookie flags, CSRF tokens, same-origin policy, the cookie policy |
| [Access control and data](access-control.md) | Camera ownership, roles, the CSV-only upload, SQL injection, hidden assets |
| [Rate limiting](rate-limiting.md) | Limits, keys, 429 responses |
| [Hardening](hardening.md) | Security headers, CSP, input validation, error handling, audit log |

## What is reachable, and by whom

| Surface | Listens on | Protection |
|---|---|---|
| HTTPS gateway | `127.0.0.1:8443` (prod `-Lan`: `0.0.0.0:443`) | TLS 1.3 only. Dotfiles, source and script paths → 404. Everything except `/`, `/login`, `/cookies` and the icon needs a session. |
| Backend API | `127.0.0.1:3001` | Not reachable from the network. Every route except `GET /api/health` and sign-in needs a session; writes need the CSRF token, the operator/admin role, `Content-Type: application/json` (or `text/csv` on the import) and a same-origin `Origin`. |
| AI server | `127.0.0.1:5000` | Not reachable from the network. Every route, streams included, needs `X-BrotherEye-Token`. Only the API has it. |
| Postgres | `127.0.0.1:5432` / `:5433` | Not reachable from the network. Production password is random (`.secrets`). |

## Threat model

| # | Threat | Controls |
|---|---|---|
| T1 | Password guessing and credential stuffing | Per-IP and per-email login limits; Argon2id; one generic error; optional TOTP; production accounts need admin approval before first sign-in. |
| T2 | Logging in as someone else | Only a correct password (plus TOTP code when enabled) creates a session. Session ids are 256-bit random, stored only as SHA-256 hashes, rotated at login, `HttpOnly` + `Secure` + `__Host-` + `SameSite=Strict`. All SQL is parameterised (see [Access control](access-control.md#sql-injection)), so the login query cannot be rewritten. |
| T3 | Cross-site request forgery | `SameSite=Strict`; synchronizer token on every write; double-submit token for login/registration; `Origin` must equal the gateway's own origin; `Sec-Fetch-Site` other than `same-origin` (or `none`) is refused; no CORS at all. |
| T4 | Cross-site scripting | React escapes all data; no HTML sinks in the code (`static-scan.mjs`); per-response nonce CSP, so injected scripts, event handlers and `javascript:` URLs do not run; API answers JSON with `nosniff`; the session cookie is unreadable from JavaScript; the CSV import refuses `<` and `>`. |
| T5 | Seeing another user's cameras | Every camera query is filtered by `owner_user_id`; another user's camera answers 404 everywhere (list, details, video, snapshot, RTSP, events, stations). |
| T6 | Privilege escalation | Roles checked on the server per request; strict body validation (`role` on registration is rejected); admins cannot change their own role; role/status changes end the target's sessions; dashboard widgets are scoped to the signed-in user, never a client-supplied id. |
| T7 | Malicious uploads (PHP shells, XML/XXE, scripts, binaries) | One upload endpoint, CSV only: `text/csv` content type, plain `.csv` name, 1 MB, content sniffed for other formats, strict parser, formula-injection cells refused, never written to disk. Every other endpoint refuses non-JSON bodies with 415. |
| T8 | Eavesdropping on the LAN | TLS 1.3 only, ECDSA P-256 certificate from a name-constrained local CA, HSTS. Internal hops are on loopback and never cross the network. |
| T9 | Probing internal services | They bind to 127.0.0.1; `ops\firewall.ps1` blocks their ports as a second layer. The AI server has no HTML pages and requires a token. |
| T13 | Host-header spoofing / DNS rebinding | The gateway only answers to the names in its certificate (`421` otherwise) and overwrites `X-Forwarded-*`. |
| T14 | Forged tokens and identity headers (JWT, `X-User-Id`, ...) | There are no tokens to forge: the only credential is the random session id, looked up by its SHA-256 on the server. Bearer tokens, other cookie names, identity headers and `user_id` parameters are ignored. |
| T10 | Information leakage | Generic errors with a request id; no stack traces to clients; no `X-Powered-By`; no source maps; `no-store` on the API; no analytics, CDNs or external fonts. |
| T11 | SSRF through the RTSP transcoder | The URL comes from the owner's camera record, never from the request, and must be `rtsp(s)://` or `http(s)://`. |
| T12 | Clickjacking | `frame-ancestors 'none'` and `X-Frame-Options: DENY`. |

## Known limitations

1. **Rate limits live in process memory.** They reset when the API restarts and are not shared between processes.
2. **The CSP allows inline style attributes** (`style-src 'unsafe-inline'`), which React and Radix need. Scripts are
   nonce-only; styles cannot run code, but injected CSS could still change how a page looks.
3. **Registration reveals whether an email has an account** (`409`). Turn registration off
   (`ALLOW_REGISTRATION=false`) once everyone has an account.
4. **There is no password reset** (self-service or by an admin). See [Account recovery](authentication.md#account-recovery).
5. **A camera owner can point a camera at any `rtsp`/`http(s)` address** the server can reach; the server will
   connect to it. Only operators and admins can add cameras.
6. **Stations are shared, cameras are not.** Everyone signed in sees the station list and planning; only the
   camera's owner sees its video on a station.
7. **The audit log goes to stdout only.** Collect it with your process manager if you need to keep it.
8. **The local CA key (`certs\ca.key`) is a crown jewel** for this machine's names: it is restricted to your
   account, but anyone with admin rights on the server can read it.
9. **The development database password is the well-known `mysecretpassword`.** The dev container is only
   published on 127.0.0.1; production uses a random password.

## Production checklist

- [ ] Run with `start-prod.ps1` (production build, `NODE_ENV=production`, HSTS, approval for new accounts, random DB password).
- [ ] Trust `certs\ca.crt` on every machine that opens the dashboard (`ops\trust-ca.ps1` on Windows).
- [ ] For LAN access: `ops\new-certs.ps1 -Force -Names <server-ip-or-name>`, `start-prod.ps1 -Lan`, and as
      Administrator `ops\firewall.ps1 -AllowGatewayFromLan`.
- [ ] Create the admin account first, then approve colleagues on **Users**; set `ALLOW_REGISTRATION=false` when done.
- [ ] Ask admins to turn on two-factor authentication (Account page).
- [ ] Back up `.secrets\brothereye.env` and `certs\` somewhere safe (losing `AUTH_SECRET` resets 2FA; losing the
      CA means re-trusting a new one everywhere).
- [ ] Keep the API's stdout (audit log) somewhere durable.
- [ ] Run the [security test suites](../development/testing.md) after upgrades.
