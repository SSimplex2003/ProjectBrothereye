// tests/auth.e2e.mjs - end-to-end security checks against a RUNNING backend:
// authentication, sessions, CSRF, roles, 2FA, rate limiting, camera ownership,
// the CSV-only upload, content-type enforcement and SQL-injection attempts.
//
// It creates accounts, so point it at a backend whose database has NO users yet
// and was migrated with scripts/*.sql (see docs/development/testing.md). Usage:
//   node tests/auth.e2e.mjs [baseUrl]        (default http://127.0.0.1:3001)
// Exits with code 1 if any check fails.

import { totpAt } from "../auth/crypto.js"

const BASE = process.argv[2] ?? "http://127.0.0.1:3001"
// Same-origin model: pages and API share the gateway's origin. Talking to the
// backend directly, that origin is the backend's own.
const ORIGIN = new URL(BASE).origin
const SID = (jar) => Object.keys(jar).find((k) => k.endsWith("be_sid"))
let pass = 0, fail = 0
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log("PASS", name) } else { fail++; console.log("FAIL", name, extra) }
}

class Client {
  jar = {}
  csrf = null
  async req(method, path, body, headers = {}, raw = false) {
    const h = { Origin: ORIGIN, ...headers }
    const cookie = Object.entries(this.jar).map(([k, v]) => `${k}=${v}`).join("; ")
    if (cookie) h.Cookie = cookie
    if (body !== undefined && !raw && !h["Content-Type"]) h["Content-Type"] = "application/json"
    if (this.csrf && !("X-CSRF-Token" in headers) && method !== "GET") h["X-CSRF-Token"] = this.csrf
    const payload = body === undefined ? undefined : raw ? body : JSON.stringify(body)
    const res = await fetch(BASE + path, { method, headers: h, body: payload })
    for (const sc of res.headers.getSetCookie()) {
      const [pair] = sc.split(";")
      const [k, v] = pair.split("=")
      if (/Expires=Thu, 01 Jan 1970/i.test(sc) || v === "") delete this.jar[k]
      else this.jar[k] = v
    }
    let data = null
    const text = await res.text()
    try { data = JSON.parse(text) } catch { data = text }
    return { status: res.status, data, headers: res.headers }
  }
  async preCsrf() {
    const r = await this.req("GET", "/api/auth/csrf")
    this.csrf = r.data.csrf_token
  }
  async login(email, password, totp_code) {
    await this.preCsrf()
    const r = await this.req("POST", "/api/auth/login", { email, password, ...(totp_code ? { totp_code } : {}) })
    if (r.status === 200) this.csrf = r.data.csrf_token
    return r
  }
}

const PW = "correct horse battery"
let _adminId = null
const adminId0 = () => _adminId
const admin = new Client()

let r = await admin.req("GET", "/api/health")
check("health is public", r.status === 200)
check("security headers", r.headers.get("x-content-type-options") === "nosniff" && r.headers.get("x-frame-options") === "DENY" && !!r.headers.get("x-request-id") && !r.headers.get("x-powered-by"))
check("api no-store", r.headers.get("cache-control") === "no-store")

r = await admin.req("GET", "/api/cameras")
check("cameras require auth", r.status === 401)

r = await admin.req("GET", "/api/auth/config")
check("config says first user", r.status === 200 && r.data.first_user === true && r.data.registration_open === true)

r = await admin.req("POST", "/api/auth/register", { email: "admin@example.com", password: PW })
check("register without CSRF rejected", r.status === 403)

await admin.preCsrf()
r = await admin.req("POST", "/api/auth/register", { email: "Admin@Example.com ", password: PW })
check("first user registers as admin", r.status === 201 && r.data.role === "admin" && r.data.email === "admin@example.com", JSON.stringify(r.data))

r = await admin.req("POST", "/api/auth/register", { email: "admin@example.com", password: PW })
check("duplicate email 409", r.status === 409)

r = await admin.req("POST", "/api/auth/register", { email: "short@example.com", password: "short" })
check("short password 422", r.status === 422 && Array.isArray(r.data.errors))

r = await admin.req("POST", "/api/auth/register", { email: "x@example.com", password: PW, role: "admin" })
check("extra field (role) rejected", r.status === 422)

r = await admin.req("POST", "/api/auth/register", { email: "viewer@example.com", password: PW })
check("second user is viewer", r.status === 201 && r.data.role === "viewer")
const needsApproval = r.data.pending_approval === true
if (needsApproval) {
  r = await new Client().login("viewer@example.com", PW)
  check("unapproved account cannot sign in", r.status === 401)
}

r = await admin.login("admin@example.com", "wrong password!!")
check("wrong password 401 generic", r.status === 401 && r.data.error === "Invalid email, password or authentication code")
r = await admin.login("nobody@example.com", "wrong password!!")
check("unknown email same message", r.status === 401 && r.data.error === "Invalid email, password or authentication code")

admin.jar[process.env.COOKIE_SECURE === "false" ? "be_sid" : "__Host-be_sid"] = "attacker-chosen-session-id-value-0000000000"
r = await admin.login("admin@example.com", PW)
check("admin login 200", r.status === 200 && r.data.user.role === "admin")
check("session fixation: new id issued", admin.jar[SID(admin.jar)] && admin.jar[SID(admin.jar)] !== "attacker-chosen-session-id-value-0000000000")
const raw = await fetch(BASE + "/api/auth/csrf") // fresh to read flags
const sc = raw.headers.getSetCookie()[0] ?? ""
check("csrf cookie flags", /HttpOnly/i.test(sc) && /SameSite=Strict/i.test(sc) && /Path=\//.test(sc) && !/Max-Age|Expires/i.test(sc), sc)
if (process.env.COOKIE_SECURE !== "false") check("cookies are Secure + __Host- by default", /^__Host-be_csrf=/.test(sc) && /;\s*Secure/i.test(sc), sc)

if (needsApproval) {
  const list = await admin.req("GET", "/api/users")
  const pending = list.data.find((u) => u.email === "viewer@example.com")
  r = await admin.req("PATCH", `/api/users/${pending.id}`, { is_active: true })
  check("admin approves the new account", r.status === 200 && r.data.is_active === true)
}

r = await admin.req("GET", "/api/auth/me")
check("me returns user + csrf", r.status === 200 && r.data.user.email === "admin@example.com" && r.data.csrf_token === admin.csrf)

r = await admin.req("GET", "/api/cameras")
check("cameras with session 200", r.status === 200)

r = await admin.req("POST", "/api/cameras", { name: "camX", stream_url: "rtsp://1.2.3.4/x", mode: "mjpeg" }, { "X-CSRF-Token": "nope" })
check("write without valid CSRF 403", r.status === 403 && r.data.error === "Invalid CSRF token")

r = await admin.req("POST", "/api/cameras", { name: "camX", stream_url: "rtsp://1.2.3.4/x", mode: "mjpeg" }, { Origin: "https://evil.example" })
check("cross-origin write blocked", r.status === 403 && r.data.error === "Cross-site request blocked")

r = await admin.req("POST", "/api/cameras", { name: "camX", stream_url: "rtsp://1.2.3.4/x", mode: "mjpeg" }, { "Sec-Fetch-Site": "cross-site" })
check("sec-fetch-site cross-site blocked", r.status === 403)
r = await admin.req("POST", "/api/cameras", { name: "camX", stream_url: "rtsp://1.2.3.4/x", mode: "mjpeg" }, { "Sec-Fetch-Site": "same-site" })
check("sec-fetch-site same-site (other port/subdomain) blocked", r.status === 403)

r = await admin.req("POST", "/api/cameras", { name: "camX", stream_url: "rtsp://1.2.3.4/x", mode: "mjpeg" })
check("admin write with CSRF 2xx", r.status === 201 || r.status === 200, `${r.status} ${JSON.stringify(r.data)}`)

r = await admin.req("GET", "/api/stream/rtsp?url=" + encodeURIComponent("file:///etc/passwd"))
check("old raw-URL rtsp proxy is gone (no SSRF)", r.status === 404)

// No CORS at all: same-origin only, so no origin (not even a lookalike) is granted access.
for (const o of ["https://evil.example", "http://localhost:3000", ORIGIN]) {
  const pre = await fetch(BASE + "/api/cameras", { method: "OPTIONS", headers: { Origin: o, "Access-Control-Request-Method": "POST" } })
  check(`CORS: no ACAO for ${o}`, !pre.headers.get("access-control-allow-origin"))
}

// Content types: JSON only (CSV only on the import endpoint)
const camBody = JSON.stringify({ name: "camZ", stream_url: "rtsp://1.2.3.4/z" })
r = await admin.req("POST", "/api/cameras", "<camera><name>camZ</name></camera>", { "Content-Type": "application/xml" }, true)
check("XML body refused 415", r.status === 415)
r = await admin.req("POST", "/api/cameras", "name=camZ&stream_url=x", { "Content-Type": "application/x-www-form-urlencoded" }, true)
check("form body refused 415", r.status === 415)
r = await admin.req("POST", "/api/cameras", "--b\r\nContent-Disposition: form-data; name=\"f\"; filename=\"shell.php\"\r\n\r\n<?php ?>\r\n--b--", { "Content-Type": "multipart/form-data; boundary=b" }, true)
check("multipart (file upload) refused 415", r.status === 415)
r = await admin.req("POST", "/api/cameras", camBody, { "Content-Type": "text/plain" }, true)
check("text/plain refused 415", r.status === 415)

// SQL injection attempts: parameterised queries treat them as plain data
r = await new Client().login("' OR '1'='1' --", "' OR '1'='1' --")
check("SQLi in login refused", r.status === 422 || r.status === 401)
r = await new Client().login("admin@example.com' --", "x' OR 1=1 --xxxxxxxx")
check("SQLi comment trick refused", r.status === 401 || r.status === 422)
r = await admin.req("POST", "/api/cameras", { name: "x'; DROP TABLE users; --", stream_url: "rtsp://1.2.3.4/x" })
check("SQLi camera name refused by validation", r.status === 400)
r = await admin.req("GET", "/api/cameras/1%20OR%201=1")
check("SQLi in id gives no data", r.status !== 200)
r = await admin.req("GET", "/api/planning?date=" + encodeURIComponent("2026-01-01' OR '1'='1"))
check("SQLi in query string gives no data", r.status === 400 || (r.status === 200 && Array.isArray(r.data) && r.data.length === 0), String(r.status))

// Viewer
const viewer = new Client()
r = await viewer.login("viewer@example.com", PW)
check("viewer login", r.status === 200 && r.data.user.role === "viewer")
r = await viewer.req("GET", "/api/cameras")
check("viewer can read", r.status === 200)
r = await viewer.req("POST", "/api/cameras", { name: "camY", stream_url: "rtsp://1.2.3.4/y", mode: "mjpeg" })
check("viewer cannot write", r.status === 403 && /role/.test(r.data.error))
r = await viewer.req("GET", "/api/users")
check("viewer cannot list users", r.status === 403)
r = await viewer.req("POST", "/api/planning/import-csv?dry_run=1", "Date,Station\r\n2026-12-01,L1\r\n", { "Content-Type": "text/csv", "X-File-Name": "p.csv" }, true)
check("viewer cannot upload CSV", r.status === 403)

// Admin user management
r = await admin.req("GET", "/api/users")
check("admin lists users", r.status === 200 && r.data.length === 2 && !("password_hash" in r.data[0]))
const viewerId = r.data.find((u) => u.email === "viewer@example.com").id
const adminId = r.data.find((u) => u.email === "admin@example.com").id
_adminId = adminId
r = await admin.req("PATCH", `/api/users/${adminId}`, { role: "viewer" })
check("admin cannot demote self", r.status === 400)
r = await admin.req("PATCH", `/api/users/${viewerId}`, { role: "operator" })
check("admin promotes viewer to operator", r.status === 200 && r.data.role === "operator")
r = await viewer.req("GET", "/api/auth/me")
check("role change ends target sessions", r.status === 401)
r = await viewer.login("viewer@example.com", PW)
r = await viewer.req("POST", "/api/cameras", { name: "camY", stream_url: "rtsp://1.2.3.4/y", mode: "mjpeg" })
check("operator can write", r.status === 201 || r.status === 200)

// Camera ownership: the operator never sees or touches the admin's camX
r = await admin.req("GET", "/api/cameras")
const camX = r.data.find((c) => c.name === "camX")
check("admin sees own camera only", r.status === 200 && camX && !r.data.some((c) => c.name === "camY"))
r = await viewer.req("GET", "/api/cameras")
check("operator list excludes admin's camera", r.status === 200 && !r.data.some((c) => c.name === "camX") && r.data.some((c) => c.name === "camY"))
r = await viewer.req("GET", `/api/cameras/${camX.id}`)
check("operator GET admin camera 404", r.status === 404)
r = await viewer.req("PUT", `/api/cameras/${camX.id}`, { stream_url: "rtsp://6.6.6.6/hijack" })
check("operator PUT admin camera 404", r.status === 404)
r = await viewer.req("DELETE", `/api/cameras/${camX.id}`)
check("operator DELETE admin camera 404", r.status === 404)
for (const p of ["/api/stream/cameras/camX", "/api/stream/video/camX", "/api/stream/snapshot/camX", "/api/stream/rtsp/camX", "/api/stream/events/camX"]) {
  r = await viewer.req("GET", p)
  check(`operator ${p} 404`, r.status === 404, String(r.status))
}
r = await viewer.req("GET", "/api/stream/cameras")
check("operator stream list excludes admin camera", r.status === 200 && !r.data.cameras.some((c) => c.id === "camX") && r.data.cameras.some((c) => c.id === "camY"))
r = await viewer.req("POST", "/api/stations", { name: "St-1", station_type: "Assembly", camera_id: camX.id })
check("operator cannot attach admin camera to a station", r.status === 400)
r = await viewer.req("POST", "/api/stations", { name: "St-1", station_type: "Assembly", camera_stream_url: "/api/stream/video/camX" })
check("operator cannot point a station at admin stream", r.status === 400)
r = await viewer.req("POST", "/api/stations", { name: "St-1", station_type: "Assembly", camera_stream_url: "http://127.0.0.1:5000/stream/camX" })
check("station stream must be a relay path", r.status === 400)
r = await admin.req("POST", "/api/stations", { name: "St-A", station_type: "Assembly", camera_id: camX.id, camera_stream_url: "/api/stream/video/camX" })
check("admin attaches own camera to station", r.status === 201, JSON.stringify(r.data))
r = await viewer.req("GET", "/api/stations")
const stA = r.data.find((s) => s.name === "St-A")
check("station camera hidden from non-owner", stA && stA.camera_id === null && stA.camera_name === null && stA.camera_stream_url === null && stA.camera_stream_url_default === null, JSON.stringify(stA))
r = await admin.req("GET", "/api/stations")
const stA2 = r.data.find((s) => s.name === "St-A")
check("station camera shown to owner", stA2 && stA2.camera_name === "camX" && stA2.camera_stream_url_default === "/api/stream/video/camX")

// Dashboard widgets are per user; user_id from the client is ignored
r = await admin.req("POST", "/api/dashboard/widgets", { user_id: "999", widget_type: "stats" })
check("widget created for caller", r.status === 201 && r.data.user_id === String(adminId0()))
r = await viewer.req("GET", "/api/dashboard/widgets?user_id=" + encodeURIComponent(String(adminId0())))
check("cannot read another user's widgets", r.status === 200 && r.data.length === 0)

// CSV import: the only upload
const csv = (text, name = "plan.csv", type = "text/csv") => ({ "Content-Type": type, "X-File-Name": encodeURIComponent(name), __body: text })
async function upload(client, f, dry = true) {
  const { __body, ...h } = f
  return client.req("POST", `/api/planning/import-csv${dry ? "?dry_run=1" : ""}`, __body, h, true)
}
const GOOD = "Date,Operator Name,Station,Shift Number\r\n2026-12-01,Ana Pop,Line 1,1\r\n2026-12-01,\"Ion, Jr\",Line 2,2\r\n"
r = await upload(viewer, csv(GOOD))
check("CSV dry run parses (RFC 4180 quotes)", r.status === 200 && r.data.rows.length === 2 && r.data.rows[1].operator_name === "Ion, Jr", JSON.stringify(r.data))
r = await upload(viewer, csv(GOOD, "plan.csv", "application/vnd.ms-excel"))
check("CSV with non-text/csv type refused 415", r.status === 415)
r = await upload(viewer, csv(GOOD, "plan.csv", "application/xml"))
check("XML content type refused 415", r.status === 415)
for (const name of ["shell.php", "plan.php.csv", "plan.csv.php", "../plan.csv", "plan.xml", "plan.CSV.exe", ".csv"]) {
  r = await upload(viewer, csv(GOOD, name))
  check(`file name ${name} refused`, r.status === 415 || r.status === 400, String(r.status))
}
const BAD_CONTENT = {
  php: "<?php system($_GET['c']); ?>\r\nDate,Station\r\n2026-12-01,L1\r\n",
  "php short tag": "Date,Station\r\n2026-12-01,<?= `id` ?>\r\n",
  xml: '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><x>&e;</x>',
  html: "<html><script>alert(1)</script></html>",
  script: "Date,Station\r\n2026-12-01,<script>alert(1)</script>\r\n",
  shebang: "#!/bin/sh\nrm -rf /\n",
  exe: "MZ\x90\x00\x03",
  zip: "PK\x03\x04 fake xlsx",
  json: '[{"date":"2026-12-01"}]',
  binary: "Date,Station\r\n2026-12-01,L1\x00\x01\r\n",
}
for (const [what, body] of Object.entries(BAD_CONTENT)) {
  r = await upload(viewer, csv(body))
  check(`CSV sniffing refuses ${what}`, r.status === 415, `${r.status} ${JSON.stringify(r.data)}`)
}
r = await upload(viewer, csv('Date,Station\r\n2026-12-01,=cmd|\' /C calc\'!A0\r\n2026-12-01,"@SUM(A1)"\r\n2026-12-02,L1\r\n'))
check("formula cells (= @) skipped, others kept", r.status === 200 && r.data.rows.length === 1 && /formula/.test(r.data.errors[0]), JSON.stringify(r.data))
r = await upload(viewer, csv('Date,Station\r\n2026-12-01,L"1\r\n'))
check("malformed CSV (stray quote) refused", r.status === 400)
r = await upload(viewer, csv("Date,Station\r\n2026-13-45,L1\r\n"))
check("invalid dates rejected", r.status === 400)
r = await upload(viewer, csv("Foo,Bar\r\n1,2\r\n"))
check("wrong header rejected", r.status === 400 && /Missing column/.test(r.data.error))
r = await upload(viewer, csv("Date,Station\r\n" + "2026-12-01,L1\r\n".repeat(80000)))
check("over 1 MB refused 413", r.status === 413, String(r.status))
r = await upload(viewer, csv(GOOD), false)
check("CSV import writes rows", r.status === 200 && r.data.imported === 2, JSON.stringify(r.data))
r = await viewer.req("POST", "/api/planning/bulk-import", { entries: [{ date: "2026-12-01", station_name: "L1" }] })
check("old JSON bulk-import endpoint gone", r.status === 404)
r = await viewer.req("POST", "/api/planning/import-csv?dry_run=1", "Date,Station\r\n2026-12-01,L1\r\n", { "Content-Type": "text/csv", "X-File-Name": "p.csv" }, true)
check("operator may upload CSV", r.status === 200)
r = await admin.req("PATCH", `/api/users/${viewerId}`, { is_active: false })
r = await viewer.login("viewer@example.com", PW)
check("deactivated user cannot log in", r.status === 401)
await admin.req("PATCH", `/api/users/${viewerId}`, { is_active: true })

// MFA
r = await admin.req("POST", "/api/auth/mfa/setup")
check("mfa setup returns secret", r.status === 200 && /^[A-Z2-7]{32}$/.test(r.data.secret) && r.data.otpauth_uri.startsWith("otpauth://totp/"))
const secret = r.data.secret
r = await admin.req("POST", "/api/auth/mfa/enable", { code: "000000" })
check("mfa enable wrong code 400", r.status === 400)
const step = Math.floor(Date.now() / 30000)
r = await admin.req("POST", "/api/auth/mfa/enable", { code: totpAt(secret, step) })
check("mfa enable ok", r.status === 204)
const m2 = new Client()
r = await m2.login("admin@example.com", PW)
check("login without code fails when mfa on", r.status === 401)
r = await m2.login("admin@example.com", PW, totpAt(secret, step))
check("replayed code rejected", r.status === 401)
r = await m2.login("admin@example.com", PW, totpAt(secret, step + 1))
check("next-step code accepted", r.status === 200 && r.data.user.mfa_enabled === true)

// Password change ends other sessions
r = await m2.req("POST", "/api/auth/password", { current_password: "wrong-wrong-wrong", new_password: "another long passphrase" })
check("password change wrong current 400", r.status === 400)
r = await m2.req("POST", "/api/auth/password", { current_password: PW, new_password: "another long passphrase" })
check("password change ok", r.status === 204)
r = await admin.req("GET", "/api/auth/me")
check("other sessions ended after password change", r.status === 401)
r = await m2.req("GET", "/api/auth/me")
check("current session kept after password change", r.status === 200)

// Logout
r = await m2.req("POST", "/api/auth/logout")
check("logout 204", r.status === 204)
r = await m2.req("GET", "/api/auth/me")
check("after logout 401", r.status === 401)

// Rate limit: 5 failures per email per 15 min
const rl = new Client()
let last
for (let i = 0; i < 6; i++) last = await rl.login("viewer@example.com", "bad password " + i)
check("6th failed login per email 429", last.status === 429 && Number(last.headers.get("retry-after")) > 0, String(last.status))
last = await rl.login("viewer@example.com", PW)
check("correct password still blocked while limited", last.status === 429)

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
