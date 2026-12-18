# Authentication

Code: `frontend/backend/auth/` (server) and `frontend/lib/auth-client.ts`, `frontend/app/login/` (browser).

## Organizations, accounts and roles

Each account has an email (case-insensitive, stored lower-case), a password hash, a role, an active flag and an
organization. Tables `organizations`, `users` and `invitations` (migrations `005_auth.sql`, `007_organizations.sql`).

| Role | Can do |
|---|---|
| `admin` | Registered the organization; exactly one per organization. Adds and edits cameras, stations, shifts, planning, cycle templates and alerts; invites, deactivates and removes viewers on **Members**; renames the organization on **Account**. |
| `viewer` | Joined through an invitation. Reads the organization's dashboard, stations, cameras (video only), planning, alerts and history; can change only their own dashboard layout, password and two-factor. |

Enforcement is on the server (`requireWriteRole`, `requireRole("admin")` in `auth/middleware.js`); the UI also
hides write controls from viewers. Organizations never see each other's data; see
[Access control](access-control.md#organization-isolation).

Nobody can be promoted to admin, and the admin cannot deactivate or remove themselves. Deactivating or removing a
viewer deletes their sessions, so it takes effect immediately.

## Registration (new organization)

`POST /api/auth/register` with `{ organization_name, email, password }`.

- In one transaction it creates the organization and its admin account, then signs the admin in
  (`201 { user, csrf_token }`).
- This is the only way to create an admin. Registering never joins an existing organization.
- Registration is open while `ALLOW_REGISTRATION=true` (default). With `false`, no new organizations can be
  created (`403`); existing organizations keep inviting viewers.
- Password policy: **12 to 128 characters**, no composition rules (NIST SP 800-63B). The form suggests a passphrase.
- Unknown fields are rejected (`422`), so a client cannot send `role` or `organization_id`.
- An existing email returns `409`. This reveals that the account exists; see
  [Known limitations](README.md#known-limitations).
- Rate limited to 10 attempts per IP per hour.

## Invitations (viewers)

Viewers join **only** through a single-use invitation sent by their organization's admin.

1. The admin enters an email on **Members** (`POST /api/users/invite`). Any earlier pending invitation for that
   email in the organization is revoked. The token is 256 random bits and only its SHA-256 is stored.
2. The link is `<APP_URL or the gateway origin>/invite#token=<token>`. The token sits in the URL fragment, so it is
   never sent to a server in a request line, never logged and never leaks through `Referer`.
3. With SMTP configured (`SMTP_*`, STARTTLS required, TLS 1.3 by default) the link is emailed and never shown or
   logged. Without SMTP nothing is sent and the admin is shown the link once, to pass on themselves.
4. The invitee opens the link. `/invite` reads the token from the fragment, removes it from the address bar,
   shows the organization and email (`POST /api/auth/invite/inspect`), and asks for a password.
   `POST /api/auth/invite/accept` creates the viewer and signs them in.

- A token works once: accepting marks it used in one atomic `UPDATE ... WHERE accepted_at IS NULL AND
  revoked_at IS NULL AND expires_at > NOW()`.
- Tokens expire after `INVITE_TTL_HOURS` (default 72). The admin can revoke a pending invitation.
- An email that already has an account cannot accept (`409`); every other failure (unknown, used, revoked,
  expired or forged token) is the same `400 This invitation link is invalid or has expired`.
- Inspect and accept need the pre-session CSRF token. Failed attempts are rate limited per IP; each admin may send
  20 invitations per hour.

## Login

`POST /api/auth/login` with `{ email, password, account_type?, totp_code? }`. The sign-in page has two tabs,
*Organization admin* and *Viewer*, and sends `account_type` (`admin` or `viewer`); a mismatch fails with the same
generic error as a wrong password. Steps, in order:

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

-- Forgotten password (viewer): remove the account; the admin then invites them again from Members.
DELETE FROM users WHERE email = 'user@example.com' AND role = 'viewer';
```

Deleting a user also deletes their sessions (`ON DELETE CASCADE`). An admin who forgot their password cannot be
re-created by registering (that makes a new, empty organization): reset the hash instead, for example by
registering a throwaway organization with the new password, copying its `password_hash` onto the admin's row, and
deleting the throwaway organization.

## Audit events

Every authentication step is logged as one JSON line on the backend's stdout: `register`, `login`, `logout`,
`logout_all`, `password_change`, `mfa_setup`, `mfa_enable`, `mfa_disable`, `invite_create`, `invite_revoke`,
`invite_token`, `invite_accept`, `user_update`, `user_remove`, `organization_rename`, `access_denied`,
`csrf_rejected`, `cross_site_blocked`, `rate_limited`, `sensitive_action`. See
[Hardening → Audit log](hardening.md#audit-log).
