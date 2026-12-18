// proxy.ts - Next.js 16 request proxy (formerly "middleware"). Runs for every page.
//
// 1. Content-Security-Policy with a fresh nonce per response. Next.js reads the
//    nonce from the request's CSP header and puts it on every script it emits,
//    so only those scripts run: an injected <script>, inline event handler or
//    javascript: URL has no nonce and is blocked by the browser. ('strict-dynamic'
//    lets the nonce'd bootstrap load the app's own chunks.)
// 2. Sign-in gate: visitors without a session cookie go to /login (except the
//    public pages: landing, sign-in, invitation acceptance, cookie policy). This is a
//    convenience gate only: the cookie's *validity* is checked by the Express API
//    on every data request (and by AuthProvider on page load), so a forged cookie
//    gets an empty shell that immediately redirects to /login.

import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"

const SESSION_COOKIES = ["__Host-be_sid", "be_sid"]
const PUBLIC_PAGES = ["/login", "/invite", "/cookies"]
const isDev = process.env.NODE_ENV !== "production"

function contentSecurityPolicy(nonce: string) {
  return [
    "default-src 'self'",
    // Dev mode only: React's fast refresh needs eval.
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ""}`,
    "script-src-attr 'none'",
    // Inline style *attributes* (React style props, Radix positioning) need
    // 'unsafe-inline'; styles cannot run code.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src 'self'${isDev ? " wss:" : ""}`,
    "media-src 'self'",
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "upgrade-insecure-requests",
  ].join("; ")
}

export function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl
  const isPublic = pathname === "/" || PUBLIC_PAGES.some((p) => pathname === p || pathname.startsWith(`${p}/`))
  const hasSession = SESSION_COOKIES.some((name) => request.cookies.has(name))

  if (!isPublic && !hasSession) {
    const url = request.nextUrl.clone()
    url.pathname = "/login"
    url.search = `?next=${encodeURIComponent(pathname + search)}`
    return NextResponse.redirect(url)
  }

  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  const nonce = btoa(String.fromCharCode(...bytes))
  const csp = contentSecurityPolicy(nonce)

  const requestHeaders = new Headers(request.headers)
  requestHeaders.set("x-nonce", nonce)
  requestHeaders.set("Content-Security-Policy", csp)
  const response = NextResponse.next({ request: { headers: requestHeaders } })
  response.headers.set("Content-Security-Policy", csp)
  return response
}

export const config = {
  // Everything except the API (the gateway sends /api/* to Express, which checks
  // the session itself), Next's build chunks and the app icon. Images and any
  // other file in public/ are behind sign-in too: nothing is shown to strangers
  // beyond the landing, sign-in and cookie pages.
  matcher: ["/((?!api/|_next/static|icon.svg).*)"],
}
