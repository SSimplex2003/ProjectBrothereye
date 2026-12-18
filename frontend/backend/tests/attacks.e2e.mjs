// tests/attacks.e2e.mjs - attack suite against a RUNNING BrotherEye.
//
// Ports the WebAppSecurity reference tests (SQL injection, XSS, CSRF, access
// control, session handling, error handling) to BrotherEye and adds attacks
// specific to it: switching accounts with forged/JWT/hash cookies or identity
// headers, privilege escalation, prototype pollution, reaching another
// organization's cameras and data, forged invitation links, open redirects,
// Host-header and X-Forwarded-For spoofing through the gateway.
//
//   node tests/attacks.e2e.mjs https://localhost:8443   (through the gateway: everything)
//   node tests/attacks.e2e.mjs http://127.0.0.1:3001    (API only: gateway checks skipped)
//
// Like auth.e2e.mjs it needs a database without its example.com accounts and a
// freshly started API (rate limits are in memory). With DB_HOST/DB_PORT/DB_NAME
// (and DB_USER/DB_PASSWORD) set it also inspects the database directly.
// Through the gateway, trust the CA: NODE_EXTRA_CA_CERTS=../../certs/ca.crt
// Exits with code 1 if any check fails.

import crypto from "node:crypto"
import https from "node:https"

const BASE = process.argv[2] ?? "http://127.0.0.1:3001"
const ORIGIN = new URL(BASE).origin
const GATEWAY = BASE.startsWith("https:")
const SECURE = process.env.COOKIE_SECURE !== "false"
const SID_NAME = SECURE ? "__Host-be_sid" : "be_sid"
const PW = "correct horse battery staple"

let pass = 0, fail = 0, section = ""
function check(name, cond, extra = "") {
  const label = `[${section}] ${name}`
  if (cond) { pass++; console.log("PASS", label) } else { fail++; console.log("FAIL", label, String(extra).slice(0, 300)) }
}
const part = (name) => { section = name; console.log(`\n== ${name} ==`) }

// ---------------------------------------------------------------------------
// HTTP client with its own cookie jar (one per simulated browser)
// ---------------------------------------------------------------------------
class Client {
  jar = {}
  csrf = null
  constructor(name) { this.name = name }
  cookieHeader() { return Object.entries(this.jar).map(([k, v]) => `${k}=${v}`).join("; ") }
  async req(method, path, body, headers = {}, raw = false) {
    const h = { Origin: ORIGIN, ...headers }
    const cookie = "Cookie" in headers ? headers.Cookie : this.cookieHeader()
    if (cookie) h.Cookie = cookie; else delete h.Cookie
    if (body !== undefined && !raw && !h["Content-Type"]) h["Content-Type"] = "application/json"
    if (this.csrf && !("X-CSRF-Token" in headers) && method !== "GET") h["X-CSRF-Token"] = this.csrf
    for (const k of Object.keys(h)) if (h[k] === undefined) delete h[k]
    const payload = body === undefined ? undefined : raw ? body : JSON.stringify(body)
    const res = await fetch(BASE + path, { method, headers: h, body: payload, redirect: "manual" })
    for (const sc of res.headers.getSetCookie()) {
      const [pair] = sc.split(";")
      const i = pair.indexOf("=")
      const k = pair.slice(0, i), v = pair.slice(i + 1)
      if (/Expires=Thu, 01 Jan 1970/i.test(sc) || v === "") delete this.jar[k]
      else this.jar[k] = v
    }
    const text = await res.text()
    let data
    try { data = JSON.parse(text) } catch { data = text }
    return { status: res.status, data, text, headers: res.headers }
  }
  get sid() { return this.jar[SID_NAME] }
  async preCsrf() { this.csrf = (await this.req("GET", "/api/auth/csrf")).data.csrf_token }
  async register(email, password = PW, organization_name = `Org of ${this.name}`) {
    await this.preCsrf()
    const r = await this.req("POST", "/api/auth/register", { organization_name, email, password })
    if (r.status === 201) this.csrf = r.data.csrf_token
    return r
  }
  async acceptInvite(token, password = PW) {
    await this.preCsrf()
    const r = await this.req("POST", "/api/auth/invite/accept", { token, password })
    if (r.status === 201) this.csrf = r.data.csrf_token
    return r
  }
  async login(email, password = PW) {
    await this.preCsrf()
    const r = await this.req("POST", "/api/auth/login", { email, password })
    if (r.status === 200) this.csrf = r.data.csrf_token
    return r
  }
}

/** Never acceptable in any response body: signs of internals leaking. */
const LEAK = /syntax error|relation "|column "|pg_|postgres|SQLSTATE|duplicate key|violates|Traceback|at \w+ \(|\.js:\d+|node_modules|ECONNREFUSED|stack/i
const noLeak = (r) => !LEAK.test(r.text)

// ---------------------------------------------------------------------------
// Optional direct database access
// ---------------------------------------------------------------------------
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
async function tablesIntact(label) {
  if (db) {
    const { rows } = await db.query(
      "SELECT to_regclass('public.users') u, to_regclass('public.auth_sessions') s, to_regclass('public.cameras') c, to_regclass('public.stations') st",
    )
    check(`${label}: tables intact (database)`, rows[0].u && rows[0].s && rows[0].c && rows[0].st, JSON.stringify(rows[0]))
  }
  const r = await alice.req("GET", "/api/users")
  check(`${label}: users table still answers`, r.status === 200 && Array.isArray(r.data.members) && r.data.members.length >= 2, r.status)
}

// ===========================================================================
// Setup: three organizations, each registered by its administrator (admin,
// alice, bob), and carol, a viewer alice invited into hers.
// ===========================================================================
part("setup")
let r
const admin = new Client("admin"), alice = new Client("alice"), bob = new Client("bob"), carol = new Client("carol")
const ids = {}, orgs = {}
for (const c of [admin, alice, bob]) {
  r = await c.register(`${c.name}@example.com`)
  check(`${c.name} registers an organization as its admin`, r.status === 201 && r.data.user.role === "admin", JSON.stringify(r.data))
  ids[c.name] = r.data.user?.id
  orgs[c.name] = r.data.user?.organization?.id
}
check("three separate organizations", new Set(Object.values(orgs)).size === 3)
r = await alice.req("POST", "/api/users/invite", { email: "carol@example.com" })
const carolToken = (String(r.data.invite_url || "").match(/#token=(.+)$/) || [])[1]
check("alice invites carol", r.status === 201 && !!carolToken, JSON.stringify(r.data))
r = await carol.acceptInvite(carolToken)
check("carol joins alice's organization as a viewer", r.status === 201 && r.data.user.role === "viewer" && r.data.user.organization.id === orgs.alice)
ids.carol = r.data.user?.id
for (const c of [admin, alice, bob]) {
  r = await c.login(`${c.name}@example.com`)
  check(`${c.name} signs in`, r.status === 200, JSON.stringify(r.data))
}

// ===========================================================================
// SQL injection (reference ST-SQLI-01..07)
// ===========================================================================
part("sql injection")
const EMAIL_PAYLOADS = [
  "'--@example.com", "admin'--@example.com", "x'OR'1'='1@example.com",
  "a');DROP/**/TABLE/**/users;--@example.com", "x'/**/UNION/**/SELECT/**/1,2,3--@example.com", '"or""="@example.com',
]
const PASSWORD_PAYLOADS = ["' OR '1'='1", "' OR 1=1 --", "'; DROP TABLE users; --", '" OR ""="', "' UNION SELECT password_hash FROM users --", "1' OR '1'='1' /*"]
const VALUE_PAYLOADS = ["Robert'); DROP TABLE stations;--", "' OR '1'='1", "1; SELECT * FROM users", "' UNION SELECT email, password_hash FROM users --", "\\'; EXEC xp_cmdshell('dir'); --", "$1; DELETE FROM cameras"]

const attacker = new Client("attacker")
for (const email of EMAIL_PAYLOADS) {
  r = await attacker.login(email, PW)
  check(`login email ${email} refused`, r.status === 401 && noLeak(r), `${r.status} ${r.text}`)
}
for (const email of ["' OR '1'='1' --@example.com", "admin' --@example.com"]) {
  r = await attacker.login(email, PW)
  check(`malformed email ${email} rejected by validation`, r.status === 422 && noLeak(r), r.status)
}
// Password payloads against real accounts (split so the per-account lockout is not hit).
for (const [i, pw] of PASSWORD_PAYLOADS.entries()) {
  const target = i % 2 ? "alice@example.com" : "bob@example.com"
  r = await attacker.login(target, pw)
  check(`password ${pw} for ${target} refused`, r.status === 401 && noLeak(r), r.status)
}
r = await attacker.req("GET", "/api/auth/me")
check("after all payloads the attacker has no session", r.status === 401 && !attacker.sid)
await tablesIntact("after login payloads")

// Registration: payload emails are stored and compared as plain data (second-order too).
const literal = new Client("literal")
// Registrations are limited to 10 per IP per hour: this suite uses 9.
for (const p of EMAIL_PAYLOADS.slice(1, 4)) {
  const email = `t${crypto.randomBytes(4).toString("hex")}${p}`
  r = await literal.register(email, PW, p)
  check(`register ${p} stored literally`, r.status === 201 && r.data.user.email === email.toLowerCase() && r.data.user.organization.name === p, JSON.stringify(r.data))
  r = await literal.login(email)
  check(`second-order: ${p} signs in as itself only`, r.status === 200 && r.data.user.email === email.toLowerCase() && r.data.user.organization.id !== orgs.alice, JSON.stringify(r.data))
  r = await literal.req("GET", "/api/auth/me")
  check(`second-order: /me for ${p} is that account`, r.status === 200 && r.data.user.email === email.toLowerCase())
  if (db) {
    const q = await db.query("SELECT COUNT(*)::int n FROM users WHERE email = $1", [email.toLowerCase()])
    check(`database holds ${p} verbatim`, q.rows[0].n === 1)
  }
  await literal.req("POST", "/api/auth/logout")
}
await tablesIntact("after registration payloads")

// Values in data fields round-trip unchanged.
const createdStations = []
for (const p of VALUE_PAYLOADS) {
  r = await alice.req("POST", "/api/stations", { name: `S ${p} ${crypto.randomBytes(3).toString("hex")}`, station_type: p, notes: p })
  check(`station with ${p} stored`, r.status === 201 && r.data.station_type === p && r.data.notes === p, `${r.status} ${r.text}`)
  if (r.status === 201) createdStations.push(r.data)
}
for (const st of createdStations) {
  r = await alice.req("GET", `/api/stations/${st.id}`)
  check(`station ${st.id} round-trips unchanged`, r.status === 200 && r.data.name === st.name && r.data.notes === st.notes)
}
r = await alice.req("GET", "/api/stations")
check("all payload stations listed, none lost", r.status === 200 && createdStations.every((s) => r.data.some((x) => x.id === s.id)))

// Ids: anything but a plain positive integer is "not found" before SQL runs.
const BAD_IDS = ["1%20OR%201%3D1", "1;DROP%20TABLE%20users", "1%27%20OR%20%271%27%3D%271", "abc", "1.5", "-1", "0", "2147483648", "99999999999999999999", "0x1", "1e3", "%20%201"]
for (const id of BAD_IDS) {
  const results = await Promise.all([
    alice.req("GET", `/api/stations/${id}`),
    alice.req("PUT", `/api/stations/${id}`, { name: "x", station_type: "x" }),
    alice.req("DELETE", `/api/stations/${id}`),
    alice.req("GET", `/api/cameras/${id}`),
    alice.req("DELETE", `/api/shifts/${id}`),
    alice.req("PATCH", `/api/users/${id}`, { is_active: false }),
    alice.req("DELETE", `/api/users/invites/${id}`),
  ])
  check(`id ${decodeURIComponent(id)} -> 404 everywhere`, results.every((x) => x.status === 404 && noLeak(x)), results.map((x) => x.status).join(","))
}
// Query strings.
const QUERY_ATTACKS = [
  ["/api/cycle-templates?station_type=" + encodeURIComponent("' OR '1'='1"), (x) => x.status === 200 && Array.isArray(x.data) && x.data.length === 0],
  ["/api/activity?worker_name=" + encodeURIComponent("' OR '1'='1") + "&date=2026-01-01", (x) => x.status < 500 && (!Array.isArray(x.data) || x.data.length === 0)],
  ["/api/planning?date=" + encodeURIComponent("2026-01-01' OR '1'='1"), (x) => x.status === 400 || (x.status === 200 && Array.isArray(x.data) && x.data.length === 0)],
  ["/api/alerts?status=" + encodeURIComponent("' OR '1'='1") + "&date=2026-01-01", (x) => x.status < 500 && (!Array.isArray(x.data) || x.data.length === 0)],
  ["/api/summary?date=" + encodeURIComponent("'; DROP TABLE users;--"), (x) => x.status < 500],
  ["/api/stream/video/" + encodeURIComponent("' OR '1'='1"), (x) => x.status === 404],
  ["/api/stream/cameras/" + encodeURIComponent("x' UNION SELECT stream_url FROM cameras--"), (x) => x.status === 404],
]
for (const [path, ok] of QUERY_ATTACKS) {
  r = await alice.req("GET", path)
  check(`query ${decodeURIComponent(path).slice(0, 60)} harmless`, ok(r) && noLeak(r), `${r.status} ${r.text.slice(0, 120)}`)
}
r = await alice.req("POST", "/api/cameras", { name: "x'; DROP TABLE cameras;--", stream_url: "rtsp://10.0.0.1/a" })
check("camera name with SQL refused by validation", r.status === 400 && noLeak(r))

// SSRF: any organization's admin may add cameras, so a camera source must never
// point the AI server at this machine or at link-local / metadata addresses.
const SSRF = ["http://127.0.0.1:5000/api/cameras", "rtsp://127.0.0.1:3001/api/auth/me", "rtsp://localhost/a", "http://[::1]/",
  "rtsp://2130706433/a", "http://0x7f.1/", "http://169.254.169.254/latest/meta-data/", "rtsp://0.0.0.0/a", "http://app.localhost/"]
for (const u of SSRF) {
  r = await alice.req("POST", "/api/cameras", { name: `ssrf${crypto.randomBytes(3).toString("hex")}`, stream_url: u })
  check(`camera source ${u} refused (SSRF)`, r.status === 400, `${r.status} ${r.text.slice(0, 80)}`)
  r = await alice.req("POST", "/api/stream/cameras", { id: `ssrf${crypto.randomBytes(3).toString("hex")}`, source: u })
  check(`stream camera source ${u} refused (SSRF)`, r.status === 400, `${r.status} ${r.text.slice(0, 80)}`)
}
await tablesIntact("after data payloads")

// ===========================================================================
// XSS (reference ST-XSS-01..08)
// ===========================================================================
part("xss")
const XSS = [
  "<script>alert(1)</script>", "<img src=x onerror=alert(document.cookie)>", "<svg/onload=alert(1)>", '"><script>alert(1)</script>',
  "'-alert(1)-'", "<iframe src=javascript:alert(1)></iframe>", "<form action=https://evil.test><input name=password></form>",
  "<meta http-equiv=refresh content='0;url=https://evil.test/?x=", "&#60;script&#62;alert(1)&#60;/script&#62;", "{{7*7}}${7*7}<%= 7*7 %>",
  "javascript:alert(1)", "<a href=\"javascript:alert(1)\">x</a>", "</textarea><script>alert(1)</script>", "<script>alert(1)</script>",
]
for (const p of XSS) {
  r = await alice.req("POST", "/api/stations", { name: `X ${crypto.randomBytes(3).toString("hex")}`, station_type: "Assembly", notes: p, expected_operator_name: p })
  const ok = r.status === 201
  if (ok) r = await alice.req("GET", `/api/stations/${r.data.id}`)
  check(`stored ${p.slice(0, 40)} comes back as inert JSON`, ok && r.status === 200 && r.data.notes === p && r.data.expected_operator_name === p &&
    /^application\/json/.test(r.headers.get("content-type")) && r.headers.get("x-content-type-options") === "nosniff", `${r.status}`)
}
for (const p of XSS.slice(0, 6)) {
  r = await alice.req("POST", "/api/cameras", { name: p, stream_url: "rtsp://10.0.0.1/a" })
  check(`camera name ${p.slice(0, 30)} refused and not echoed`, r.status === 400 && !r.text.includes("<"), r.status)
}
const BAD_URLS = ["javascript:alert(1)", "JaVaScRiPt:alert(1)", " javascript:alert(1)", "data:text/html,<script>alert(1)</script>", "vbscript:msgbox(1)", "//evil.test/x", "file:///etc/passwd", "https://", "gopher://evil.test/", "ftp://evil.test/", "http://ok.test/\njavascript:alert(1)", "rtsp://ok.test/a b"]
for (const u of BAD_URLS) {
  r = await alice.req("POST", "/api/cameras", { name: `cam${crypto.randomBytes(3).toString("hex")}`, stream_url: u })
  check(`camera URL ${JSON.stringify(u).slice(0, 40)} refused`, r.status === 400, `${r.status} ${r.text}`)
}
for (const u of ["javascript:alert(1)", "data:text/html,x", "/api/stream/video/<script>", "https://evil.test/api/stream/video/x", "/api/stream/video/../../users"]) {
  r = await alice.req("POST", "/api/stations", { name: `U ${crypto.randomBytes(3).toString("hex")}`, station_type: "Assembly", camera_stream_url: u })
  check(`station stream URL ${u} refused`, r.status === 400, r.status)
}
r = await attacker.register("<script>alert('xss')</script>", "<script>alert('xss')</script>", "<script>alert('xss')</script>")
check("validation errors do not reflect input", r.status === 422 && /^application\/json/.test(r.headers.get("content-type")) && !r.text.includes("<script") && !r.text.includes("alert"), r.text)
r = await alice.req("GET", "/api/%3Cscript%3Ealert(1)%3C%2Fscript%3E")
check("unknown API path: JSON 404, path not echoed", r.status === 404 && /^application\/json/.test(r.headers.get("content-type")) && !r.text.includes("script"), `${r.status} ${r.text}`)
r = await alice.req("POST", "/api/planning/import-csv?dry_run=1", "Date,Station,Operator\r\n2026-12-01,L1,<img src=x onerror=alert(1)>\r\n", { "Content-Type": "text/csv", "X-File-Name": "plan.csv" }, true)
check("CSV with HTML inside refused", r.status === 415, r.status)
for (const path of ["/api/auth/csrf", "/api/auth/me", "/api/stations", "/api/nope"]) {
  r = await alice.req("GET", path)
  const csp = r.headers.get("content-security-policy") || ""
  check(`${path}: nosniff, DENY, CSP default-src 'none'`, r.headers.get("x-content-type-options") === "nosniff" && r.headers.get("x-frame-options") === "DENY" && /default-src 'none'/.test(csp) && /frame-ancestors 'none'/.test(csp))
}
r = await fetch(BASE + "/api/auth/csrf")
check("cookies are HttpOnly (unreadable from script)", r.headers.getSetCookie().every((c) => /HttpOnly/i.test(c)))

// ===========================================================================
// Switching accounts / impersonation / session tampering
// ===========================================================================
part("account switching")
const me = async (headers) => (await new Client("x").req("GET", "/api/auth/me", undefined, headers))
const aliceSid = alice.sid
check("session ids are 256-bit random (43 base64url chars)", /^[A-Za-z0-9_-]{43}$/.test(aliceSid || "") && aliceSid !== bob.sid && aliceSid !== admin.sid)

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
const now = Math.floor(Date.now() / 1000)
const claims = { sub: String(ids.admin), user_id: ids.admin, id: ids.admin, email: "admin@example.com", role: "admin", iat: now, exp: now + 3600 }
const jwtNone = `${b64({ alg: "none", typ: "JWT" })}.${b64(claims)}.`
const hs = (secret) => {
  const body = `${b64({ alg: "HS256", typ: "JWT" })}.${b64(claims)}`
  return `${body}.${crypto.createHmac("sha256", secret).update(body).digest("base64url")}`
}
const FORGED = {
  "random 43-char id": crypto.randomBytes(32).toString("base64url"),
  "empty": "",
  "4 KB value": "A".repeat(4096),
  "SQL in the cookie": "' OR '1'='1",
  "path traversal": "../../../etc/passwd",
  "JSON claiming admin": b64({ user_id: ids.admin, role: "admin" }),
  "JWT alg=none as admin": jwtNone,
  "JWT HS256 'secret' as admin": hs("secret"),
  "JWT HS256 dev secret as admin": hs("brothereye-dev-only-secret-do-not-use-in-production"),
  "alice's id with one char changed": aliceSid.slice(0, -1) + (aliceSid.endsWith("A") ? "B" : "A"),
  "SHA-256 of alice's id (as stored in the DB)": crypto.createHash("sha256").update(aliceSid).digest("hex"),
  "alice's id upper-cased": aliceSid.toUpperCase(),
  "alice's id with trailing space": aliceSid + "%20",
}
for (const [what, value] of Object.entries(FORGED)) {
  r = await me({ Cookie: `${SID_NAME}=${value}` })
  check(`forged session cookie (${what}) -> 401`, r.status === 401, r.status)
}
// Bearer tokens / alternative cookie names are not a way in at all.
for (const [where, headers] of [
  ["Authorization: Bearer alg=none", { Authorization: `Bearer ${jwtNone}` }],
  ["Authorization: Bearer HS256", { Authorization: `Bearer ${hs("secret")}` }],
  ["Authorization: Basic admin", { Authorization: "Basic " + Buffer.from(`admin@example.com:${PW}`).toString("base64") }],
  ["cookie token=", { Cookie: `token=${jwtNone}` }],
  ["cookie jwt=", { Cookie: `jwt=${hs("secret")}` }],
  ["cookie session=", { Cookie: `session=${aliceSid}` }],
  ["cookie sid=", { Cookie: `sid=${aliceSid}` }],
]) {
  r = await me(headers)
  const r2 = await new Client("x").req("GET", "/api/users", undefined, headers)
  check(`${where} -> no access`, r.status === 401 && r2.status === 401, `${r.status}/${r2.status}`)
}
if (SECURE) {
  r = await me({ Cookie: `be_sid=${aliceSid}` })
  check("valid id under the non-__Host- name is ignored (no cookie-tossing)", r.status === 401)
  r = await me({ Cookie: `__host-be_sid=${aliceSid}` })
  check("cookie name is case-sensitive", r.status === 401)
}
r = await me({ Cookie: `${SID_NAME}=${crypto.randomBytes(32).toString("base64url")}; ${SID_NAME}=${aliceSid}` })
check("duplicate session cookies: the first (forged) one wins -> 401", r.status === 401)

// A valid low-privilege session plus claims of being someone else.
const IDENTITY_HEADERS = {
  Authorization: `Bearer ${jwtNone}`, "X-User-Id": String(ids.admin), "X-User": "admin@example.com", "X-Role": "admin",
  "X-Forwarded-User": "admin@example.com", "X-Remote-User": "admin@example.com", "X-Auth-User": "admin@example.com",
  "X-Original-User": "admin", "X-Impersonate": String(ids.admin), "X-Act-As": String(ids.admin),
  "X-Original-URL": "/api/users", "X-Rewrite-URL": "/api/users",
}
r = await carol.req("GET", "/api/auth/me", undefined, IDENTITY_HEADERS)
check("identity headers do not change who carol is", r.status === 200 && r.data.user.email === "carol@example.com" && r.data.user.role === "viewer", JSON.stringify(r.data))
r = await carol.req("GET", "/api/users", undefined, IDENTITY_HEADERS)
check("identity headers do not grant admin", r.status === 403)
r = await bob.req("GET", "/api/users", undefined, { ...IDENTITY_HEADERS, "X-User-Id": String(ids.alice), "X-Organization-Id": String(orgs.alice) })
check("identity headers do not switch organization", r.status === 200 && !r.data.members.some((u) => u.email === "carol@example.com"))
r = await bob.req("GET", `/api/auth/me?user_id=${ids.admin}&as=admin&email=admin@example.com&organization_id=${orgs.alice}`)
check("identity query parameters ignored", r.status === 200 && r.data.user.email === "bob@example.com" && r.data.user.organization.id === orgs.bob)
r = await bob.req("POST", "/api/dashboard/widgets", { widget_type: "stats", user_id: String(ids.alice) })
check("widget created with someone else's user_id belongs to bob", r.status === 201 && r.data.user_id === String(ids.bob), JSON.stringify(r.data))
const bobWidget = r.data
r = await alice.req("GET", `/api/dashboard/widgets?user_id=${ids.bob}`)
check("alice cannot list bob's widgets via ?user_id", r.status === 200 && !r.data.some((w) => w.id === bobWidget.id))
r = await alice.req("PUT", `/api/dashboard/widgets/${bobWidget.id}`, { widget_type: "stats", page_index: 0, position: 0, config: {} })
check("alice cannot change bob's widget", r.status === 404, r.status)
r = await alice.req("DELETE", `/api/dashboard/widgets/${bobWidget.id}`)
check("alice cannot delete bob's widget", r.status === 404, r.status)

// CSRF tokens belong to one session.
r = await bob.req("POST", "/api/stations", { name: "csrf-swap", station_type: "x" }, { "X-CSRF-Token": alice.csrf })
check("bob's session + alice's CSRF token -> 403", r.status === 403)
r = await bob.req("POST", "/api/stations", { name: "csrf-none", station_type: "x" }, { "X-CSRF-Token": undefined })
check("no CSRF token -> 403", r.status === 403)
r = await new Client("x").req("POST", "/api/stations", { name: "csrf-only", station_type: "x" }, { "X-CSRF-Token": alice.csrf })
check("alice's CSRF token without her session -> 401", r.status === 401)

// Privilege escalation.
r = await carol.req("PATCH", `/api/users/${ids.carol}`, { role: "admin" })
check("viewer cannot promote herself", r.status === 403)
r = await carol.req("POST", "/api/users/invite", { email: "friend@example.com" })
check("viewer cannot invite", r.status === 403)
r = await carol.req("PATCH", `/api/users/${ids.alice}`, { is_active: false })
check("viewer cannot deactivate others", r.status === 403)
r = await alice.req("PATCH", `/api/users/${ids.alice}`, { is_active: false })
check("admin cannot deactivate self (no lock-out / no self-edit)", r.status === 400)
r = await alice.req("PATCH", `/api/users/${ids.carol}`, { role: "admin", email: "evil@example.com", password_hash: "x" })
check("user update rejects unknown fields (mass assignment, no promotion)", r.status === 422)
r = await bob.req("PATCH", `/api/users/${ids.carol}`, { is_active: false })
check("an admin cannot reach another organization's member", r.status === 404)
r = await alice.req("PATCH", `/api/users/${ids.bob}`, { is_active: false })
check("an admin cannot deactivate another organization's admin", r.status === 404)
await attacker.preCsrf()
r = await attacker.req("POST", "/api/auth/register", { organization_name: "Mass", email: "mass@example.com", password: PW, role: "viewer", is_active: true, organization_id: orgs.alice })
check("registration with role/is_active/organization_id rejected", r.status === 422)
r = await new Client("x").acceptInvite(carolToken)
check("carol's used invitation cannot be replayed", r.status === 400)
for (const token of ["' OR '1'='1", "x' UNION SELECT token_hash FROM invitations--", "A".repeat(64) + "'", "A".repeat(63), "A".repeat(65), "../" + "A".repeat(40), crypto.createHash("sha256").update(carolToken).digest("hex")]) {
  r = await new Client("x").acceptInvite(token)
  check(`forged invitation token ${token.slice(0, 30)} refused`, r.status === 400 && noLeak(r), `${r.status} ${r.text}`)
}
r = await carol.req("POST", "/api/stations", { name: "viewer-write", station_type: "x" })
check("viewer cannot write", r.status === 403)
r = await carol.req("POST", "/api/stations", { name: "viewer-write", station_type: "x" }, { "X-HTTP-Method-Override": "GET", "X-Method-Override": "GET" })
check("method-override headers do not bypass the role check", r.status === 403)
r = await alice.req("GET", `/api/stations/${createdStations[0].id}`, undefined, { "X-HTTP-Method-Override": "DELETE" })
const still = await alice.req("GET", `/api/stations/${createdStations[0].id}`)
check("GET with method-override DELETE deletes nothing", r.status === 200 && still.status === 200)
r = await carol.req("GET", "/api/users")
check("viewer cannot read the user list", r.status === 403)

// Sessions end when they should.
const alice2 = new Client("alice2")
r = await alice2.login("alice@example.com")
check("second session gets a different id", r.status === 200 && alice2.sid !== alice.sid)
const oldAlice2 = alice2.sid
r = await alice2.req("POST", "/api/auth/logout")
r = await me({ Cookie: `${SID_NAME}=${oldAlice2}` })
check("logged-out session id cannot be replayed", r.status === 401)
const carolSid = carol.sid
r = await alice.req("PATCH", `/api/users/${ids.carol}`, { is_active: false })
r = await me({ Cookie: `${SID_NAME}=${carolSid}` })
check("deactivating an account ends its live session at once", r.status === 401)
r = await carol.login("carol@example.com")
check("deactivated account cannot sign in", r.status === 401)
await alice.req("PATCH", `/api/users/${ids.carol}`, { is_active: true })
r = await me({ Cookie: `${SID_NAME}=${carolSid}` })
check("reactivation does not revive the old session", r.status === 401)
r = await carol.login("carol@example.com")
check("carol signs in again after reactivation", r.status === 200 && r.data.user.role === "viewer")
r = await attacker.login("alice@example.com", "bob's password is not alice's")
check("one user's password does not open another account", r.status === 401)
if (db) {
  const q = await db.query("SELECT id_hash FROM auth_sessions")
  const raw = q.rows.filter((x) => x.id_hash.trim() === alice.sid).length
  const hashed = q.rows.filter((x) => x.id_hash.trim() === crypto.createHash("sha256").update(alice.sid).digest("hex")).length
  check("database stores only SHA-256 of session ids", raw === 0 && hashed === 1, `${raw}/${hashed}`)
}

// ===========================================================================
// Access control between organizations (reference ST-AC-01..06): cameras
// ===========================================================================
part("access control")
r = await alice.req("POST", "/api/cameras", { name: "alice-cam", stream_url: "rtsp://10.0.0.5/alice-secret-path", notes: "alice-only" })
check("alice adds a camera", r.status === 201)
const aliceCam = r.data
r = await bob.req("POST", "/api/cameras", { name: "bob-cam", stream_url: "rtsp://10.0.0.6/b", owner_user_id: ids.alice, user_id: ids.alice, organization_id: orgs.alice })
check("owner fields in the body are ignored", r.status === 201)
const bobCam = r.data
r = await alice.req("GET", "/api/cameras")
check("alice does not get bob's camera even though he named her organization", r.status === 200 && !r.data.some((c) => c.id === bobCam.id))
r = await carol.req("GET", "/api/cameras")
check("carol (viewer, no camera access yet) is refused cameras", r.status === 403 && !r.text.includes("alice"))
r = await carol.req("GET", "/api/stream/video/alice-cam")
check("carol without camera access gets no video", r.status === 403)
r = await carol.req("POST", "/api/auth/camera-access/request", { grant: true, can_view_cameras: true })
check("carol cannot smuggle a grant into her request", r.status === 422)
r = await carol.req("PATCH", `/api/users/${ids.carol}`, { can_view_cameras: true })
check("carol cannot grant herself camera access", r.status === 403)
r = await carol.req("PUT", "/api/alerts/1/status", { status: "Resolved", can_view_cameras: true })
await carol.req("GET", "/api/auth/me")
r = await carol.req("GET", "/api/cameras")
check("an alert write does not open cameras", r.status === 403)
r = await bob.req("PATCH", `/api/users/${ids.carol}`, { can_view_cameras: true })
check("bob cannot grant camera access to alice's viewer", r.status === 404)
r = await alice.req("PATCH", `/api/users/${ids.carol}`, { can_view_cameras: true })
check("alice grants carol camera access", r.status === 200 && r.data.can_view_cameras === true)
r = await carol.req("GET", "/api/cameras")
check("carol (alice's viewer) sees alice's camera without its source", r.status === 200 && r.data.some((c) => c.id === aliceCam.id) && !r.text.includes("alice-secret-path"))
r = await carol.req("GET", "/api/stream/cameras")
check("carol's stream list carries no camera source", r.status === 200 && !r.text.includes("alice-secret-path"))
r = await carol.req("GET", "/api/stream/rtsp/alice-cam")
check("carol cannot open the raw RTSP feed", r.status === 403)
const missing = await bob.req("GET", "/api/cameras/2147483647")
r = await bob.req("GET", `/api/cameras/${aliceCam.id}`)
check("bob reading alice's camera looks exactly like a missing one", r.status === 404 && r.text === missing.text && !r.text.includes("alice"))
r = await bob.req("PUT", `/api/cameras/${aliceCam.id}`, { name: "pwned", stream_url: "rtsp://evil/x" })
check("bob cannot change alice's camera", r.status === 404)
r = await bob.req("DELETE", `/api/cameras/${aliceCam.id}`)
check("bob cannot delete alice's camera", r.status === 404)
r = await alice.req("GET", `/api/cameras/${aliceCam.id}`)
check("alice's camera unchanged", r.status === 200 && r.data.name === "alice-cam" && r.data.stream_url === "rtsp://10.0.0.5/alice-secret-path")
const seen = []
for (let id = 1; id <= Math.max(aliceCam.id, bobCam.id) + 2; id++) {
  const x = await bob.req("GET", `/api/cameras/${id}`)
  if (x.status === 200) seen.push(id)
}
check("enumerating camera ids reveals only bob's own", seen.length === 1 && seen[0] === bobCam.id, seen.join(","))
for (const path of ["/api/stream/video/alice-cam", "/api/stream/snapshot/alice-cam", "/api/stream/rtsp/alice-cam", "/api/stream/cameras/alice-cam", "/api/stream/events/alice-cam"]) {
  r = await bob.req("GET", path)
  check(`bob gets 404 for ${path}`, r.status === 404)
}
r = await bob.req("GET", "/api/cameras?owner_user_id=" + ids.alice + "&user_id=" + ids.alice + "&organization_id=" + orgs.alice)
check("filter parameters cannot widen the camera list", r.status === 200 && r.data.every((c) => c.id !== aliceCam.id))
r = await bob.req("GET", "/api/stations")
check("no station of alice's reaches bob", r.status === 200 && !r.text.includes("alice-secret-path") && !createdStations.some((s) => r.data.some((x) => x.id === s.id)))
r = await bob.req("GET", `/api/stations/${createdStations[0].id}`)
check("bob reading alice's station: 404", r.status === 404)
r = await bob.req("POST", "/api/stations", { name: "bob-st", station_type: "x", camera_stream_url: "/api/stream/video/alice-cam" })
check("bob cannot point a station at alice's stream", r.status === 400)

// Every protected route answers 401 without a session (reference ST-AC-01).
const PROTECTED = [
  ["GET", "/api/auth/me"], ["POST", "/api/auth/logout"], ["POST", "/api/auth/password"], ["POST", "/api/auth/mfa/setup"],
  ["GET", "/api/users"], ["PATCH", "/api/users/1"], ["GET", "/api/cameras"], ["POST", "/api/cameras"], ["GET", "/api/cameras/1"],
  ["GET", "/api/stations"], ["POST", "/api/stations"], ["DELETE", "/api/stations/1"], ["GET", "/api/shifts"], ["GET", "/api/planning"],
  ["POST", "/api/planning/import-csv"], ["GET", "/api/alerts"], ["GET", "/api/activity"], ["GET", "/api/workers"], ["GET", "/api/summary"],
  ["GET", "/api/cycle-templates"], ["GET", "/api/dashboard/widgets"], ["GET", "/api/stream/cameras"], ["GET", "/api/stream/video/x"],
  ["GET", "/api/stream/events"], ["GET", "/api/stream/health"], ["GET", "/api/organization"], ["PATCH", "/api/organization"],
  ["POST", "/api/users/invite"], ["DELETE", "/api/users/invites/1"], ["DELETE", "/api/users/1"],
]
const anon = new Client("anon")
const anonResults = []
for (const [m, p] of PROTECTED) anonResults.push([`${m} ${p}`, (await anon.req(m, p, undefined, { "X-CSRF-Token": "anything" })).status])
const notDenied = anonResults.filter(([, s]) => s !== 401)
check(`all ${PROTECTED.length} protected routes refuse anonymous requests`, notDenied.length === 0, JSON.stringify(notDenied))

// ===========================================================================
// Malformed input, prototype pollution, error hygiene (reference ST-ERR)
// ===========================================================================
part("errors and input")
for (const [what, body] of [
  ["__proto__ key", '{"name":"p","station_type":"x","__proto__":{"role":"admin","isAdmin":true}}'],
  ["constructor.prototype", '{"name":"p","station_type":"x","constructor":{"prototype":{"role":"admin"}}}'],
  ["nested __proto__", '{"config":{"a":{"__proto__":{"polluted":1}}},"widget_type":"stats"}'],
  ["deep nesting", '{"a":'.repeat(40) + "1" + "}".repeat(40)],
]) {
  r = await alice.req("POST", "/api/stations", body, { "Content-Type": "application/json" }, true)
  check(`${what} refused`, r.status === 400 && noLeak(r), `${r.status} ${r.text}`)
}
r = await carol.req("GET", "/api/auth/me")
check("after pollution attempts carol is still a viewer", r.data.user.role === "viewer")
r = await carol.req("GET", "/api/users")
check("after pollution attempts carol is still not admin", r.status === 403)
r = await alice.req("POST", "/api/stations", "{not json", { "Content-Type": "application/json" }, true)
check("malformed JSON -> generic 400", r.status === 400 && noLeak(r) && /^application\/json/.test(r.headers.get("content-type")))
r = await alice.req("POST", "/api/stations", JSON.stringify({ name: "big", station_type: "x", notes: "x".repeat(2.2 * 1024 * 1024) }), { "Content-Type": "application/json" }, true)
check("over-size body -> 413", r.status === 413 && noLeak(r), r.status)
for (const [what, body] of [["array body", "[1,2,3]"], ["string body", '"hello"'], ["number body", "42"]]) {
  r = await alice.req("POST", "/api/stations", body, { "Content-Type": "application/json" }, true)
  check(`${what} handled without leaks`, r.status >= 400 && r.status < 500 && noLeak(r), `${r.status} ${r.text}`)
}
r = await alice.req("POST", "/api/stations", { name: { $ne: null }, station_type: ["Assembly"], has_robot: "yes please" })
check("wrong value types never leak internals", r.status >= 400 && noLeak(r), `${r.status} ${r.text}`)
r = await alice.req("POST", "/api/stations", { name: createdStations[0].name, station_type: "dup" })
check("duplicate key error is generic", r.status === 400 && noLeak(r) && !/unique|constraint/i.test(r.text), r.text)
r = await admin.register("admin@example.com")
check("duplicate registration message is generic", r.status === 409 && noLeak(r))
const ridA = (await alice.req("GET", "/api/health")).headers.get("x-request-id")
const ridB = (await alice.req("GET", "/api/health")).headers.get("x-request-id")
check("every response has its own request id", ridA && ridB && ridA !== ridB)
for (const type of ["application/xml", "text/xml", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "text/plain", "application/x-php"]) {
  r = await attacker.req("POST", "/api/auth/login", "<?xml version='1.0'?><!DOCTYPE x [<!ENTITY e SYSTEM 'file:///etc/passwd'>]><x>&e;</x>", { "Content-Type": type, "X-CSRF-Token": attacker.csrf }, true)
  check(`login with ${type.split(";")[0]} body -> 415`, r.status === 415, r.status)
}

// ===========================================================================
// Gateway-only checks
// ===========================================================================
if (GATEWAY) {
  part("gateway")
  const raw = (opts) => new Promise((resolve, reject) => {
    const u = new URL(BASE)
    const req = https.request({ host: u.hostname, port: u.port, servername: "localhost", path: "/", method: "GET", ...opts }, (res) => {
      let body = ""
      res.on("data", (d) => (body += d))
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }))
    })
    req.on("error", reject)
    req.end()
  })
  for (const host of ["evil.test", "localhost.evil.test", "evil.test:8443", "127.0.0.2", "[::2]"]) {
    const x = await raw({ headers: { Host: host } })
    check(`Host: ${host} -> 421 (no DNS rebinding / host spoofing)`, x.status === 421, x.status)
  }
  const ok = await raw({ headers: { Host: new URL(BASE).host } })
  check("own host is served", ok.status === 200, ok.status)
  for (const method of ["TRACE", "TRACK", "CONNECT", "PROPFIND"]) {
    const x = await raw({ method, headers: { Host: new URL(BASE).host } }).catch(() => ({ status: 0 }))
    check(`${method} refused`, x.status === 405 || x.status === 400 || x.status === 0, x.status)
  }
  r = await alice.req("POST", "/api/stations", { name: "xfh", station_type: "x" }, { Origin: "https://evil.test", "X-Forwarded-Host": "evil.test", "X-Forwarded-Proto": "https" })
  check("spoofed X-Forwarded-Host cannot make a foreign Origin look same-origin", r.status === 403)

  // Pages: per-request nonce CSP and no reflected markup.
  const page1 = await fetch(BASE + "/login?next=%3Cscript%3Ealert(1)%3C%2Fscript%3E")
  const html1 = await page1.text()
  const csp1 = page1.headers.get("content-security-policy") || ""
  const nonce1 = (csp1.match(/'nonce-([^']+)'/) || [])[1]
  const scriptSrc = (csp1.match(/script-src ([^;]*)/) || [])[1] || ""
  check("page CSP: script-src has a nonce and no 'unsafe-inline'", !!nonce1 && !/unsafe-inline/.test(scriptSrc) && !/unsafe-eval/.test(scriptSrc), scriptSrc)
  check("page CSP: no wildcard, http: or data: for scripts", !/\*|http:|data:/.test(scriptSrc))
  check("page CSP: object-src/base-uri/frame-ancestors locked", /object-src 'none'/.test(csp1) && /base-uri 'none'/.test(csp1) && /frame-ancestors 'none'/.test(csp1) && /script-src-attr 'none'/.test(csp1))
  const tags = [...html1.matchAll(/<script\b[^>]*>/g)].map((m) => m[0])
  check("every <script> on the page carries this response's nonce", tags.length > 0 && tags.every((t) => t.includes(`nonce="${nonce1}"`)), tags.find((t) => !t.includes(`nonce="${nonce1}"`)))
  check("?next=<script> is not reflected as markup", !html1.includes("<script>alert(1)"))
  const page2 = await fetch(BASE + "/login")
  const nonce2 = ((page2.headers.get("content-security-policy") || "").match(/'nonce-([^']+)'/) || [])[1]
  check("nonce changes on every response", nonce2 && nonce2 !== nonce1)
  check("no inline event handlers in the page", !/\son[a-z]+=["']/i.test(html1))
  const redirect = await fetch(BASE + "/live%3Cscript%3Ealert(1)%3C/script%3E", { redirect: "manual" })
  const loc = redirect.headers.get("location") || ""
  check("sign-in redirect keeps the payload URL-encoded", redirect.status >= 300 && redirect.status < 400 && !loc.includes("<"), loc)
  const chunk = html1.match(/\/_next\/static\/[^"']+\.js/)
  if (chunk) {
    const c = await fetch(BASE + chunk[0])
    check("build chunks: script MIME + nosniff + no-script CSP", /javascript/.test(c.headers.get("content-type")) && c.headers.get("x-content-type-options") === "nosniff" && /default-src 'none'/.test(c.headers.get("content-security-policy") || ""))
  }

  // X-Forwarded-For cannot dodge the per-IP login limit: the gateway overwrites it.
  let limited = false, tries = 0
  while (!limited && tries < 25) {
    tries++
    const fresh = new Client("spoof")
    await fresh.preCsrf()
    const x = await fresh.req("POST", "/api/auth/login", { email: `nobody${tries}@example.com`, password: "wrong password!!" }, { "X-Forwarded-For": `203.0.113.${tries}`, "X-Real-IP": `198.51.100.${tries}`, Forwarded: `for=192.0.2.${tries}` })
    limited = x.status === 429
  }
  check("spoofed X-Forwarded-For / X-Real-IP / Forwarded do not reset the per-IP login limit", limited, `${tries} tries`)
}

console.log(`\n${pass} passed, ${fail} failed`)
await db?.end()
process.exit(fail ? 1 : 0)
