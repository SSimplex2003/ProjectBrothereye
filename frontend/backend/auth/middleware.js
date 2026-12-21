// auth/middleware.js - request id, security headers, cross-site request guard,
// session loading, authentication, CSRF and role checks.

import crypto from "node:crypto"
import { authConfig } from "./config.js"
import { audit } from "./audit.js"
import { parseCookies, readSessionId } from "./cookies.js"
import { safeEqual } from "./crypto.js"
import { SlidingWindowLimiter, sendTooMany } from "./rate-limit.js"

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"])

export function requestId(req, res, next) {
  req.requestId = crypto.randomUUID()
  res.setHeader("X-Request-ID", req.requestId)
  next()
}

export function cookieParser(req, _res, next) {
  req.cookies = parseCookies(req.headers.cookie)
  next()
}

// The API only ever returns JSON or an MJPEG stream, so the policy can be strict.
export function securityHeaders(req, res, next) {
  res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
  res.setHeader("X-Content-Type-Options", "nosniff")
  res.setHeader("X-Frame-Options", "DENY")
  res.setHeader("Referrer-Policy", "no-referrer")
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin")
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin")
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
  if (req.path.startsWith("/api/")) res.setHeader("Cache-Control", "no-store")
  if (authConfig.enableHsts) res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
  res.removeHeader("X-Powered-By")
  next()
}

/** The origin the browser used, as reported by the gateway (trusted from loopback only). */
export function gatewayOrigin(req) {
  const host = req.get("x-forwarded-host") || req.get("host")
  return `${req.protocol}://${host}`
}

/**
 * Blocks state-changing requests that do not come from BrotherEye's own pages:
 * the browser marks them as cross-site / same-site, or their Origin differs from
 * the origin the gateway was reached on (plus PUBLIC_ORIGINS).
 */
export function crossSiteGuard(extraOrigins = []) {
  return (req, res, next) => {
    if (SAFE_METHODS.has(req.method)) return next()
    const fetchSite = req.headers["sec-fetch-site"]
    const origin = req.headers.origin
    const allowed = [gatewayOrigin(req), ...extraOrigins]
    const badSite = fetchSite && !["same-origin", "none"].includes(fetchSite)
    const badOrigin = origin ? !allowed.includes(origin) : false
    if (badSite || badOrigin) {
      audit(req, "cross_site_blocked", { outcome: "blocked", method: req.method, path: req.path, origin: origin ?? null })
      return res.status(403).json({ error: "Cross-site request blocked" })
    }
    next()
  }
}

const apiLimiter = new SlidingWindowLimiter(authConfig.limits.apiPerIp)
setInterval(() => apiLimiter.sweep(), 60_000).unref()

/** General per-IP ceiling for the whole API (stops floods, not a login defence). */
export function apiRateLimit(req, res, next) {
  const key = `ip:${req.ip}`
  const retry = apiLimiter.retryAfter(key)
  if (retry) {
    audit(req, "rate_limited", { outcome: "blocked", scope: "api", path: req.path })
    return sendTooMany(res, retry)
  }
  apiLimiter.record(key)
  next()
}

/** Attaches req.user / req.authSession when a valid session cookie is present. */
export function loadSession(sessions) {
  return async (req, _res, next) => {
    try {
      const id = readSessionId(req)
      if (id) {
        const found = await sessions.get(id)
        if (found) {
          req.user = found.user
          req.authSession = found.session
        }
      }
      next()
    } catch (err) {
      next(err)
    }
  }
}

export function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: "Authentication required" })
  next()
}

/** Synchronizer-token check: non-GET requests must echo the session's CSRF token. */
export function requireCsrf(req, res, next) {
  if (SAFE_METHODS.has(req.method)) return next()
  const sent = req.get("X-CSRF-Token")
  if (!req.authSession || !safeEqual(sent ?? "", req.authSession.csrfToken)) {
    audit(req, "csrf_rejected", { outcome: "blocked", method: req.method, path: req.path, user_id: req.user?.id ?? null })
    return res.status(403).json({ error: "Invalid CSRF token" })
  }
  next()
}

// Two roles. The administrator is the organization's owner (the account that
// registered it) and the only account that can change anything; viewers read.
const ROLE_RANK = { viewer: 1, admin: 2 }

export function requireRole(minRole) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: "Authentication required" })
    if ((ROLE_RANK[req.user.role] ?? 0) < ROLE_RANK[minRole]) {
      audit(req, "access_denied", { outcome: "blocked", user_id: req.user.id, role: req.user.role, method: req.method, path: req.path })
      return res.status(403).json({ error: "Only your organization's administrator can do this" })
    }
    next()
  }
}

// What a viewer may change. Everything else is the organization's data, which
// only the administrator may change:
//   - their own dashboard layout;
//   - alerts: change an alert's status, flag a new one, re-check alerts;
//   - the schedule: upload a planning CSV (it never creates stations for a viewer);
//   - their own break, when the administrator linked their account to an operator.
const VIEWER_WRITES = [
  [/^(POST|PUT|DELETE)$/, /^\/dashboard\/widgets(\/|$)/],
  [/^PUT$/, /^\/alerts\/[1-9][0-9]{0,9}\/status$/],
  [/^POST$/, /^\/alerts(\/recompute)?$/],
  [/^POST$/, /^\/planning\/import-csv$/],
  [/^POST$/, /^\/me\/breaks\/(start|end)$/],
]

/** Viewers read their organization's data and may only make the changes listed above. */
export function requireWriteRole(req, res, next) {
  if (SAFE_METHODS.has(req.method)) return next()
  if (VIEWER_WRITES.some(([m, p]) => m.test(req.method) && p.test(req.path))) return next()
  return requireRole("admin")(req, res, next)
}

/** Cameras, video and camera events: the administrator, or a viewer the administrator allowed. */
export function hasCameraAccess(user) {
  return user?.role === "admin" || user?.can_view_cameras === true
}

export const NO_CAMERA_ACCESS = "You do not have camera access. Ask your organization's administrator for it."
