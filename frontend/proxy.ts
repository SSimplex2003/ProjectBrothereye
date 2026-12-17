// proxy.ts - Next.js 16 request proxy (formerly "middleware").
//
// Sends visitors without a session cookie to /login before any page renders.
// This is a convenience gate only: the cookie's *validity* is checked by the
// Express API on every data request (and by AuthProvider on page load), so a
// forged cookie gets an empty shell that immediately redirects to /login.

import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"

const SESSION_COOKIES = ["__Host-be_sid", "be_sid"]
const PUBLIC_PAGES = ["/login", "/cookies"]

export function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl
  const hasSession = SESSION_COOKIES.some((name) => request.cookies.has(name))

  if (pathname === "/" || PUBLIC_PAGES.some((p) => pathname === p || pathname.startsWith(`${p}/`))) {
    return NextResponse.next()
  }

  if (!hasSession) {
    const url = request.nextUrl.clone()
    url.pathname = "/login"
    url.search = `?next=${encodeURIComponent(pathname + search)}`
    return NextResponse.redirect(url)
  }

  return NextResponse.next()
}

export const config = {
  // Everything except the API (the gateway sends /api/* to Express, which checks
  // the session itself), Next's build chunks and the app icon. Images and any
  // other file in public/ are behind sign-in too: nothing is shown to strangers
  // beyond the landing, sign-in and cookie pages.
  matcher: ["/((?!api/|_next/static|icon.svg).*)"],
}
