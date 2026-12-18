// auth/routes.js - /api/auth/* (registration, login, invitations, session,
// password, 2FA), /api/users/* (the administrator's member and invitation
// management) and /api/organization.
//
// Model: registering creates a new, empty organization whose registrant is its
// one and only administrator. Everybody else joins an organization as a
// read-only viewer, and only through a single-use invitation link the
// administrator sends by email.

import express from "express"
import { z } from "zod"
import { authConfig } from "./config.js"
import { audit, emailHash } from "./audit.js"
import { clearSessionCookie, readCsrfCookie, readSessionId, setCsrfCookie, setSessionCookie } from "./cookies.js"
import {
  TOKEN_PATTERN,
  INVITE_TOKEN_BYTES,
  INVITE_TOKEN_PATTERN,
  decryptSecret,
  encryptSecret,
  generateTotpSecret,
  hashPassword,
  needsRehash,
  randomToken,
  safeEqual,
  sha256Hex,
  verifyPassword,
  verifyTotp,
} from "./crypto.js"
import { mailConfigured, sendInvite } from "./mailer.js"
import { gatewayOrigin, requireAuth, requireCsrf, requireRole } from "./middleware.js"
import { SlidingWindowLimiter, sendTooMany } from "./rate-limit.js"
import { endUserStreams } from "../live-streams.js"

// ---------------------------------------------------------------------------
// Validation (strict: unknown fields are rejected, input is never echoed back)
// ---------------------------------------------------------------------------
const email = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .regex(/^[^@\s]+@[^@\s]+\.[^@\s]+$/, "Enter a valid email address")
const newPassword = z
  .string()
  .min(authConfig.passwordMinLength, `Password must be at least ${authConfig.passwordMinLength} characters`)
  .max(authConfig.passwordMaxLength, `Password must be at most ${authConfig.passwordMaxLength} characters`)
const totpCode = z.string().regex(/^\d{6}$/, "Enter the 6-digit code")
// Organization names are shown back as text only; control characters are refused.
const organizationName = z
  .string()
  .trim()
  .min(2, "Organization name must be at least 2 characters")
  .max(120, "Organization name must be at most 120 characters")
  .regex(/^[^\u0000-\u001f\u007f]+$/, "Organization name contains invalid characters")
const inviteToken = z.string().max(128)

const schemas = {
  register: z.object({ organization_name: organizationName, email, password: newPassword }).strict(),
  login: z
    .object({
      email,
      password: z.string().min(1).max(authConfig.passwordMaxLength),
      totp_code: z.union([totpCode, z.literal("")]).optional(),
      account_type: z.enum(["admin", "viewer"]).optional(),
    })
    .strict(),
  password: z.object({ current_password: z.string().min(1).max(authConfig.passwordMaxLength), new_password: newPassword }).strict(),
  code: z.object({ code: totpCode }).strict(),
  inviteInspect: z.object({ token: inviteToken }).strict(),
  inviteAccept: z.object({ token: inviteToken, password: newPassword }).strict(),
  invite: z.object({ email }).strict(),
  userUpdate: z
    .object({ is_active: z.boolean().optional(), can_view_cameras: z.boolean().optional() })
    .strict()
    .refine((b) => b.is_active !== undefined || b.can_view_cameras !== undefined, { message: "Nothing to change" }),
  empty: z.object({}).strict(),
  organization: z.object({ name: organizationName }).strict(),
}

function parse(schema, req, res) {
  const result = schema.safeParse(req.body ?? {})
  if (!result.success) {
    res.status(422).json({
      error: "Validation failed",
      errors: result.error.issues.map((i) => ({ field: i.path.join(".") || null, message: i.message })),
    })
    return null
  }
  return result.data
}

const GENERIC_LOGIN_ERROR = "Invalid email, password or authentication code"
const INVALID_INVITE = "This invitation link is invalid, has expired or was already used. Ask your administrator for a new one."

export function publicUser(u) {
  return {
    id: u.id,
    email: u.email,
    role: u.role,
    mfa_enabled: Boolean(u.mfa_enabled ?? u.totp_enabled),
    organization: { id: u.organization_id, name: u.organization_name },
    // Viewers see cameras only when the administrator allowed it.
    camera_access: u.role === "admin" || u.can_view_cameras === true,
    camera_access_requested: u.role !== "admin" && !u.can_view_cameras && Boolean(u.camera_access_requested_at),
  }
}

const validId = (v) => /^[1-9][0-9]{0,9}$/.test(String(v)) && Number(v) <= 2147483647

// ---------------------------------------------------------------------------
// Rate limiters
// ---------------------------------------------------------------------------
const loginIpLimiter = new SlidingWindowLimiter(authConfig.limits.loginPerIp)
const loginEmailLimiter = new SlidingWindowLimiter(authConfig.limits.loginPerEmail)
const registerIpLimiter = new SlidingWindowLimiter(authConfig.limits.registerPerIp)
const sensitiveUserLimiter = new SlidingWindowLimiter(authConfig.limits.sensitivePerUser)
const invitesUserLimiter = new SlidingWindowLimiter(authConfig.limits.invitesPerUser)
const inviteTokenIpLimiter = new SlidingWindowLimiter(authConfig.limits.inviteTokenPerIp)
setInterval(() => {
  for (const l of [loginIpLimiter, loginEmailLimiter, registerIpLimiter, sensitiveUserLimiter, invitesUserLimiter, inviteTokenIpLimiter]) l.sweep()
}, 5 * 60_000).unref()

// ---------------------------------------------------------------------------
// Pre-session CSRF: double-submit cookie (login, registration, invitations)
// ---------------------------------------------------------------------------
function requirePreSessionCsrf(req, res, next) {
  const cookie = readCsrfCookie(req)
  const header = req.get("X-CSRF-Token")
  if (!cookie || !TOKEN_PATTERN.test(cookie) || !safeEqual(header ?? "", cookie)) {
    audit(req, "csrf_rejected", { outcome: "blocked", method: req.method, path: req.path })
    return res.status(403).json({ error: "Invalid CSRF token" })
  }
  next()
}

export function createAuthRouter({ pool, sessions }) {
  const router = express.Router()

  async function registrationOpen() {
    if (authConfig.allowRegistration) return true
    // With sign-up closed, a brand-new install can still create its first organization.
    const r = await pool.query("SELECT NOT EXISTS (SELECT 1 FROM users) AS empty")
    return r.rows[0].empty
  }

  async function startSession(req, res, userId) {
    // Session fixation defence: whatever id the browser presented is discarded.
    await sessions.destroy(readSessionId(req))
    const { id, csrfToken } = await sessions.create(userId, { ip: req.ip, userAgent: req.get("User-Agent") })
    setSessionCookie(res, id)
    return csrfToken
  }

  // GET /api/auth/config - what the sign-in page needs to know
  router.get("/config", async (req, res, next) => {
    try {
      res.json({
        registration_open: await registrationOpen(),
        password_min_length: authConfig.passwordMinLength,
        password_max_length: authConfig.passwordMaxLength,
      })
    } catch (e) {
      next(e)
    }
  })

  // GET /api/auth/csrf - issue (or reuse) the pre-session double-submit token
  router.get("/csrf", (req, res) => {
    let token = readCsrfCookie(req)
    if (!token || !TOKEN_PATTERN.test(token)) {
      token = randomToken(32)
      setCsrfCookie(res, token)
    }
    res.json({ csrf_token: token })
  })

  // POST /api/auth/register { organization_name, email, password }
  // Creates a new organization and its administrator, then signs them in.
  router.post("/register", requirePreSessionCsrf, async (req, res, next) => {
    try {
      const ipKey = `ip:${req.ip}`
      const retry = registerIpLimiter.retryAfter(ipKey)
      if (retry) {
        audit(req, "register", { outcome: "blocked", reason: "rate_limited" })
        return sendTooMany(res, retry)
      }
      registerIpLimiter.record(ipKey)

      if (!(await registrationOpen())) {
        audit(req, "register", { outcome: "failure", reason: "registration_closed" })
        return res.status(403).json({ error: "Registration of new organizations is closed." })
      }

      const body = parse(schemas.register, req, res)
      if (!body) return

      const passwordHash = await hashPassword(body.password)
      const client = await pool.connect()
      let user
      try {
        await client.query("BEGIN")
        const org = await client.query("INSERT INTO organizations (name) VALUES ($1) RETURNING id, name", [body.organization_name])
        const created = await client.query(
          `INSERT INTO users (email, password_hash, role, is_active, organization_id)
           VALUES ($1, $2, 'admin', TRUE, $3)
           ON CONFLICT (email) DO NOTHING
           RETURNING id, email, role, totp_enabled, organization_id`,
          [body.email, passwordHash, org.rows[0].id],
        )
        if (!created.rows.length) {
          await client.query("ROLLBACK")
          audit(req, "register", { outcome: "failure", reason: "duplicate", email_hash: emailHash(body.email) })
          return res.status(409).json({ error: "An account with this email already exists" })
        }
        await client.query("COMMIT")
        user = { ...created.rows[0], organization_name: org.rows[0].name }
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {})
        throw e
      } finally {
        client.release()
      }

      const csrfToken = await startSession(req, res, user.id)
      audit(req, "register", { outcome: "success", user_id: user.id, organization_id: user.organization_id, email_hash: emailHash(user.email) })
      res.status(201).json({ user: publicUser(user), csrf_token: csrfToken })
    } catch (e) {
      next(e)
    }
  })

  // POST /api/auth/login { email, password, totp_code?, account_type? }
  router.post("/login", requirePreSessionCsrf, async (req, res, next) => {
    try {
      const ipKey = `ip:${req.ip}`
      const rawEmail = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : ""
      const emailKey = `email:${rawEmail}`
      const retry = Math.max(loginIpLimiter.retryAfter(ipKey), rawEmail ? loginEmailLimiter.retryAfter(emailKey) : 0)
      if (retry) {
        audit(req, "login", { outcome: "blocked", reason: "rate_limited", email_hash: emailHash(rawEmail) })
        return sendTooMany(res, retry)
      }

      const body = parse(schemas.login, req, res)
      if (!body) return

      const { rows } = await pool.query(
        `SELECT u.id, u.email, u.password_hash, u.role, u.is_active, u.totp_enabled, u.totp_secret_enc, u.totp_last_step,
                u.organization_id, o.name AS organization_name, u.can_view_cameras, u.camera_access_requested_at
           FROM users u LEFT JOIN organizations o ON o.id = u.organization_id
          WHERE u.email = $1`,
        [body.email],
      )
      const user = rows[0]
      // Always run Argon2 (against a dummy hash for unknown emails) so timing does not reveal accounts.
      const passwordOk = await verifyPassword(user?.password_hash ?? null, body.password)

      let reason = null
      let matchedStep = null
      if (!user) reason = "unknown_email"
      else if (!passwordOk) reason = "bad_password"
      else if (!user.is_active || !user.organization_id) reason = "inactive"
      // The sign-in page says which kind of account it is for; the wrong kind gets the generic error.
      else if (body.account_type && body.account_type !== user.role) reason = "wrong_account_type"
      else if (user.totp_enabled) {
        try {
          const secret = decryptSecret(user.totp_secret_enc, user.id)
          const last = user.totp_last_step === null ? null : Number(user.totp_last_step)
          matchedStep = verifyTotp(secret, body.totp_code ?? "", last)
        } catch {
          matchedStep = null
        }
        if (matchedStep === null) reason = "bad_totp"
      }

      if (reason) {
        loginIpLimiter.record(ipKey)
        loginEmailLimiter.record(`email:${body.email}`)
        audit(req, "login", { outcome: "failure", reason, email_hash: emailHash(body.email) })
        return res.status(401).json({ error: GENERIC_LOGIN_ERROR })
      }

      loginEmailLimiter.reset(`email:${body.email}`)
      await pool.query(
        `UPDATE users SET last_login_at = NOW(), totp_last_step = COALESCE($2, totp_last_step) WHERE id = $1`,
        [user.id, matchedStep],
      )
      if (needsRehash(user.password_hash)) {
        await pool.query("UPDATE users SET password_hash = $2 WHERE id = $1", [user.id, await hashPassword(body.password)])
      }
      const csrfToken = await startSession(req, res, user.id)
      audit(req, "login", { outcome: "success", user_id: user.id, mfa: user.totp_enabled })
      res.json({ user: publicUser(user), csrf_token: csrfToken })
    } catch (e) {
      next(e)
    }
  })

  // ---- invitations (no session; the token is the credential) ----------------

  /** Per-IP limit on failed token checks. Returns false (and answers 429) when limited. */
  function inviteLimited(req, res) {
    const retry = inviteTokenIpLimiter.retryAfter(`ip:${req.ip}`)
    if (retry) {
      audit(req, "invite_token", { outcome: "blocked", reason: "rate_limited", path: req.path })
      sendTooMany(res, retry)
      return true
    }
    return false
  }
  function inviteFailed(req, res, event, reason) {
    inviteTokenIpLimiter.record(`ip:${req.ip}`)
    audit(req, event, { outcome: "failure", reason })
    res.status(400).json({ error: INVALID_INVITE })
  }

  // POST /api/auth/invite/inspect { token } -> { email, organization_name, expires_at }
  router.post("/invite/inspect", requirePreSessionCsrf, async (req, res, next) => {
    try {
      if (inviteLimited(req, res)) return
      const body = parse(schemas.inviteInspect, req, res)
      if (!body) return
      if (!INVITE_TOKEN_PATTERN.test(body.token)) return inviteFailed(req, res, "invite_inspect", "malformed")
      const { rows } = await pool.query(
        `SELECT i.email, i.expires_at, o.name AS organization_name
           FROM invitations i JOIN organizations o ON o.id = i.organization_id
          WHERE i.token_hash = $1 AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > NOW()`,
        [sha256Hex(body.token)],
      )
      if (!rows.length) return inviteFailed(req, res, "invite_inspect", "invalid")
      res.json(rows[0])
    } catch (e) {
      next(e)
    }
  })

  // POST /api/auth/invite/accept { token, password } - creates the viewer and signs them in
  router.post("/invite/accept", requirePreSessionCsrf, async (req, res, next) => {
    try {
      if (inviteLimited(req, res)) return
      const body = parse(schemas.inviteAccept, req, res)
      if (!body) return
      if (!INVITE_TOKEN_PATTERN.test(body.token)) return inviteFailed(req, res, "invite_accept", "malformed")

      const passwordHash = await hashPassword(body.password)
      const client = await pool.connect()
      let user
      try {
        await client.query("BEGIN")
        // Single use: only one request can flip accepted_at, however many race.
        const inv = await client.query(
          `UPDATE invitations SET accepted_at = NOW()
            WHERE token_hash = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > NOW()
            RETURNING id, organization_id, email`,
          [sha256Hex(body.token)],
        )
        if (!inv.rows.length) {
          await client.query("ROLLBACK")
          return inviteFailed(req, res, "invite_accept", "invalid")
        }
        const { organization_id, email: invitedEmail } = inv.rows[0]
        const created = await client.query(
          `INSERT INTO users (email, password_hash, role, is_active, organization_id)
           VALUES ($1, $2, 'viewer', TRUE, $3)
           ON CONFLICT (email) DO NOTHING
           RETURNING id, email, role, totp_enabled, organization_id`,
          [invitedEmail, passwordHash, organization_id],
        )
        if (!created.rows.length) {
          await client.query("ROLLBACK")
          audit(req, "invite_accept", { outcome: "failure", reason: "duplicate", email_hash: emailHash(invitedEmail) })
          return res.status(409).json({ error: "An account with this email already exists. Sign in instead." })
        }
        const org = await client.query("SELECT name FROM organizations WHERE id = $1", [organization_id])
        await client.query("COMMIT")
        user = { ...created.rows[0], organization_name: org.rows[0]?.name }
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {})
        throw e
      } finally {
        client.release()
      }

      const csrfToken = await startSession(req, res, user.id)
      audit(req, "invite_accept", { outcome: "success", user_id: user.id, organization_id: user.organization_id })
      res.status(201).json({ user: publicUser(user), csrf_token: csrfToken })
    } catch (e) {
      next(e)
    }
  })

  // GET /api/auth/me - restore the session on page load
  // POST /api/auth/camera-access/request - a viewer asks the administrator for camera access
  router.post("/camera-access/request", requireAuth, requireCsrf, async (req, res, next) => {
    try {
      if (!parse(schemas.empty, req, res)) return
      if (req.user.role !== "viewer") return res.status(400).json({ error: "Only viewers need to ask for camera access" })
      if (req.user.can_view_cameras) return res.status(200).json({ status: "granted" })
      await pool.query(
        "UPDATE users SET camera_access_requested_at = COALESCE(camera_access_requested_at, NOW()) WHERE id = $1 AND role = 'viewer'",
        [req.user.id],
      )
      audit(req, "camera_access_request", { outcome: "success", user_id: req.user.id, organization_id: req.user.organization_id })
      res.status(202).json({ status: "requested" })
    } catch (e) {
      next(e)
    }
  })

  router.get("/me", requireAuth, (req, res) => {
    res.json({ user: publicUser(req.user), csrf_token: req.authSession.csrfToken })
  })

  // POST /api/auth/logout
  router.post("/logout", requireAuth, requireCsrf, async (req, res, next) => {
    try {
      await sessions.destroy(readSessionId(req))
      clearSessionCookie(res)
      audit(req, "logout", { outcome: "success", user_id: req.user.id })
      res.status(204).end()
    } catch (e) {
      next(e)
    }
  })

  // POST /api/auth/logout-all - end every session of this user, including this one
  router.post("/logout-all", requireAuth, requireCsrf, async (req, res, next) => {
    try {
      await sessions.destroyAllForUser(req.user.id)
      clearSessionCookie(res)
      audit(req, "logout_all", { outcome: "success", user_id: req.user.id })
      res.status(204).end()
    } catch (e) {
      next(e)
    }
  })

  function limitSensitive(req, res) {
    const key = `user:${req.user.id}`
    const retry = sensitiveUserLimiter.retryAfter(key)
    if (retry) {
      audit(req, "sensitive_action", { outcome: "blocked", reason: "rate_limited", user_id: req.user.id, path: req.path })
      sendTooMany(res, retry)
      return null
    }
    return key
  }

  // POST /api/auth/password - change password; signs out every other session
  router.post("/password", requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const key = limitSensitive(req, res)
      if (!key) return
      const body = parse(schemas.password, req, res)
      if (!body) return
      const { rows } = await pool.query("SELECT password_hash FROM users WHERE id = $1", [req.user.id])
      if (!(await verifyPassword(rows[0]?.password_hash ?? null, body.current_password))) {
        sensitiveUserLimiter.record(key)
        audit(req, "password_change", { outcome: "failure", reason: "bad_password", user_id: req.user.id })
        return res.status(400).json({ error: "Current password is incorrect" })
      }
      await pool.query("UPDATE users SET password_hash = $2, password_changed_at = NOW() WHERE id = $1", [
        req.user.id,
        await hashPassword(body.new_password),
      ])
      await sessions.destroyAllForUser(req.user.id, req.authSession.idHash)
      sensitiveUserLimiter.reset(key)
      audit(req, "password_change", { outcome: "success", user_id: req.user.id })
      res.status(204).end()
    } catch (e) {
      next(e)
    }
  })

  // POST /api/auth/mfa/setup - create a pending TOTP secret
  router.post("/mfa/setup", requireAuth, requireCsrf, async (req, res, next) => {
    try {
      if (req.user.mfa_enabled) return res.status(409).json({ error: "Two-factor authentication is already enabled" })
      const secret = generateTotpSecret()
      await pool.query("UPDATE users SET totp_secret_enc = $2, totp_last_step = NULL WHERE id = $1", [
        req.user.id,
        encryptSecret(secret, req.user.id),
      ])
      const label = encodeURIComponent(`BrotherEye:${req.user.email}`)
      audit(req, "mfa_setup", { outcome: "success", user_id: req.user.id })
      res.json({ secret, otpauth_uri: `otpauth://totp/${label}?secret=${secret}&issuer=BrotherEye&algorithm=SHA1&digits=6&period=30` })
    } catch (e) {
      next(e)
    }
  })

  async function checkCode(req, res, key) {
    const body = parse(schemas.code, req, res)
    if (!body) return null
    const { rows } = await pool.query("SELECT totp_secret_enc, totp_last_step FROM users WHERE id = $1", [req.user.id])
    const row = rows[0]
    if (!row?.totp_secret_enc) {
      res.status(409).json({ error: "Start two-factor setup first" })
      return null
    }
    let step = null
    try {
      const last = row.totp_last_step === null ? null : Number(row.totp_last_step)
      step = verifyTotp(decryptSecret(row.totp_secret_enc, req.user.id), body.code, last)
    } catch {
      step = null
    }
    if (step === null) {
      sensitiveUserLimiter.record(key)
      res.status(400).json({ error: "Invalid authentication code" })
      return null
    }
    return step
  }

  // POST /api/auth/mfa/enable - confirm the pending secret with a code
  router.post("/mfa/enable", requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const key = limitSensitive(req, res)
      if (!key) return
      if (req.user.mfa_enabled) return res.status(409).json({ error: "Two-factor authentication is already enabled" })
      const step = await checkCode(req, res, key)
      if (step === null) return audit(req, "mfa_enable", { outcome: "failure", user_id: req.user.id })
      await pool.query("UPDATE users SET totp_enabled = TRUE, totp_last_step = $2 WHERE id = $1", [req.user.id, step])
      sensitiveUserLimiter.reset(key)
      audit(req, "mfa_enable", { outcome: "success", user_id: req.user.id })
      res.status(204).end()
    } catch (e) {
      next(e)
    }
  })

  // POST /api/auth/mfa/disable - requires a current code
  router.post("/mfa/disable", requireAuth, requireCsrf, async (req, res, next) => {
    try {
      const key = limitSensitive(req, res)
      if (!key) return
      if (!req.user.mfa_enabled) return res.status(409).json({ error: "Two-factor authentication is not enabled" })
      const step = await checkCode(req, res, key)
      if (step === null) return audit(req, "mfa_disable", { outcome: "failure", user_id: req.user.id })
      await pool.query(
        "UPDATE users SET totp_enabled = FALSE, totp_secret_enc = NULL, totp_last_step = NULL WHERE id = $1",
        [req.user.id],
      )
      sensitiveUserLimiter.reset(key)
      audit(req, "mfa_disable", { outcome: "success", user_id: req.user.id })
      res.status(204).end()
    } catch (e) {
      next(e)
    }
  })

  return router
}

// ---------------------------------------------------------------------------
// /api/users - the administrator's view of their own organization only
// ---------------------------------------------------------------------------
export function createUsersRouter({ pool, sessions }) {
  const router = express.Router()
  router.use(requireAuth, requireRole("admin"), requireCsrf)

  const MEMBER_COLS =
    "id, email, role, is_active, totp_enabled AS mfa_enabled, created_at, last_login_at, can_view_cameras, camera_access_requested_at"

  // GET /api/users -> { members, invitations } (pending invitations only)
  router.get("/", async (req, res, next) => {
    try {
      const org = req.user.organization_id
      const [members, invitations] = await Promise.all([
        pool.query(`SELECT ${MEMBER_COLS} FROM users WHERE organization_id = $1 ORDER BY (role = 'admin') DESC, created_at ASC`, [org]),
        pool.query(
          `SELECT id, email, created_at, expires_at FROM invitations
            WHERE organization_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > NOW()
            ORDER BY created_at DESC`,
          [org],
        ),
      ])
      res.json({ members: members.rows, invitations: invitations.rows, mail_configured: mailConfigured() })
    } catch (e) {
      next(e)
    }
  })

  // POST /api/users/invite { email } - single-use link, emailed or handed back
  router.post("/invite", async (req, res, next) => {
    try {
      const key = `user:${req.user.id}`
      const retry = invitesUserLimiter.retryAfter(key)
      if (retry) {
        audit(req, "invite_create", { outcome: "blocked", reason: "rate_limited", user_id: req.user.id })
        return sendTooMany(res, retry)
      }
      const body = parse(schemas.invite, req, res)
      if (!body) return
      invitesUserLimiter.record(key)
      const org = req.user.organization_id

      const member = await pool.query("SELECT 1 FROM users WHERE email = $1 AND organization_id = $2", [body.email, org])
      if (member.rows.length) return res.status(409).json({ error: "This person is already a member of your organization" })

      const token = randomToken(INVITE_TOKEN_BYTES)
      const client = await pool.connect()
      let invitation
      try {
        await client.query("BEGIN")
        // A new invitation replaces any earlier link for the same address.
        await client.query(
          `UPDATE invitations SET revoked_at = NOW()
            WHERE organization_id = $1 AND email = $2 AND accepted_at IS NULL AND revoked_at IS NULL`,
          [org, body.email],
        )
        const r = await client.query(
          `INSERT INTO invitations (organization_id, email, token_hash, invited_by, expires_at)
           VALUES ($1, $2, $3, $4, NOW() + make_interval(hours => $5))
           RETURNING id, email, created_at, expires_at`,
          [org, body.email, sha256Hex(token), req.user.id, authConfig.inviteTtlHours],
        )
        await client.query("COMMIT")
        invitation = r.rows[0]
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {})
        throw e
      } finally {
        client.release()
      }

      // The token travels in the fragment: browsers never send it to a server,
      // so it stays out of access logs and Referer headers.
      const url = `${authConfig.appUrl || gatewayOrigin(req)}/invite#token=${token}`
      let emailed = false
      let mailError = false
      try {
        // Never email a link that would travel over plain HTTP.
        if (url.startsWith("https://")) emailed = await sendInvite({
          to: body.email,
          organizationName: req.user.organization_name,
          inviterEmail: req.user.email,
          url,
          expiresAt: invitation.expires_at,
        })
      } catch (e) {
        mailError = true
        console.error("[Mail] Invitation could not be sent:", e?.code || e?.message || "error")
      }
      audit(req, "invite_create", {
        outcome: "success",
        user_id: req.user.id,
        organization_id: org,
        invitation_id: invitation.id,
        email_hash: emailHash(body.email),
        emailed,
      })
      res.status(201).json({ invitation, emailed, ...(emailed ? {} : { invite_url: url, mail_error: mailError }) })
    } catch (e) {
      next(e)
    }
  })

  // DELETE /api/users/invites/:id - revoke a pending invitation
  router.delete("/invites/:id", async (req, res, next) => {
    try {
      if (!validId(req.params.id)) return res.status(404).json({ error: "Invitation not found" })
      const { rows } = await pool.query(
        `UPDATE invitations SET revoked_at = NOW()
          WHERE id = $1 AND organization_id = $2 AND accepted_at IS NULL AND revoked_at IS NULL
          RETURNING id`,
        [Number(req.params.id), req.user.organization_id],
      )
      if (!rows.length) return res.status(404).json({ error: "Invitation not found" })
      audit(req, "invite_revoke", { outcome: "success", user_id: req.user.id, invitation_id: rows[0].id })
      res.status(204).end()
    } catch (e) {
      next(e)
    }
  })

  /** :id as a viewer of the caller's organization (never the admin), or 404/400. */
  function targetId(req, res) {
    if (!validId(req.params.id)) {
      res.status(404).json({ error: "User not found" })
      return null
    }
    const id = Number(req.params.id)
    if (id === req.user.id) {
      res.status(400).json({ error: "You cannot deactivate or remove your own account." })
      return null
    }
    return id
  }

  // PATCH /api/users/:id { is_active } - viewers only
  router.patch("/:id", async (req, res, next) => {
    try {
      const id = targetId(req, res)
      if (id === null) return
      const body = parse(schemas.userUpdate, req, res)
      if (!body) return
      const camera = body.can_view_cameras !== undefined
      const { rows } = await pool.query(
        `UPDATE users
            SET is_active = COALESCE($3, is_active),
                can_view_cameras = COALESCE($4, can_view_cameras),
                camera_access_requested_at = CASE WHEN $5::boolean THEN NULL ELSE camera_access_requested_at END
          WHERE id = $1 AND organization_id = $2 AND role = 'viewer'
          RETURNING ${MEMBER_COLS}`,
        [id, req.user.organization_id, body.is_active ?? null, body.can_view_cameras ?? null, camera],
      )
      if (!rows.length) return res.status(404).json({ error: "User not found" })
      // Deactivation ends that user's sessions, so it applies immediately; losing
      // camera access or the account also cuts any video stream still open.
      if (body.is_active === false) await sessions.destroyAllForUser(id)
      if (body.is_active === false || body.can_view_cameras === false) endUserStreams(id)
      audit(req, "user_update", {
        outcome: "success",
        user_id: req.user.id,
        target_user_id: id,
        ...(body.is_active !== undefined ? { is_active: body.is_active } : {}),
        ...(camera ? { can_view_cameras: body.can_view_cameras } : {}),
      })
      res.json(rows[0])
    } catch (e) {
      next(e)
    }
  })

  // DELETE /api/users/:id - remove a viewer (their sessions go with the account)
  router.delete("/:id", async (req, res, next) => {
    try {
      const id = targetId(req, res)
      if (id === null) return
      const { rows } = await pool.query(
        "DELETE FROM users WHERE id = $1 AND organization_id = $2 AND role = 'viewer' RETURNING id",
        [id, req.user.organization_id],
      )
      if (!rows.length) return res.status(404).json({ error: "User not found" })
      await pool.query("DELETE FROM dashboard_widgets WHERE user_id = $1", [String(id)])
      endUserStreams(id)
      audit(req, "user_remove", { outcome: "success", user_id: req.user.id, target_user_id: id })
      res.status(204).end()
    } catch (e) {
      next(e)
    }
  })

  return router
}

// ---------------------------------------------------------------------------
// /api/organization - any member reads it, only the administrator renames it
// ---------------------------------------------------------------------------
export function createOrganizationRouter({ pool }) {
  const router = express.Router()
  router.use(requireAuth, requireCsrf)

  const summary = (org) =>
    pool
      .query(
        `SELECT o.id, o.name, o.created_at,
                (SELECT COUNT(*)::int FROM users u WHERE u.organization_id = o.id) AS member_count
           FROM organizations o WHERE o.id = $1`,
        [org],
      )
      .then((r) => r.rows[0])

  router.get("/", async (req, res, next) => {
    try {
      res.json(await summary(req.user.organization_id))
    } catch (e) {
      next(e)
    }
  })

  router.patch("/", requireRole("admin"), async (req, res, next) => {
    try {
      const body = parse(schemas.organization, req, res)
      if (!body) return
      await pool.query("UPDATE organizations SET name = $2 WHERE id = $1", [req.user.organization_id, body.name])
      audit(req, "organization_rename", { outcome: "success", user_id: req.user.id, organization_id: req.user.organization_id })
      res.json(await summary(req.user.organization_id))
    } catch (e) {
      next(e)
    }
  })

  return router
}
