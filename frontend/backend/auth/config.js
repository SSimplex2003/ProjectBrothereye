// auth/config.js - every security setting in one place, read from the environment.
// Each value has a working default for local development; production needs
// AUTH_SECRET and COOKIE_SECURE=true (see docs/security/configuration.md).

const env = process.env

function int(name, fallback) {
  const v = Number.parseInt(env[name] ?? "", 10)
  return Number.isFinite(v) && v > 0 ? v : fallback
}

function bool(name, fallback) {
  const v = env[name]
  if (v === undefined || v === "") return fallback
  return ["1", "true", "yes", "on"].includes(v.toLowerCase())
}

const isProduction = env.NODE_ENV === "production"

const DEV_AUTH_SECRET = "brothereye-dev-only-secret-do-not-use-in-production"

let authSecret = env.AUTH_SECRET || ""
if (!authSecret) {
  if (isProduction) {
    throw new Error("[Auth] AUTH_SECRET must be set (32+ random characters) when NODE_ENV=production")
  }
  console.warn("[Auth] AUTH_SECRET is not set - using the built-in development secret. Do not run like this in production.")
  authSecret = DEV_AUTH_SECRET
} else if (authSecret.length < 32) {
  throw new Error("[Auth] AUTH_SECRET must be at least 32 characters long")
}

// Browsers only ever reach the backend through the HTTPS gateway
// (frontend/server.mjs), so cookies are Secure by default. COOKIE_SECURE=false
// exists only for running the test suite against a bare backend over HTTP.
const cookieSecure = bool("COOKIE_SECURE", true)

// The backend listens on 127.0.0.1 and its only client is the gateway on the
// same machine, which overwrites X-Forwarded-For/-Host/-Proto with the real
// values. So forwarding headers are trusted from loopback, and from nowhere else.
function trustProxy() {
  const v = env.TRUST_PROXY
  if (v === undefined || v === "") return "loopback"
  if (v === "false" || v === "0") return false
  if (/^\d+$/.test(v)) return Number(v)
  return v
}

export const authConfig = {
  isProduction,
  authSecret,

  // Sessions: sliding idle timeout plus an absolute cap (server-enforced).
  sessionIdleSeconds: int("SESSION_IDLE_SECONDS", 15 * 60),
  sessionAbsoluteSeconds: int("SESSION_ABSOLUTE_SECONDS", 12 * 60 * 60),

  // Cookies: the __Host- prefix requires Secure, so it is only used over HTTPS.
  cookieSecure,
  sessionCookieName: cookieSecure ? "__Host-be_sid" : "be_sid",
  csrfCookieName: cookieSecure ? "__Host-be_csrf" : "be_csrf",

  // Registration creates a new, empty organization whose registrant is its only
  // administrator. ALLOW_REGISTRATION=false closes sign-up for new organizations
  // (existing organizations can still invite viewers).
  allowRegistration: bool("ALLOW_REGISTRATION", true),

  // Viewer invitations: single-use links sent by email, valid for this long.
  inviteTtlHours: int("INVITE_TTL_HOURS", 72),
  // Base URL used in invitation links (e.g. https://brothereye.example.com).
  // Unset: the origin the administrator used, as reported by the gateway.
  // Invitation links carry a secret, so they are only ever https://.
  appUrl: (() => {
    const u = (env.APP_URL || "").replace(/\/+$/, "")
    if (u && !/^https:\/\/[^/\s]+$/i.test(u)) throw new Error("[Auth] APP_URL must be https://<host[:port]> with no path")
    return u
  })(),
  // Outgoing mail for invitations. Without SMTP_HOST, nothing is sent and the
  // administrator is shown the link to pass on themselves.
  smtp: {
    host: env.SMTP_HOST || "",
    port: int("SMTP_PORT", 587),
    secure: bool("SMTP_SECURE", false), // true = implicit TLS (465); false = STARTTLS required
    user: env.SMTP_USER || "",
    password: env.SMTP_PASSWORD || "",
    from: env.SMTP_FROM || "",
    // TLS 1.3 by default; SMTP_TLS_MIN_VERSION=TLSv1.2 only for a server that cannot do 1.3.
    tlsMinVersion: env.SMTP_TLS_MIN_VERSION === "TLSv1.2" ? "TLSv1.2" : "TLSv1.3",
  },

  // Password policy (length-based, NIST SP 800-63B style - no composition rules).
  passwordMinLength: 12,
  passwordMaxLength: 128,

  // Rate limits (sliding window, per process).
  limits: {
    loginPerIp: { max: int("RATE_LOGIN_IP_MAX", 20), windowSeconds: 15 * 60 },
    loginPerEmail: { max: int("RATE_LOGIN_EMAIL_MAX", 5), windowSeconds: 15 * 60 },
    registerPerIp: { max: int("RATE_REGISTER_IP_MAX", 10), windowSeconds: 60 * 60 },
    sensitivePerUser: { max: 5, windowSeconds: 15 * 60 },
    invitesPerUser: { max: int("RATE_INVITES_MAX", 20), windowSeconds: 60 * 60 },
    inviteTokenPerIp: { max: int("RATE_INVITE_TOKEN_IP_MAX", 20), windowSeconds: 15 * 60 },
    apiPerIp: { max: int("RATE_API_PER_MIN", 1000), windowSeconds: 60 },
  },

  trustProxy: trustProxy(),
  // Extra allowed browser origins besides the gateway's own (comma-separated).
  publicOrigins: (env.PUBLIC_ORIGINS || "").split(",").map((o) => o.trim()).filter(Boolean),
  enableHsts: bool("ENABLE_HSTS", false),
}
