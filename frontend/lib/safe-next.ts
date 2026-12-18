// lib/safe-next.ts - where to go after signing in.
//
// The `next` query parameter comes from the URL, so an attacker can craft a
// sign-in link with any value. Only a path on this same site is accepted;
// everything else (other hosts, protocol-relative //host, backslash tricks,
// javascript:/data: URLs, encoded or control characters that browsers strip
// such as tab and newline) falls back to the dashboard. Kept free of imports
// so tests can load it directly with Node.

const FALLBACK = "/dashboard"
const ORIGIN = "https://brothereye.invalid"

export function safeNext(value: string | null | undefined): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) return FALLBACK
  // Browsers drop tab/CR/LF inside URLs ("/\t/evil" becomes "//evil") and treat
  // "\" like "/": refuse any control character or backslash outright.
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return FALLBACK
  if (!value.startsWith("/") || value.startsWith("//")) return FALLBACK
  let url: URL
  try {
    url = new URL(value, ORIGIN)
  } catch {
    return FALLBACK
  }
  if (url.origin !== ORIGIN) return FALLBACK
  const path = url.pathname + url.search + url.hash
  if (path.startsWith("//") || url.pathname === "/" || url.pathname.startsWith("/login")) return FALLBACK
  return path
}
