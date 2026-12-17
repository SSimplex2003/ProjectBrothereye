// auth/routes.js - /api/auth/* (login, registration, session, password, 2FA)
// and /api/users/* (admin user management).

import express from "express"
import { z } from "zod"
import { authConfig } from "./config.js"
import { audit, emailHash } from "./audit.js"
import { clearSessionCookie, readCsrfCookie, readSessionId, setCsrfCookie, setSessionCookie } from "./cookies.js"
import {
  TOKEN_PATTERN,
  decryptSecret,
  encryptSecret,
  generateTotpSecret,
  hashPassword,
  needsRehash,
  randomToken,
  safeEqual,
  verifyPassword,
  verifyTotp,
} from "./crypto.js"
import { requireAuth, requireCsrf, requireRole } from "./middleware.js"
import { SlidingWindowLimiter, sendTooMany } from "./rate-limit.js"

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

const schemas = {
  register: z.object({ email, password: newPassword }).strict(),
  login: z
    .object({
      email,
      password: z.string().min(1).max(authConfig.passwordMaxLength),
      totp_code: z.union([totpCode, z.literal("")]).optional(),
    })
    .strict(),
  password: z.object({ current_password: z.string().min(1).max(authConfig.passwordMaxLength), new_password: newPassword }).strict(),
  code: z.object({ code: totpCode }).strict(),
  userUpdate: z
    .object({ role: z.enum(["admin", "operator", "viewer"]).optional(), is_active: z.boolean().optional() })
    .strict()
    .refine((v) => v.role !== undefined || v.is_active !== undefined, "Nothing to update"),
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

function publicUser(u) {
  return { id: u.id, email: u.email, role: u.role, mfa_enabled: Boolean(u.mfa_enabled ?? u.totp_enabled) }
}

// ---------------------------------------------------------------------------
// Rate limiters
// ---------------------------------------------------------------------------
const loginIpLimiter = new SlidingWindowLimiter(authConfig.limits.loginPerIp)
const loginEmailLimiter = new SlidingWindowLimiter(authConfig.limits.loginPerEmail)
const registerIpLimiter = new SlidingWindowLimiter(authConfig.limits.registerPerIp)
const sensitiveUserLimiter = new SlidingWindowLimiter(authConfig.limits.sensitivePerUser)
setInterval(() => {
  for (const l of [loginIpLimiter, loginEmailLimiter, registerIpLimiter, sensitiveUserLimiter]) l.sweep()
}, 5 * 60_000).unref()

// ---------------------------------------------------------------------------
// Pre-session CSRF: double-submit cookie (used by login and register only)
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

  async function userCount() {
    const r = await pool.query("SELECT COUNT(*)::int AS n FROM users")
    return r.rows[0].n
  }

  async function registrationOpen() {
    return authConfig.allowRegistration || (await userCount()) === 0
  }

  async function startSession(req, res, userId) {
    // Session fixation defence: whatever id the browser presented is discarded.
    await sessions.destroy(readSessionId(req))
    const { id, csrfToken } = await sessions.create(userId, { ip: req.ip, userAgent: req.get("User-Agent") })
    setSessionCookie(res, id)
    return csrfToken
  }

  // GET /api/auth/config - what the login page needs to know
  router.get("/config", async (req, res, next) => {
    try {
      res.json({
        registration_open: await registrationOpen(),
        first_user: (await userCount()) === 0,
        approval_required: authConfig.registrationNeedsApproval,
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

  // POST /api/auth/register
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
        return res.status(403).json({ error: "Registration is closed. Ask an administrator for an account." })
      }

      const body = parse(schemas.register, req, res)
      if (!body) return

      const passwordHash = await hashPassword(body.password)
      // The first account ever created becomes the administrator; everyone
      // after that starts as a read-only viewer until an admin promotes them
      // (and, with REGISTRATION_REQUIRES_APPROVAL, deactivated until approved).
      const result = await pool.query(
        `INSERT INTO users (email, password_hash, role, is_active)
         VALUES ($1, $2,
                 CASE WHEN EXISTS (SELECT 1 FROM users) THEN 'viewer' ELSE 'admin' END,
                 NOT EXISTS (SELECT 1 FROM users) OR NOT $3::boolean)
         ON CONFLICT (email) DO NOTHING
         RETURNING id, email, role, is_active`,
        [body.email, passwordHash, authConfig.registrationNeedsApproval],
      )
      if (!result.rows.length) {
        audit(req, "register", { outcome: "failure", reason: "duplicate", email_hash: emailHash(body.email) })
        return res.status(409).json({ error: "An account with this email already exists" })
      }
      const user = result.rows[0]
      if (user.role === "admin") {
        // The first account adopts cameras that existed before accounts did.
        await pool.query("UPDATE cameras SET owner_user_id = $1 WHERE owner_user_id IS NULL", [user.id])
      }
      audit(req, "register", { outcome: "success", user_id: user.id, role: user.role, email_hash: emailHash(user.email) })
      res.status(201).json({ email: user.email, role: user.role, pending_approval: !user.is_active })
    } catch (e) {
      next(e)
    }
  })

  // POST /api/auth/login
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
        `SELECT id, email, password_hash, role, is_active, totp_enabled, totp_secret_enc, totp_last_step
           FROM users WHERE email = $1`,
        [body.email],
      )
      const user = rows[0]
      // Always run Argon2 (against a dummy hash for unknown emails) so timing does not reveal accounts.
      const passwordOk = await verifyPassword(user?.password_hash ?? null, body.password)

      let reason = null
      let matchedStep = null
      if (!user) reason = "unknown_email"
      else if (!passwordOk) reason = "bad_password"
      else if (!user.is_active) reason = "inactive"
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

  // GET /api/auth/me - restore the session on page load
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

export function createUsersRouter({ pool, sessions }) {
  const router = express.Router()
  router.use(requireAuth, requireRole("admin"), requireCsrf)

  // GET /api/users
  router.get("/", async (_req, res, next) => {
    try {
      const { rows } = await pool.query(
        `SELECT id, email, role, is_active, totp_enabled AS mfa_enabled, created_at, last_login_at
           FROM users ORDER BY created_at ASC`,
      )
      res.json(rows)
    } catch (e) {
      next(e)
    }
  })

  // PATCH /api/users/:id  { role?, is_active? }
  router.patch("/:id", async (req, res, next) => {
    try {
      if (!/^[1-9][0-9]{0,9}$/.test(req.params.id) || Number(req.params.id) > 2147483647) {
        return res.status(404).json({ error: "User not found" })
      }
      const id = Number(req.params.id)
      if (id === req.user.id) {
        return res.status(400).json({ error: "You cannot change your own role or status. Ask another admin." })
      }
      const body = parse(schemas.userUpdate, req, res)
      if (!body) return
      const { rows } = await pool.query(
        `UPDATE users
            SET role = COALESCE($2, role),
                is_active = COALESCE($3, is_active)
          WHERE id = $1
          RETURNING id, email, role, is_active, totp_enabled AS mfa_enabled, created_at, last_login_at`,
        [id, body.role ?? null, body.is_active ?? null],
      )
      if (!rows.length) return res.status(404).json({ error: "User not found" })
      // Any change to role or status ends that user's sessions, so it applies immediately.
      await sessions.destroyAllForUser(id)
      audit(req, "user_update", { outcome: "success", user_id: req.user.id, target_user_id: id, ...body })
      res.json(rows[0])
    } catch (e) {
      next(e)
    }
  })

  return router
}
