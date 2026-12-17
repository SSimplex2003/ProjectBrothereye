# Authentication

Code: `frontend/backend/auth/` (server) and `frontend/lib/auth-client.ts`, `frontend/app/login/` (browser).

## Accounts and roles

Each account has an email (case-insensitive, stored lower-case), a password hash, a role and an active flag.
Table `users`, created by `frontend/scripts/005_auth.sql`.

| Role | Can do |
|---|---|
| `viewer` | Read everything: dashboard, live operators, alerts, stations, cameras, planning, history. |
| `operator` | Everything a viewer can, plus create, edit and delete (any non-`GET` request on the data API). |
| `admin` | Everything an operator can, plus the **Users** page: change roles, activate or deactivate accounts. |

Enforcement is on the server (`requireWriteRole`, `requireRole("admin")` in `auth/middleware.js`).
The UI hides the Users page from non-admins, but does not hide edit buttons from viewers; their writes get
`403 Your role does not allow this action`.

Admins cannot change their own role or deactivate themselves, so the last admin cannot lock everyone out by
accident. Any role or status change deletes the target user's sessions, so it takes effect immediately.

## Registration

`POST /api/auth/register` with `{ email, password }`.

- **The first account ever created becomes `admin`.** Every later account starts as `viewer`. Create the admin
  account right after installation: until then, whoever registers first gets admin.
- The first account also adopts every camera that existed before accounts did (see
  [Camera ownership](access-control.md#camera-ownership)).
- Registration is open while `ALLOW_REGISTRATION=true` (default). With `false`, only the very first account
  can be created. There is no invite flow, so: let people register while it is open, approve and promote them on
  the Users page, then set `ALLOW_REGISTRATION=false` and restart the API.
- **Approval** (`REGISTRATION_REQUIRES_APPROVAL`, on by default in production): accounts after the first start
  deactivated. The response says `pending_approval: true`, the sign-in page tells the person to wait, and signing
  in fails with the usual generic error until an admin switches the account on (Users → Active). Without approval,
  anyone who can reach the sign-in page could create a viewer account and read the shared station and planning data.
- Password policy: **12 to 128 characters**, no composition rules (NIST SP 800-63B). The form suggests a passphrase.
- Unknown fields are rejected (`422`), so a client cannot send `role: "admin"`.
- An existing email returns `409`. This reveals that the account exists; see
  [Known limitations](README.md#known-limitations).
- Rate limited to 10 attempts per IP per hour.

## Login

`POST /api/auth/login` with `{ email, password, totp_code? }`. Steps, in order:

1. **Pre-session CSRF check**: the `X-CSRF-Token` header must equal the `be_csrf` cookie issued by
   `GET /api/auth/csrf` ([details](sessions-and-cookies.md#csrf-protection)).
2. **Rate limit check** on both the IP and the email. If either is exhausted: `429` with `Retry-After`.
3. **Validation**: email format, password present, code is empty or 6 digits.
4. **Password check with Argon2id.** For an unknown email the password is verified against a dummy hash,
   so the response takes the same time whether or not the account exists.
5. **Account active** and, if two-factor is on, **TOTP code valid**.
6. Any failure: both limiters record a failure, the audit log records the reason, and the response is always
   `401 Invalid email, password or authentication code`.
7. Success: the per-email failure counter is reset, `last_login_at` is updated, the password hash is upgraded
   if the Argon2 parameters have changed, **any session id the browser sent is destroyed**, and a new session
   is created. The response is `{ user, csrf_token }` and sets the session cookie.

The sign-in form always shows an optional *Authentication code* field, as in the reference project, so the
server never has to reveal whether an account uses two-factor before the password is proven.

After login the browser goes to the `next` query parameter. Only relative paths starting with a single `/`
are accepted, so the parameter cannot redirect to another site.

## Password hashing

Argon2id via the `argon2` npm package (prebuilt native binaries, no compiler needed):

| Parameter | Value |
|---|---|
| Algorithm | Argon2id, version 19 |
| Memory | 65536 KiB (64 MiB) |
| Iterations | 3 |
| Parallelism | 4 |
| Salt | 16 random bytes per hash (library default) |

The parameters are encoded in each hash (`$argon2id$v=19$m=65536,t=3,p=4$…`), so they can be raised later:
old hashes keep verifying and are upgraded on the user's next successful login.

## Changing password

Account page → **Password**, or `POST /api/auth/password` with `{ current_password, new_password }`.
Requires the current password; limited to 5 failed attempts per user per 15 minutes. On success every
**other** session of the user is deleted; the current one stays signed in.

## Two-factor authentication (TOTP)

Account page → **Two-factor authentication**.

1. `POST /api/auth/mfa/setup` creates a random 160-bit secret and returns it (Base32) with an `otpauth://` URI.
   The secret is stored encrypted and is not active yet.
2. The user adds it to an authenticator app and enters a code: `POST /api/auth/mfa/enable { code }`.
   Only a correct code turns two-factor on.
3. From then on, login requires `totp_code`.
4. `POST /api/auth/mfa/disable { code }` turns it off and deletes the secret; it needs a current code.

| Property | Value |
|---|---|
| Standard | RFC 6238 TOTP, HMAC-SHA1, 6 digits, 30-second period |
| Clock tolerance | ±1 period (the previous, current and next code are accepted) |
| Replay protection | The last accepted time step is stored; that code and older ones are refused |
| Secret at rest | AES-256-GCM, key = SHA-256(`AUTH_SECRET` + fixed label), user id bound as additional authenticated data |
| Attempts | Enable/disable: 5 failed codes per user per 15 minutes. Login: covered by the login limits |

Changing `AUTH_SECRET` makes stored secrets undecryptable: affected users cannot sign in until their two-factor
is reset (see below).

## Signing out

- **Sign out** (sidebar or Account page): `POST /api/auth/logout` deletes this session on the server and clears the cookie.
- **Sign out everywhere** (Account page): `POST /api/auth/logout-all` deletes every session of the user.
- Sessions also end on their own: [session lifetime](sessions-and-cookies.md#session-lifetime).

## Account recovery

There is no reset-by-email flow and no admin password reset in the UI. Recovery is done by an administrator
with database access (`psql` into `factory_manager`):

```sql
-- Turn off two-factor for a user who lost their authenticator
UPDATE users SET totp_enabled = FALSE, totp_secret_enc = NULL, totp_last_step = NULL
 WHERE email = 'user@example.com';

-- Forgotten password: remove the account so the person can register again.
-- They come back as a viewer; an admin re-assigns the role on the Users page.
DELETE FROM users WHERE email = 'user@example.com';
```

Deleting a user also deletes their sessions (`ON DELETE CASCADE`). If registration is closed, set
`ALLOW_REGISTRATION=true` temporarily.

## Audit events

Every authentication step is logged as one JSON line on the backend's stdout: `register`, `login`, `logout`,
`logout_all`, `password_change`, `mfa_setup`, `mfa_enable`, `mfa_disable`, `user_update`, `access_denied`,
`csrf_rejected`, `cross_site_blocked`, `rate_limited`, `sensitive_action`. See
[Hardening → Audit log](hardening.md#audit-log).
