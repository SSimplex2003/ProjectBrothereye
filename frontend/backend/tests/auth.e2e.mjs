// tests/auth.e2e.mjs - end-to-end security checks against a RUNNING backend:
// organizations, registration, invitations, sessions, CSRF, roles, isolation
// between organizations, 2FA, rate limiting, the CSV-only upload,
// content-type enforcement and SQL-injection attempts.
//
// It creates accounts, so point it at a backend whose database has none of the
// example.com accounts yet, migrated with scripts/*.sql, and freshly started
// (rate limits are in memory). See docs/development/testing.md. Usage:
//   node tests/auth.e2e.mjs [baseUrl]        (default http://127.0.0.1:3001)
// With DB_HOST/DB_PORT/DB_NAME (and DB_USER/DB_PASSWORD) set to the API's
// database it also runs the checks that need direct database access (expired
// invitations, the one-admin rule, rows written by the AI server).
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

let db = null
if (process.env.DB_NAME) {
  const { default: pg } = await import("pg")
  db = new pg.Pool({
    host: process.env.DB_HOST || "localhost",
    port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER || "postgres",
    password: process.env.DB_PASSWORD || "mysecretpassword",
    database: process.env.DB_NAME,
    max: 2,
  })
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
  async register(organization_name, email, password = PW) {
    await this.preCsrf()
    const r = await this.req("POST", "/api/auth/register", { organization_name, email, password })
    if (r.status === 201) this.csrf = r.data.csrf_token
    return r
  }
  async login(email, password, totp_code, account_type) {
    await this.preCsrf()
    const r = await this.req("POST", "/api/auth/login", { email, password, ...(totp_code ? { totp_code } : {}), ...(account_type ? { account_type } : {}) })
    if (r.status === 200) this.csrf = r.data.csrf_token
    return r
  }
  async invitePost(path, body) {
    await this.preCsrf()
    const r = await this.req("POST", `/api/auth/invite/${path}`, body)
    if (r.status === 201) this.csrf = r.data.csrf_token
    return r
  }
}

const PW = "correct horse battery"
const tokenOf = (url) => (String(url || "").match(/#token=([A-Za-z0-9_-]+)$/) || [])[1]

// ===========================================================================
// Public surface
// ===========================================================================
const adminA = new Client()
let r = await adminA.req("GET", "/api/health")
check("health is public", r.status === 200)
check("security headers", r.headers.get("x-content-type-options") === "nosniff" && r.headers.get("x-frame-options") === "DENY" && !!r.headers.get("x-request-id") && !r.headers.get("x-powered-by"))
check("api no-store", r.headers.get("cache-control") === "no-store")

r = await adminA.req("GET", "/api/cameras")
check("cameras require auth", r.status === 401)
r = await adminA.req("GET", "/api/organization")
check("organization requires auth", r.status === 401)

r = await adminA.req("GET", "/api/auth/config")
check("config: registration open, no first-user / approval flags", r.status === 200 && r.data.registration_open === true && !("first_user" in r.data) && !("approval_required" in r.data), JSON.stringify(r.data))

// ===========================================================================
// Registration creates an organization and its one administrator
// ===========================================================================
r = await adminA.req("POST", "/api/auth/register", { organization_name: "Org A", email: "admin@example.com", password: PW })
check("register without CSRF rejected", r.status === 403)

r = await adminA.register("Org A", "Admin@Example.com ")
check("register creates an organization with its admin, signed in", r.status === 201 && r.data.user.role === "admin" && r.data.user.email === "admin@example.com" && r.data.user.organization?.name === "Org A" && !!SID(adminA.jar), JSON.stringify(r.data))
const orgA = r.data.user?.organization?.id
r = await adminA.req("GET", "/api/auth/me")
check("registration session works", r.status === 200 && r.data.user.organization.id === orgA)

r = await new Client().register("Another", "admin@example.com")
check("duplicate email 409", r.status === 409)
r = await new Client().register("Short", "short@example.com", "short")
check("short password 422", r.status === 422 && Array.isArray(r.data.errors))
const extra = new Client()
await extra.preCsrf()
r = await extra.req("POST", "/api/auth/register", { organization_name: "X", email: "x@example.com", password: PW, role: "viewer" })
check("extra field (role) rejected", r.status === 422)
r = await extra.req("POST", "/api/auth/register", { email: "x@example.com", password: PW })
check("organization name required", r.status === 422)

const adminB = new Client()
r = await adminB.register("Org B", "adminb@example.com")
const orgB = r.data.user?.organization?.id
check("second registration is the admin of a second, separate organization", r.status === 201 && r.data.user.role === "admin" && orgB && orgB !== orgA)

// ===========================================================================
// Sign-in
// ===========================================================================
r = await adminA.login("admin@example.com", "wrong password!!")
check("wrong password 401 generic", r.status === 401 && r.data.error === "Invalid email, password or authentication code")
r = await adminA.login("nobody@example.com", "wrong password!!")
check("unknown email same message", r.status === 401 && r.data.error === "Invalid email, password or authentication code")
r = await new Client().login("admin@example.com", PW, undefined, "viewer")
check("admin through the viewer sign-in: same generic error", r.status === 401 && r.data.error === "Invalid email, password or authentication code")
r = await new Client().login("admin@example.com", PW, undefined, "operator")
check("unknown account type refused", r.status === 422)

adminA.jar[process.env.COOKIE_SECURE === "false" ? "be_sid" : "__Host-be_sid"] = "attacker-chosen-session-id-value-0000000000"
r = await adminA.login("admin@example.com", PW, undefined, "admin")
check("admin login 200 (admin sign-in)", r.status === 200 && r.data.user.role === "admin" && r.data.user.organization.name === "Org A")
check("session fixation: new id issued", adminA.jar[SID(adminA.jar)] && adminA.jar[SID(adminA.jar)] !== "attacker-chosen-session-id-value-0000000000")
const raw = await fetch(BASE + "/api/auth/csrf") // fresh to read flags
const sc = raw.headers.getSetCookie()[0] ?? ""
check("csrf cookie flags", /HttpOnly/i.test(sc) && /SameSite=Strict/i.test(sc) && /Path=\//.test(sc) && !/Max-Age|Expires/i.test(sc), sc)
if (process.env.COOKIE_SECURE !== "false") check("cookies are Secure + __Host- by default", /^__Host-be_csrf=/.test(sc) && /;\s*Secure/i.test(sc), sc)

r = await adminA.req("GET", "/api/auth/me")
check("me returns user + organization + csrf", r.status === 200 && r.data.user.email === "admin@example.com" && r.data.user.organization.id === orgA && r.data.csrf_token === adminA.csrf)

// ===========================================================================
// CSRF, CORS, content types, SQL injection
// ===========================================================================
r = await adminA.req("GET", "/api/cameras")
check("cameras with session 200", r.status === 200)

r = await adminA.req("POST", "/api/cameras", { name: "camX", stream_url: "rtsp://1.2.3.4/x", mode: "mjpeg" }, { "X-CSRF-Token": "nope" })
check("write without valid CSRF 403", r.status === 403 && r.data.error === "Invalid CSRF token")
r = await adminA.req("POST", "/api/cameras", { name: "camX", stream_url: "rtsp://1.2.3.4/x", mode: "mjpeg" }, { Origin: "https://evil.example" })
check("cross-origin write blocked", r.status === 403 && r.data.error === "Cross-site request blocked")
r = await adminA.req("POST", "/api/cameras", { name: "camX", stream_url: "rtsp://1.2.3.4/x", mode: "mjpeg" }, { "Sec-Fetch-Site": "cross-site" })
check("sec-fetch-site cross-site blocked", r.status === 403)
r = await adminA.req("POST", "/api/cameras", { name: "camX", stream_url: "rtsp://1.2.3.4/x", mode: "mjpeg" }, { "Sec-Fetch-Site": "same-site" })
check("sec-fetch-site same-site (other port/subdomain) blocked", r.status === 403)

r = await adminA.req("POST", "/api/cameras", { name: "camX", stream_url: "rtsp://1.2.3.4/x", mode: "mjpeg" })
check("admin write with CSRF 2xx", r.status === 201, `${r.status} ${JSON.stringify(r.data)}`)
const camX = r.data

r = await adminA.req("GET", "/api/stream/rtsp?url=" + encodeURIComponent("file:///etc/passwd"))
check("old raw-URL rtsp proxy is gone (no SSRF)", r.status === 404)

for (const o of ["https://evil.example", "http://localhost:3000", ORIGIN]) {
  const pre = await fetch(BASE + "/api/cameras", { method: "OPTIONS", headers: { Origin: o, "Access-Control-Request-Method": "POST" } })
  check(`CORS: no ACAO for ${o}`, !pre.headers.get("access-control-allow-origin"))
}

const camBody = JSON.stringify({ name: "camZ", stream_url: "rtsp://1.2.3.4/z" })
r = await adminA.req("POST", "/api/cameras", "<camera><name>camZ</name></camera>", { "Content-Type": "application/xml" }, true)
check("XML body refused 415", r.status === 415)
r = await adminA.req("POST", "/api/cameras", "name=camZ&stream_url=x", { "Content-Type": "application/x-www-form-urlencoded" }, true)
check("form body refused 415", r.status === 415)
r = await adminA.req("POST", "/api/cameras", "--b\r\nContent-Disposition: form-data; name=\"f\"; filename=\"shell.php\"\r\n\r\n<?php ?>\r\n--b--", { "Content-Type": "multipart/form-data; boundary=b" }, true)
check("multipart (file upload) refused 415", r.status === 415)
r = await adminA.req("POST", "/api/cameras", camBody, { "Content-Type": "text/plain" }, true)
check("text/plain refused 415", r.status === 415)

r = await new Client().login("' OR '1'='1' --", "' OR '1'='1' --")
check("SQLi in login refused", r.status === 422 || r.status === 401)
r = await new Client().login("admin@example.com' --", "x' OR 1=1 --xxxxxxxx")
check("SQLi comment trick refused", r.status === 401 || r.status === 422)
r = await adminA.req("POST", "/api/cameras", { name: "x'; DROP TABLE users; --", stream_url: "rtsp://1.2.3.4/x" })
check("SQLi camera name refused by validation", r.status === 400)
r = await adminA.req("GET", "/api/cameras/1%20OR%201=1")
check("SQLi in id gives no data", r.status !== 200)
r = await adminA.req("GET", "/api/planning?date=" + encodeURIComponent("2026-01-01' OR '1'='1"))
check("SQLi in query string gives no data", r.status === 400 || (r.status === 200 && Array.isArray(r.data) && r.data.length === 0), String(r.status))

// ===========================================================================
// Invitations: the only way a viewer gets in
// ===========================================================================
r = await adminA.req("POST", "/api/users/invite", { email: "Viewer@Example.com" })
check("admin invites a viewer (no SMTP: link returned)", r.status === 201 && r.data.emailed === false && /\/invite#token=[A-Za-z0-9_-]{64}$/.test(r.data.invite_url) && r.data.invitation.email === "viewer@example.com", JSON.stringify(r.data))
const viewerToken = tokenOf(r.data.invite_url)
r = await adminA.req("POST", "/api/users/invite", { email: "viewer@example.com", role: "admin" })
check("invite with extra fields rejected", r.status === 422)

const viewer = new Client()
await viewer.preCsrf()
r = await viewer.req("POST", "/api/auth/invite/inspect", { token: viewerToken }, { "X-CSRF-Token": "nope" })
check("inspect without CSRF rejected", r.status === 403)
r = await viewer.invitePost("inspect", { token: viewerToken })
check("inspect shows organization and email", r.status === 200 && r.data.email === "viewer@example.com" && r.data.organization_name === "Org A" && !("token_hash" in r.data), JSON.stringify(r.data))
r = await viewer.invitePost("accept", { token: viewerToken, password: "short" })
check("accept with a short password 422", r.status === 422)
r = await viewer.invitePost("accept", { token: viewerToken, password: PW, role: "admin" })
check("accept with extra fields rejected", r.status === 422)
r = await viewer.invitePost("accept", { token: viewerToken, password: PW })
check("accept creates a signed-in viewer of the inviting organization", r.status === 201 && r.data.user.role === "viewer" && r.data.user.email === "viewer@example.com" && r.data.user.organization.id === orgA, JSON.stringify(r.data))
r = await viewer.req("GET", "/api/auth/me")
check("viewer session works after accepting", r.status === 200 && r.data.user.role === "viewer")
r = await new Client().invitePost("accept", { token: viewerToken, password: PW })
check("the same link cannot be used twice", r.status === 400)
r = await new Client().invitePost("inspect", { token: viewerToken })
check("a used link cannot be inspected", r.status === 400)
r = await new Client().invitePost("accept", { token: "A".repeat(64), password: PW })
check("forged token refused", r.status === 400)
r = await new Client().invitePost("inspect", { token: "../../etc/passwd" })
check("malformed token refused", r.status === 400)

r = await adminA.req("POST", "/api/users/invite", { email: "revoked@example.com" })
const revokedToken = tokenOf(r.data.invite_url)
r = await adminA.req("GET", "/api/users")
const revokedInvite = r.data.invitations?.find((i) => i.email === "revoked@example.com")
check("pending invitation listed", r.status === 200 && !!revokedInvite && !("token_hash" in revokedInvite))
r = await adminB.req("DELETE", `/api/users/invites/${revokedInvite.id}`)
check("another organization's admin cannot revoke it", r.status === 404)
r = await adminA.req("DELETE", `/api/users/invites/${revokedInvite.id}`)
check("admin revokes the invitation", r.status === 204)
r = await new Client().invitePost("accept", { token: revokedToken, password: PW })
check("revoked link refused", r.status === 400)

r = await adminA.req("POST", "/api/users/invite", { email: "again@example.com" })
const firstToken = tokenOf(r.data.invite_url)
r = await adminA.req("POST", "/api/users/invite", { email: "again@example.com" })
const secondToken = tokenOf(r.data.invite_url)
r = await new Client().invitePost("inspect", { token: firstToken })
check("a new invitation replaces the earlier link", r.status === 400)
r = await new Client().invitePost("inspect", { token: secondToken })
check("the newest link works", r.status === 200)

r = await adminA.req("POST", "/api/users/invite", { email: "adminb@example.com" })
const takenToken = tokenOf(r.data.invite_url)
check("inviting an address does not reveal whether it has an account elsewhere", r.status === 201)
r = await new Client().invitePost("accept", { token: takenToken, password: PW })
check("an email that already has an account cannot accept", r.status === 409)
r = await adminA.req("POST", "/api/users/invite", { email: "viewer@example.com" })
check("inviting an existing member 409", r.status === 409)

if (db) {
  r = await adminA.req("POST", "/api/users/invite", { email: "expired@example.com" })
  const expiredToken = tokenOf(r.data.invite_url)
  await db.query("UPDATE invitations SET expires_at = NOW() - INTERVAL '1 minute' WHERE email = 'expired@example.com'")
  r = await new Client().invitePost("accept", { token: expiredToken, password: PW })
  check("expired link refused", r.status === 400)
  const tokens = await db.query("SELECT token_hash FROM invitations")
  check("database stores only SHA-256 of invitation tokens", tokens.rows.every((t) => /^[0-9a-f]{64}$/.test(t.token_hash) && t.token_hash !== viewerToken))
}

// ===========================================================================
// Roles: viewers read, only the administrator writes
// ===========================================================================
r = await new Client().login("viewer@example.com", PW, undefined, "admin")
check("viewer through the admin sign-in: generic error", r.status === 401 && r.data.error === "Invalid email, password or authentication code")
r = await viewer.login("viewer@example.com", PW, undefined, "viewer")
check("viewer login (viewer sign-in)", r.status === 200 && r.data.user.role === "viewer")
// --- Cameras: hidden from viewers until the administrator allows it ---------
r = await viewer.req("GET", "/api/auth/me")
check("viewer starts without camera access", r.status === 200 && r.data.user.camera_access === false && r.data.user.camera_access_requested === false, JSON.stringify(r.data.user))
for (const p of ["/api/cameras", `/api/cameras/${camX.id}`, "/api/stream/cameras", "/api/stream/cameras/camX", "/api/stream/video/camX", "/api/stream/snapshot/camX", "/api/stream/rtsp/camX", "/api/stream/events", "/api/stream/events/camX", "/api/stream/health"]) {
  r = await viewer.req("GET", p)
  check(`viewer without camera access: ${p} refused`, r.status === 403 && /camera access/.test(r.data?.error || ""), String(r.status))
}
r = await viewer.req("POST", "/api/auth/camera-access/request", { camera: "camX" })
check("camera access request takes no fields", r.status === 422)
r = await viewer.req("POST", "/api/auth/camera-access/request", {}, { "X-CSRF-Token": "nope" })
check("camera access request needs the CSRF token", r.status === 403)
r = await viewer.req("POST", "/api/auth/camera-access/request", {})
check("viewer asks for camera access", r.status === 202 && r.data.status === "requested", JSON.stringify(r.data))
r = await viewer.req("GET", "/api/auth/me")
check("request is pending, access still off", r.data.user.camera_access === false && r.data.user.camera_access_requested === true)
r = await viewer.req("GET", "/api/cameras")
check("a request alone grants nothing", r.status === 403)
r = await adminA.req("POST", "/api/auth/camera-access/request", {})
check("an administrator has nothing to request", r.status === 400)
r = await adminA.req("GET", "/api/users")
const vRow = r.data.members.find((u) => u.email === "viewer@example.com")
check("administrator sees the request on Members", vRow && vRow.can_view_cameras === false && Boolean(vRow.camera_access_requested_at))
r = await viewer.req("PATCH", `/api/users/${vRow.id}`, { can_view_cameras: true })
check("viewer cannot grant themselves camera access", r.status === 403)
r = await adminB.req("PATCH", `/api/users/${vRow.id}`, { can_view_cameras: true })
check("another organization's admin cannot grant camera access", r.status === 404)
r = await adminA.req("PATCH", `/api/users/${vRow.id}`, {})
check("member update needs a field", r.status === 422)
r = await adminA.req("PATCH", `/api/users/${vRow.id}`, { can_view_cameras: "yes" })
check("camera access must be a boolean", r.status === 422)
r = await adminA.req("PATCH", `/api/users/${vRow.id}`, { can_view_cameras: true })
check("administrator grants camera access", r.status === 200 && r.data.can_view_cameras === true && r.data.camera_access_requested_at === null && r.data.is_active === true, JSON.stringify(r.data))
r = await viewer.req("GET", "/api/auth/me")
check("grant applies at once, same session", r.status === 200 && r.data.user.camera_access === true)
r = await viewer.req("GET", "/api/cameras")
check("granted viewer reads cameras without their source URLs", r.status === 200 && r.data.some((c) => c.id === camX.id) && r.data.every((c) => !("stream_url" in c)), JSON.stringify(r.data))
r = await viewer.req("GET", `/api/cameras/${camX.id}`)
check("granted viewer camera detail has no source URL", r.status === 200 && !("stream_url" in r.data))
r = await viewer.req("GET", "/api/stream/cameras")
check("granted viewer stream list: no source", r.status === 200 && r.data.cameras.some((c) => c.id === "camX") && r.data.cameras.every((c) => !("source" in c)))
r = await adminA.req("GET", "/api/stream/cameras")
check("admin stream list includes the source", r.status === 200 && r.data.cameras.find((c) => c.id === "camX")?.source === "rtsp://1.2.3.4/x")
r = await viewer.req("GET", "/api/stream/rtsp/camX")
check("granted viewer still cannot open the raw RTSP feed", r.status === 403)
r = await viewer.req("POST", "/api/cameras", { name: "camY", stream_url: "rtsp://1.2.3.4/y", mode: "mjpeg" })
check("granted viewer still cannot add cameras", r.status === 403 && /administrator/.test(r.data.error))
r = await viewer.req("PUT", `/api/cameras/${camX.id}`, { name: "camX", stream_url: "rtsp://1.2.3.4/z" })
check("granted viewer cannot edit cameras", r.status === 403)
r = await viewer.req("DELETE", `/api/cameras/${camX.id}`)
check("granted viewer cannot delete cameras", r.status === 403)
r = await viewer.req("POST", "/api/stream/cameras", { name: "camY", source: "rtsp://1.2.3.4/y" })
check("granted viewer cannot add stream cameras", r.status === 403)
r = await adminA.req("PATCH", `/api/users/${vRow.id}`, { can_view_cameras: false })
check("administrator removes camera access", r.status === 200 && r.data.can_view_cameras === false)
r = await viewer.req("GET", "/api/stream/cameras")
check("removal applies at once", r.status === 403)
await adminA.req("PATCH", `/api/users/${vRow.id}`, { can_view_cameras: true })

// --- What a viewer may change: alerts, the schedule upload, own dashboard ---
r = await viewer.req("POST", "/api/alerts", { plan_date: "2026-12-01", alert_type: "Manual", severity: "Warning", message: "Viewer flagged" })
check("viewer flags an alert", r.status === 201, JSON.stringify(r.data))
const vAlert = r.data
r = await viewer.req("PUT", `/api/alerts/${vAlert?.id}/status`, { status: "Acknowledged" })
check("viewer acknowledges an alert", r.status === 200 && r.data.status === "Acknowledged", JSON.stringify(r.data))
r = await viewer.req("POST", "/api/alerts/recompute", { date: "2026-12-01" })
check("viewer re-checks alerts", r.status === 200, JSON.stringify(r.data))
r = await viewer.req("DELETE", `/api/alerts/${vAlert?.id}`)
check("viewer cannot delete an alert", r.status === 403 || r.status === 404)
r = await viewer.req("PUT", `/api/alerts/${vAlert?.id}`, { message: "x" })
check("viewer cannot rewrite an alert", r.status === 403 || r.status === 404)
r = await viewer.req("POST", "/api/planning/import-csv?dry_run=1", "Date,Station\r\n2026-12-01,L1\r\n", { "Content-Type": "text/csv", "X-File-Name": "p.csv" }, true)
check("viewer checks a schedule CSV", r.status === 200, JSON.stringify(r.data))
r = await viewer.req("POST", "/api/planning/import-csv", "Date,Operator Name,Station,Shift Number\r\n2026-12-01,Vi,Viewer-made station,1\r\n", { "Content-Type": "text/csv", "X-File-Name": "p.csv" }, true)
check("viewer schedule upload never creates stations", r.status === 200 && r.data.stations_created === 0 && r.data.imported === 0 && r.data.errors.some((e) => /Unknown station/.test(e)), JSON.stringify(r.data))
r = await adminA.req("GET", "/api/stations")
check("no station was added by the viewer", r.status === 200 && !r.data.some((s) => s.name === "Viewer-made station"))
for (const [m, p, body] of [
  ["POST", "/api/stations", { name: "V", station_type: "Assembly" }],
  ["POST", "/api/shifts", { shift_name: "V", start_time: "06:00", end_time: "14:00" }],
  ["POST", "/api/cycle-templates", { station_type: "Assembly", template_name: "V" }],
  ["POST", "/api/planning", { plan_date: "2026-12-01", shift_id: 1, station_id: 1, worker_name: "V" }],
  ["POST", "/api/alerts/recompute/../../stations", {}],
  ["PUT", "/api/alerts/1/status/extra", { status: "Resolved" }],
  ["POST", "/api/planning/import-csv/../../stations", {}],
]) {
  r = await viewer.req(m, p, body)
  check(`viewer cannot ${m} ${p}`, r.status === 403 || r.status === 404, String(r.status))
}
r = await viewer.req("POST", "/api/dashboard/widgets", { widget_type: "stats" })
check("viewer arranges their own dashboard", r.status === 201)
r = await viewer.req("GET", "/api/organization")
check("viewer reads the organization", r.status === 200 && r.data.name === "Org A" && r.data.id === orgA)
r = await viewer.req("PATCH", "/api/organization", { name: "Hijacked" })
check("viewer cannot rename the organization", r.status === 403)

// One administrator per organization; no promotions.
r = await adminA.req("GET", "/api/users")
const viewerId = r.data.members.find((u) => u.email === "viewer@example.com")?.id
const adminAId = r.data.members.find((u) => u.email === "admin@example.com")?.id
check("admin lists own members only", r.status === 200 && r.data.members.length === 2 && !r.data.members.some((u) => u.email === "adminb@example.com") && !("password_hash" in r.data.members[0]))
r = await adminA.req("PATCH", `/api/users/${viewerId}`, { role: "admin" })
check("no promotion to admin (role is not an updatable field)", r.status === 422)
r = await adminA.req("PATCH", `/api/users/${adminAId}`, { is_active: false })
check("admin cannot deactivate self", r.status === 400)
if (db) {
  let blocked = false
  try { await db.query("UPDATE users SET role = 'admin' WHERE id = $1", [viewerId]) } catch { blocked = true }
  check("database refuses a second admin in one organization", blocked)
  blocked = false
  try { await db.query("UPDATE users SET role = 'operator' WHERE id = $1", [viewerId]) } catch { blocked = true }
  check("database refuses the old operator role", blocked)
}
r = await adminB.req("PATCH", `/api/users/${viewerId}`, { is_active: false })
check("another organization's admin cannot touch this viewer", r.status === 404)
r = await adminB.req("DELETE", `/api/users/${viewerId}`)
check("another organization's admin cannot remove this viewer", r.status === 404)
r = await adminA.req("PATCH", `/api/users/${viewerId}`, { is_active: false })
check("admin deactivates the viewer", r.status === 200 && r.data.is_active === false)
r = await viewer.req("GET", "/api/auth/me")
check("deactivation ends the viewer's sessions", r.status === 401)
r = await viewer.login("viewer@example.com", PW)
check("deactivated user cannot log in", r.status === 401)
await adminA.req("PATCH", `/api/users/${viewerId}`, { is_active: true })
r = await viewer.login("viewer@example.com", PW)
check("reactivated viewer signs in", r.status === 200)

// ===========================================================================
// Isolation between organizations
// ===========================================================================
r = await adminA.req("POST", "/api/stations", { name: "St-A", station_type: "Assembly", camera_id: camX.id, camera_stream_url: "/api/stream/video/camX" })
check("admin attaches own camera to station", r.status === 201, JSON.stringify(r.data))
const stA = r.data
await adminA.req("PATCH", `/api/users/${vRow.id}`, { can_view_cameras: false })
r = await viewer.req("GET", "/api/stations")
const vSt = r.data.find?.((x) => x.id === stA.id)
check("viewer without camera access sees the station, not its camera", r.status === 200 && vSt && vSt.camera_id === null && vSt.camera_name === null && vSt.camera_stream_url === null && vSt.camera_stream_url_default === null, JSON.stringify(vSt))
r = await viewer.req("GET", `/api/stations/${stA.id}`)
check("same on the station page", r.status === 200 && r.data.camera_id === null && r.data.camera_stream_url === null)
await adminA.req("PATCH", `/api/users/${vRow.id}`, { can_view_cameras: true })
r = await viewer.req("GET", `/api/stations/${stA.id}`)
check("with camera access the station shows its camera", r.status === 200 && r.data.camera_id === camX.id && r.data.camera_stream_url === "/api/stream/video/camX")
r = await adminA.req("POST", "/api/shifts", { shift_name: "A morning", start_time: "06:00", end_time: "14:00" })
const shiftA = r.data
r = await adminA.req("POST", "/api/cycle-templates", { station_type: "Assembly", template_name: "A template" })
const tplA = r.data
r = await adminA.req("POST", `/api/cycle-templates/${tplA.id}/steps`, { step_name: "A step", expected_seconds: 30, step_order: 1 })
const stepA = r.data
r = await adminA.req("POST", "/api/planning", { plan_date: "2026-12-01", shift_id: shiftA.id, station_id: stA.id, worker_name: "Ana" })
const planA = r.data
r = await adminA.req("POST", "/api/alerts", { plan_date: "2026-12-01", station_id: stA.id, alert_type: "Manual", severity: "Info", message: "A only" })
const alertA = r.data
check("organization A data created", [stA, shiftA, tplA, stepA, planA, alertA].every((x) => x && x.id), JSON.stringify([stA, shiftA, tplA, stepA, planA, alertA].map((x) => x?.id)))
r = await viewer.req("GET", "/api/stations")
check("viewer sees the organization's station and its camera", r.status === 200 && r.data.find((s) => s.id === stA.id)?.camera_name === "camX")

const missing = await adminB.req("GET", "/api/cameras/2147483647")
r = await adminB.req("GET", "/api/cameras")
check("B's camera list excludes A's camera", r.status === 200 && !r.data.some((c) => c.id === camX.id))
r = await adminB.req("GET", `/api/cameras/${camX.id}`)
check("B reading A's camera looks exactly like a missing one", r.status === 404 && JSON.stringify(r.data) === JSON.stringify(missing.data))
r = await adminB.req("PUT", `/api/cameras/${camX.id}`, { stream_url: "rtsp://6.6.6.6/hijack" })
check("B cannot change A's camera", r.status === 404)
r = await adminB.req("DELETE", `/api/cameras/${camX.id}`)
check("B cannot delete A's camera", r.status === 404)
for (const p of ["/api/stream/cameras/camX", "/api/stream/video/camX", "/api/stream/snapshot/camX", "/api/stream/rtsp/camX", "/api/stream/events/camX"]) {
  r = await adminB.req("GET", p)
  check(`B ${p} 404`, r.status === 404, String(r.status))
}
r = await adminB.req("GET", "/api/stream/cameras")
check("B stream list excludes A's camera", r.status === 200 && !r.data.cameras.some((c) => c.id === "camX"))
r = await adminB.req("POST", "/api/cameras", { name: "camX", stream_url: "rtsp://9.9.9.9/b" })
check("B may use the same camera name as A", r.status === 201, JSON.stringify(r.data))
r = await adminA.req("GET", `/api/cameras/${camX.id}`)
check("A's camera unchanged", r.status === 200 && r.data.stream_url === "rtsp://1.2.3.4/x")

r = await adminB.req("GET", "/api/stations")
check("B's station list excludes A's", r.status === 200 && !r.data.some((s) => s.id === stA.id))
for (const [m, body] of [["GET"], ["PUT", { name: "pwned", station_type: "x" }], ["DELETE"]]) {
  r = await adminB.req(m, `/api/stations/${stA.id}`, body)
  check(`B ${m} A's station 404`, r.status === 404)
}
r = await adminB.req("POST", "/api/stations", { name: "St-B", station_type: "Assembly", camera_id: camX.id })
check("B cannot attach A's camera id to a station", r.status === 400)
r = await adminB.req("POST", "/api/stations", { name: "St-B", station_type: "Assembly", cycle_template_id: tplA.id })
check("B cannot attach A's cycle template to a station", r.status === 400)
r = await adminB.req("POST", "/api/stations", { name: "St-A", station_type: "Assembly" })
check("B may use the same station name as A", r.status === 201)
const stB = r.data
r = await adminB.req("POST", "/api/stations", { name: "St-1", station_type: "Assembly", camera_stream_url: "http://127.0.0.1:5000/stream/camX" })
check("station stream must be a relay path", r.status === 400)

r = await adminB.req("GET", "/api/shifts")
check("B's shift list excludes A's", r.status === 200 && !r.data.some((s) => s.id === shiftA.id))
r = await adminB.req("PUT", `/api/shifts/${shiftA.id}`, { shift_name: "pwned" })
check("B cannot change A's shift", r.status === 404)
r = await adminB.req("DELETE", `/api/shifts/${shiftA.id}`)
check("B cannot delete A's shift", r.status === 404)

r = await adminB.req("GET", "/api/planning?date=2026-12-01")
check("B's planning excludes A's", r.status === 200 && !r.data.some((p) => p.id === planA.id))
r = await adminB.req("POST", "/api/planning", { plan_date: "2026-12-01", shift_id: shiftA.id, station_id: stB.id, worker_name: "x" })
check("B cannot plan on A's shift", r.status === 400)
r = await adminB.req("POST", "/api/planning", { plan_date: "2026-12-01", shift_id: shiftA.id, station_id: stA.id, worker_name: "x" })
check("B cannot plan A's station", r.status === 400)
r = await adminB.req("DELETE", `/api/planning/${planA.id}`)
check("B cannot delete A's plan", r.status === 404)

r = await adminB.req("GET", "/api/cycle-templates")
check("B's templates exclude A's", r.status === 200 && !r.data.some((t) => t.id === tplA.id))
r = await adminB.req("PUT", `/api/cycle-templates/${tplA.id}`, { template_name: "pwned" })
check("B cannot change A's template", r.status === 404)
r = await adminB.req("DELETE", `/api/cycle-templates/${tplA.id}`)
check("B cannot delete A's template", r.status === 404)
r = await adminB.req("GET", `/api/cycle-templates/${tplA.id}/steps`)
check("B cannot read A's steps", r.status === 200 && r.data.length === 0)
r = await adminB.req("POST", `/api/cycle-templates/${tplA.id}/steps`, { step_name: "x", expected_seconds: 1, step_order: 2 })
check("B cannot add a step to A's template", r.status === 404)
r = await adminB.req("PUT", `/api/cycle-steps/${stepA.id}`, { step_name: "pwned" })
check("B cannot change A's step", r.status === 404)
r = await adminB.req("DELETE", `/api/cycle-steps/${stepA.id}`)
check("B cannot delete A's step", r.status === 404)
r = await adminA.req("GET", `/api/cycle-templates/${tplA.id}/steps`)
check("A's step unchanged", r.status === 200 && r.data.length === 1 && r.data[0].step_name === "A step")

r = await adminB.req("GET", "/api/alerts")
check("B's alerts exclude A's", r.status === 200 && !r.data.some((a) => a.id === alertA.id))
r = await adminB.req("PUT", `/api/alerts/${alertA.id}/status`, { status: "Resolved" })
check("B cannot change A's alert", r.status === 404)
r = await adminB.req("POST", "/api/alerts", { plan_date: "2026-12-01", station_id: stA.id, alert_type: "x", severity: "Info", message: "x" })
check("B cannot raise an alert on A's station", r.status === 400)
r = await adminB.req("POST", "/api/alerts/recompute?date=2026-12-01")
check("B's alert recompute runs on its own data", r.status === 200)
r = await adminA.req("GET", "/api/alerts")
check("B's recompute created nothing for A", r.status === 200 && r.data.every((a) => a.station_id !== stB.id))

r = await adminB.req("POST", "/api/planning/import-csv", "Date,Operator Name,Station,Shift Number\r\n2026-12-02,Bo,St-A,1\r\n", { "Content-Type": "text/csv", "X-File-Name": "b.csv" }, true)
check("B's CSV import writes into B only", r.status === 200 && r.data.imported === 1 && r.data.stations_created === 0, JSON.stringify(r.data))
r = await adminA.req("GET", "/api/planning?date=2026-12-02")
check("A's planning untouched by B's import", r.status === 200 && r.data.length === 0)
r = await adminB.req("GET", "/api/planning?date=2026-12-02")
check("B's import used B's own St-A", r.status === 200 && r.data.length === 1 && r.data[0].station_id === stB.id)

if (db) {
  const aiId = `o${orgA}_camX`
  await db.query(
    "INSERT INTO activity_logs (worker_name, activity_type, duration_minutes, start_time, end_time) VALUES ($1, 'cycle', 1.5, '2026-12-01T08:00:00Z', '2026-12-01T08:01:30Z')",
    [`${aiId}_Op1`],
  )
  await db.query("INSERT INTO activity_state (worker_name, last_activity, last_seen_time) VALUES ($1, 'cycle', NOW())", [`${aiId}_Op1`])
  await db.query("INSERT INTO cycle_logs (camera_id, worker_name, action_type, cycle_count, duration_s, ts) VALUES ($1, $2, 'cut', 1, 3, NOW())", [aiId, `${aiId}_Op1`])
  const stamped = await db.query(
    "SELECT (SELECT organization_id FROM activity_logs WHERE worker_name = $1) a, (SELECT organization_id FROM activity_state WHERE worker_name = $1) s, (SELECT organization_id FROM cycle_logs WHERE camera_id = $2) c",
    [`${aiId}_Op1`, aiId],
  )
  check("AI server rows are stamped with the camera's organization", stamped.rows[0].a === orgA && stamped.rows[0].s === orgA && stamped.rows[0].c === orgA, JSON.stringify(stamped.rows[0]))
  // Tracker ids are not people: they never show up as operators.
  r = await adminA.req("GET", "/api/workers")
  check("tracker ids are not listed as operators", r.status === 200 && !r.data.includes(`${aiId}_Op1`))

  // A registered operator of A, with status written the way the AI server writes it.
  r = await adminA.req("POST", "/api/operators", { display_name: "Ana A" })
  check("A registers an operator", r.status === 201, JSON.stringify(r.data))
  const opA = r.data.id
  await db.query("SELECT * FROM be_operator_transition($1, 'WORKING', '2026-12-01T08:00:00Z', 'ai', 'test', 0.9, 'screwing', $2, NULL, 'ai')", [opA, aiId])
  await db.query("SELECT * FROM be_operator_transition($1, 'IDLE', '2026-12-01T08:10:00Z', 'ai', 'test', 0.9, 'idle', $2, NULL, 'ai')", [opA, aiId])
  r = await adminA.req("GET", "/api/workers")
  check("A sees its operator", r.status === 200 && r.data.includes("Ana A"))
  r = await adminB.req("GET", "/api/workers")
  check("B does not see A's operators", r.status === 200 && !r.data.includes("Ana A") && !r.data.includes("Ana"))
  r = await adminB.req("GET", "/api/workers/current")
  check("B gets no current state for A's operators", r.status === 200 && !r.data.some((w) => w.worker_name === "Ana A"))
  r = await adminB.req("GET", "/api/activity?worker_name=Ana%20A&date=2026-12-01")
  check("B gets no activity of A's operator", r.status === 200 && r.data.length === 0)
  r = await adminB.req("GET", "/api/summary?date=2026-12-01")
  check("B's summary excludes A", r.status === 200 && !r.data.some((x) => x.worker_name === "Ana A"))
  r = await adminB.req("GET", "/api/operators")
  check("B's operator list excludes A", r.status === 200 && !r.data.some((o) => o.id === opA))
  r = await adminB.req("GET", `/api/operators/${opA}/summary?date=2026-12-01`)
  check("B cannot read A's operator summary", r.status === 404)
  r = await adminB.req("POST", `/api/operators/${opA}/breaks/start`, {})
  check("B cannot start a break for A's operator", r.status === 404)
  r = await viewer.req("GET", "/api/activity?worker_name=Ana%20A&date=2026-12-01")
  check("A's viewer reads A's activity", r.status === 200 && r.data.length === 2 && r.data[1].status === "WORKING" && r.data[1].duration_seconds === 600, JSON.stringify(r.data))
  r = await viewer.req("POST", `/api/operators/${opA}/breaks/start`, {})
  check("A's viewer cannot start breaks", r.status === 403)
}
r = await adminB.req("GET", "/api/workers")
check("no made-up worker names", r.status === 200 && !r.data.includes("John Smith"))

r = await adminB.req("GET", "/api/organization")
check("B reads its own organization", r.status === 200 && r.data.id === orgB && r.data.name === "Org B")
r = await adminA.req("PATCH", "/api/organization", { name: "Org A Renamed" })
check("admin renames the organization", r.status === 200 && r.data.name === "Org A Renamed")
r = await adminA.req("PATCH", "/api/organization", { name: "x\u0000y" })
check("organization name with control characters refused", r.status === 422)

// Dashboard widgets are per user; user_id from the client is ignored
r = await adminA.req("POST", "/api/dashboard/widgets", { user_id: "999", widget_type: "stats" })
check("widget created for caller", r.status === 201 && r.data.user_id === String(adminAId))
r = await viewer.req("GET", "/api/dashboard/widgets?user_id=" + encodeURIComponent(String(adminAId)))
check("cannot read another user's widgets", r.status === 200 && r.data.every((w) => w.user_id === String(viewerId)))

// ===========================================================================
// CSV import: the only upload
// ===========================================================================
const csv = (text, name = "plan.csv", type = "text/csv") => ({ "Content-Type": type, "X-File-Name": encodeURIComponent(name), __body: text })
async function upload(client, f, dry = true) {
  const { __body, ...h } = f
  return client.req("POST", `/api/planning/import-csv${dry ? "?dry_run=1" : ""}`, __body, h, true)
}
const GOOD = "Date,Operator Name,Station,Shift Number\r\n2026-12-01,Ana Pop,Line 1,1\r\n2026-12-01,\"Ion, Jr\",Line 2,2\r\n"
r = await upload(adminA, csv(GOOD))
check("CSV dry run parses (RFC 4180 quotes)", r.status === 200 && r.data.rows.length === 2 && r.data.rows[1].operator_name === "Ion, Jr", JSON.stringify(r.data))
r = await upload(adminA, csv(GOOD, "plan.csv", "application/vnd.ms-excel"))
check("CSV with non-text/csv type refused 415", r.status === 415)
r = await upload(adminA, csv(GOOD, "plan.csv", "application/xml"))
check("XML content type refused 415", r.status === 415)
for (const name of ["shell.php", "plan.php.csv", "plan.csv.php", "../plan.csv", "plan.xml", "plan.CSV.exe", ".csv"]) {
  r = await upload(adminA, csv(GOOD, name))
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
  r = await upload(adminA, csv(body))
  check(`CSV sniffing refuses ${what}`, r.status === 415, `${r.status} ${JSON.stringify(r.data)}`)
}
r = await upload(adminA, csv('Date,Station\r\n2026-12-01,=cmd|\' /C calc\'!A0\r\n2026-12-01,"@SUM(A1)"\r\n2026-12-02,L1\r\n'))
check("formula cells (= @) skipped, others kept", r.status === 200 && r.data.rows.length === 1 && /formula/.test(r.data.errors[0]), JSON.stringify(r.data))
r = await upload(adminA, csv('Date,Station\r\n2026-12-01,L"1\r\n'))
check("malformed CSV (stray quote) refused", r.status === 400)
r = await upload(adminA, csv("Date,Station\r\n2026-13-45,L1\r\n"))
check("invalid dates rejected", r.status === 400)
r = await upload(adminA, csv("Foo,Bar\r\n1,2\r\n"))
check("wrong header rejected", r.status === 400 && /Missing column/.test(r.data.error))
r = await upload(adminA, csv("Date,Station\r\n" + "2026-12-01,L1\r\n".repeat(80000)))
check("over 1 MB refused 413", r.status === 413, String(r.status))
r = await upload(adminA, csv(GOOD), false)
check("CSV import writes rows", r.status === 200 && r.data.imported === 2, JSON.stringify(r.data))
r = await adminA.req("POST", "/api/planning/bulk-import", { entries: [{ date: "2026-12-01", station_name: "L1" }] })
check("old JSON bulk-import endpoint gone", r.status === 404)

// ===========================================================================
// Removing a viewer
// ===========================================================================
r = await adminA.req("DELETE", `/api/users/${viewerId}`)
check("admin removes the viewer", r.status === 204)
r = await viewer.req("GET", "/api/auth/me")
check("a removed viewer's session ends", r.status === 401)
r = await new Client().login("viewer@example.com", PW)
check("a removed viewer cannot sign in", r.status === 401)
r = await adminA.req("DELETE", `/api/users/${adminAId}`)
check("admin cannot remove self", r.status === 400)

// ===========================================================================
// MFA
// ===========================================================================
r = await adminA.req("POST", "/api/auth/mfa/setup")
check("mfa setup returns secret", r.status === 200 && /^[A-Z2-7]{32}$/.test(r.data.secret) && r.data.otpauth_uri.startsWith("otpauth://totp/"))
const secret = r.data.secret
r = await adminA.req("POST", "/api/auth/mfa/enable", { code: "000000" })
check("mfa enable wrong code 400", r.status === 400)
const step = Math.floor(Date.now() / 30000)
r = await adminA.req("POST", "/api/auth/mfa/enable", { code: totpAt(secret, step) })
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
r = await adminA.req("GET", "/api/auth/me")
check("other sessions ended after password change", r.status === 401)
r = await m2.req("GET", "/api/auth/me")
check("current session kept after password change", r.status === 200)

// Logout
r = await m2.req("POST", "/api/auth/logout")
check("logout 204", r.status === 204)
r = await m2.req("GET", "/api/auth/me")
check("after logout 401", r.status === 401)

// ===========================================================================
// Rate limits
// ===========================================================================
const rl = new Client()
let last
for (let i = 0; i < 6; i++) last = await rl.login("adminb@example.com", "bad password " + i)
check("6th failed login per email 429", last.status === 429 && Number(last.headers.get("retry-after")) > 0, String(last.status))
last = await rl.login("adminb@example.com", PW)
check("correct password still blocked while limited", last.status === 429)

// Failed invitation-token checks are limited per IP.
let limited = false
for (let i = 0; i < 25 && !limited; i++) {
  last = await new Client().invitePost(i % 2 ? "inspect" : "accept", i % 2 ? { token: "B".repeat(64) } : { token: "B".repeat(64), password: PW })
  limited = last.status === 429
}
check("guessing invitation tokens is rate-limited", limited && Number(last.headers.get("retry-after")) > 0, String(last.status))
r = await new Client().invitePost("inspect", { token: secondToken })
check("while limited, even a valid link waits", r.status === 429)

console.log(`\n${pass} passed, ${fail} failed`)
await db?.end()
process.exit(fail ? 1 : 0)
