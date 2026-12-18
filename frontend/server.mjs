// server.mjs - BrotherEye's only network-facing process: an HTTPS gateway.
//
//   browser ──TLS──> gateway (GATEWAY_HOST:GATEWAY_PORT, default 127.0.0.1:8443)
//                      ├─ /api/*  -> Express API   http://127.0.0.1:3001 (loopback only)
//                      │              └─ camera video -> AI server http://127.0.0.1:5000 (+ token)
//                      └─ pages   -> Next.js, in this process
//
// Postgres, the API and the AI server all bind to 127.0.0.1, so from the network
// there is exactly one open port, it speaks TLS only, and every page and API call
// behind it needs a session. By default the gateway itself also listens on
// loopback only; set GATEWAY_HOST (e.g. 0.0.0.0 or a LAN address) to serve other
// machines - see docs/deployment/production.md.

import { X509Certificate } from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import https from "node:https"
import path from "node:path"
import { fileURLToPath } from "node:url"
import next from "next"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const dev = process.env.NODE_ENV !== "production"
const HOST = process.env.GATEWAY_HOST || "127.0.0.1"
const PORT = Number(process.env.GATEWAY_PORT || 8443)
const BACKEND = new URL(process.env.BACKEND_URL || "http://127.0.0.1:3001")
const CERT_DIR = path.resolve(__dirname, "..", "certs")
const TLS_KEY = process.env.TLS_KEY || path.join(CERT_DIR, "server.key")
const TLS_CERT = process.env.TLS_CERT || path.join(CERT_DIR, "server.crt")
const HSTS = process.env.ENABLE_HSTS === "true" || !dev

for (const f of [TLS_KEY, TLS_CERT]) {
  if (!fs.existsSync(f)) {
    console.error(`[gateway] Missing ${f}. Run ops\\new-certs.ps1 first (or set TLS_KEY / TLS_CERT).`)
    process.exit(1)
  }
}

// Paths nobody gets, signed in or not: dotfiles (.env, .git ...), source maps,
// server-side script / config / backup extensions. Answered with a bare 404.
const FORBIDDEN =
  /(^|\/)\.(?!well-known\/)|\.(map|php\d?|phtml|phar|inc|asp|aspx|ashx|jsp|jspx|cgi|pl|py|rb|sh|bash|bat|cmd|ps1|exe|dll|env|ini|conf|config|sql|sqlite|db|bak|old|orig|swp|log|ya?ml|toml|lock|key|pem|crt|pfx)$/i

const SOURCE_LIKE = /\.(m?js|cjs|jsx|ts|tsx|json|map|md|txt|csv|xml)$/i

const securityHeaders = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  ...(HSTS ? { "Strict-Transport-Security": "max-age=31536000; includeSubDomains" } : {}),
}

function notFound(res) {
  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...securityHeaders })
  res.end("Not found")
}

/** Relays /api/* to the loopback API. Forwarding headers are set here, never taken from the client. */
function proxyApi(req, res) {
  const headers = { ...req.headers }
  for (const h of Object.keys(headers)) {
    if (h.startsWith("x-forwarded-") || h === "forwarded" || h === "x-real-ip") delete headers[h]
  }
  headers["x-forwarded-for"] = req.socket.remoteAddress || ""
  headers["x-forwarded-host"] = req.headers.host || `${HOST}:${PORT}`
  headers["x-forwarded-proto"] = "https"
  headers.host = BACKEND.host

  const upstream = http.request(
    { hostname: BACKEND.hostname, port: BACKEND.port, method: req.method, path: req.url, headers },
    (up) => {
      // The API sets its own security headers; only add what is missing.
      const out = { ...up.headers }
      for (const [k, v] of Object.entries(securityHeaders)) {
        if (out[k.toLowerCase()] === undefined) out[k.toLowerCase()] = v
      }
      delete out["x-powered-by"]
      res.writeHead(up.statusCode || 502, out)
      // If the API cuts a response short (for example a video stream it closes
      // when a viewer loses camera access), cut the browser's response too:
      // pipe() alone would leave that connection open with nothing behind it.
      up.on("error", () => res.destroy())
      up.on("close", () => {
        if (!up.complete) res.destroy()
      })
      up.pipe(res)
    },
  )
  upstream.on("error", () => {
    if (!res.headersSent) {
      res.writeHead(502, { "Content-Type": "application/json", "Cache-Control": "no-store", ...securityHeaders })
      res.end(JSON.stringify({ error: "API unavailable" }))
    } else res.destroy()
  })
  res.on("close", () => upstream.destroy())
  req.pipe(upstream)
}

const tls = {
  key: fs.readFileSync(TLS_KEY),
  cert: fs.readFileSync(TLS_CERT),
  minVersion: "TLSv1.3", // browsers only: no reason to accept anything older
}

// Host names this gateway answers to: exactly the names in its certificate
// (localhost, this computer, 127.0.0.1, ::1, and any -Names given to
// new-certs.ps1), plus GATEWAY_HOSTS. Anything else - a DNS-rebinding domain, a
// forged Host header - gets 421 before a page or the API sees it, so the Host
// value forwarded to the API (and used for its same-origin check) is always ours.
const ALLOWED_HOSTS = new Set(
  [
    ...new X509Certificate(tls.cert).subjectAltName
      .split(/,\s*/)
      .map((n) => n.replace(/^(DNS|IP Address):/, "")),
    ...(process.env.GATEWAY_HOSTS || "").split(","),
  ]
    .map((n) => normaliseHost(n.trim()))
    .filter(Boolean),
)

function normaliseHost(host) {
  let h = String(host || "").toLowerCase()
  if (h.startsWith("[")) h = h.slice(1, h.indexOf("]")) // [::1]:8443 -> ::1
  else if (h.split(":").length === 2) h = h.split(":")[0] // name:8443 -> name
  if (h === "0:0:0:0:0:0:0:1") h = "::1"
  return h
}

const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"])

let handle
const server = https.createServer(tls, (req, res) => {
  if (!ALLOWED_METHODS.has(req.method)) {
    res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...securityHeaders })
    return res.end("Method not allowed")
  }
  if (!ALLOWED_HOSTS.has(normaliseHost(req.headers.host))) {
    res.writeHead(421, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...securityHeaders })
    return res.end("Misdirected request")
  }
  let pathname
  try {
    pathname = decodeURIComponent(new URL(req.url || "/", "https://gateway").pathname)
  } catch {
    return notFound(res)
  }
  if (FORBIDDEN.test(pathname)) return notFound(res)
  // Source-like files only ever exist as Next's own build chunks.
  if (SOURCE_LIKE.test(pathname) && !pathname.startsWith("/_next/")) return notFound(res)
  if (pathname === "/api" || pathname.startsWith("/api/")) return proxyApi(req, res)
  for (const [k, v] of Object.entries(securityHeaders)) res.setHeader(k, v)
  handle(req, res)
})
server.headersTimeout = 20_000
server.requestTimeout = 60_000 // time to receive a request; video responses can run longer
server.keepAliveTimeout = 5_000

const app = next({ dev, dir: __dirname, hostname: HOST, port: PORT, httpServer: server })
handle = app.getRequestHandler()

await app.prepare()
server.listen(PORT, HOST, () => {
  const shown = HOST === "0.0.0.0" ? "all interfaces" : HOST
  console.log(`[gateway] BrotherEye on https://${HOST === "0.0.0.0" ? "localhost" : HOST}:${PORT} (${dev ? "development" : "production"}, listening on ${shown})`)
})
