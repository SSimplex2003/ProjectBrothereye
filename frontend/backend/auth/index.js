// auth/index.js - wires authentication and the security middleware into the app.
//
// Request pipeline for /api/* (in order):
//   request id -> security headers -> JSON body -> cookies
//   -> per-IP rate limit -> cross-site guard -> load session
//   -> /api/auth/*, /api/users/* and /api/organization (their own checks)
//   -> everything else: authenticated + CSRF token + write role for non-GET
// Only GET /api/health, sign-in, registration and invitation acceptance are
// reachable without a session. Every data route is scoped to the caller's
// organization (req.user.organization_id) in server.js and streams.js.

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { authConfig } from "./config.js"
import { audit } from "./audit.js"
import {
  apiRateLimit,
  cookieParser,
  crossSiteGuard,
  loadSession,
  requestId,
  requireAuth,
  requireCsrf,
  requireWriteRole,
  securityHeaders,
} from "./middleware.js"
import { createAuthRouter, createOrganizationRouter, createUsersRouter } from "./routes.js"
import { createSessionStore } from "./sessions.js"

export { authConfig }

const PUBLIC_API_PATHS = new Set(["/health"])

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SCHEMA_FILES = ["005_auth.sql", "006_camera_owner.sql", "007_organizations.sql", "008_viewer_camera_access.sql"].map((f) => path.join(__dirname, "..", "..", "scripts", f))

/** Middleware that must run before body parsing and CORS. */
export function installEarlyMiddleware(app) {
  app.disable("x-powered-by")
  app.set("trust proxy", authConfig.trustProxy)
  app.use(requestId)
  app.use(securityHeaders)
}

/** Everything after CORS + body parsing: rate limit, sessions, auth routes, guards. */
export function installAuth(app, { pool }) {
  const sessions = createSessionStore(pool)

  app.use(cookieParser)
  app.use("/api", apiRateLimit)
  app.use("/api", contentTypeGuard, jsonShapeGuard)
  app.use(crossSiteGuard(authConfig.publicOrigins))
  app.use(loadSession(sessions))

  app.use("/api/auth", createAuthRouter({ pool, sessions }))
  app.use("/api/users", createUsersRouter({ pool, sessions }))
  app.use("/api/organization", createOrganizationRouter({ pool }))

  app.use("/api", (req, res, next) => (PUBLIC_API_PATHS.has(req.path) ? next() : requireAuth(req, res, next)))
  app.use("/api", requireCsrf, requireWriteRole)

  // Housekeeping: drop expired sessions every 10 minutes.
  setInterval(() => {
    sessions.purgeExpired().catch((e) => console.error("[Auth] Session purge failed:", e.message))
  }, 10 * 60_000).unref()

  return { sessions }
}

/** Final error handler: no stack traces or internal messages leave the server. */
// The API speaks JSON only. The one upload endpoint takes text/csv and nothing
// else; any other body type (XML, multipart, form posts, PHP, octet-stream ...)
// is refused before a handler ever sees it.
const CSV_UPLOAD_PATHS = new Set(["/planning/import-csv"])
export function contentTypeGuard(req, res, next) {
  const hasBody = Number(req.headers["content-length"] || 0) > 0 || req.headers["transfer-encoding"] !== undefined
  if (!hasBody) return next()
  const type = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase()
  const expected = CSV_UPLOAD_PATHS.has(req.path) ? "text/csv" : "application/json"
  if (type !== expected) return res.status(415).json({ error: `Unsupported content type (expected ${expected})` })
  next()
}

export function errorHandler(err, req, res, _next) {
  if (err?.type === "entity.parse.failed") return res.status(400).json({ error: "Malformed JSON body" })
  if (err?.type === "entity.too.large") return res.status(413).json({ error: "Request body too large" })
  audit(req, "unhandled_exception", { outcome: "failure", method: req.method, path: req.path })
  console.error(`[Error] request_id=${req.requestId}`, err?.stack ?? err)
  if (res.headersSent) return
  res.status(500).json({ error: "Internal server error", request_id: req.requestId })
}

/** Applies the auth, camera-ownership and organization migrations (all idempotent). */
export async function ensureAuthSchema(pool) {
  for (const file of SCHEMA_FILES) await pool.query(fs.readFileSync(file, "utf8"))
  console.log("[Auth] Schema ready (users, sessions, organizations, invitations)")
}

// JSON bodies: refuse keys that could reach an object's prototype if a handler
// ever merged the body into another object (__proto__, constructor, prototype),
// and absurdly deep nesting. No legitimate request needs either.
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"])
const MAX_DEPTH = 8
export function jsonShapeGuard(req, res, next) {
  if (req.body === undefined || req.body === null || typeof req.body !== "object") return next()
  const stack = [[req.body, 1]]
  while (stack.length) {
    const [value, depth] = stack.pop()
    if (depth > MAX_DEPTH) return res.status(400).json({ error: "Malformed JSON body" })
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(key)) return res.status(400).json({ error: "Malformed JSON body" })
      const child = value[key]
      if (child !== null && typeof child === "object") stack.push([child, depth + 1])
    }
  }
  next()
}
