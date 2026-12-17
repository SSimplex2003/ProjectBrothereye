// auth/cookies.js - cookie parsing and the two strictly-necessary cookies.
// Both are HttpOnly (no JavaScript access), SameSite=Strict, Path=/, Secure over
// HTTPS (then named with the __Host- prefix), and have no Max-Age: they are
// browser-session cookies. The real expiry is enforced on the server.

import { authConfig } from "./config.js"

export function parseCookies(header) {
  const out = {}
  if (!header) return out
  for (const part of header.split(";")) {
    const eq = part.indexOf("=")
    if (eq === -1) continue
    const name = part.slice(0, eq).trim()
    if (!name || name in out) continue
    let value = part.slice(eq + 1).trim()
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1)
    try {
      out[name] = decodeURIComponent(value)
    } catch {
      out[name] = value
    }
  }
  return out
}

function cookieOptions() {
  return { httpOnly: true, secure: authConfig.cookieSecure, sameSite: "strict", path: "/" }
}

export function setSessionCookie(res, id) {
  res.cookie(authConfig.sessionCookieName, id, cookieOptions())
}

export function clearSessionCookie(res) {
  res.clearCookie(authConfig.sessionCookieName, cookieOptions())
}

export function setCsrfCookie(res, token) {
  res.cookie(authConfig.csrfCookieName, token, cookieOptions())
}

export function readSessionId(req) {
  return req.cookies?.[authConfig.sessionCookieName] ?? null
}

export function readCsrfCookie(req) {
  return req.cookies?.[authConfig.csrfCookieName] ?? null
}
