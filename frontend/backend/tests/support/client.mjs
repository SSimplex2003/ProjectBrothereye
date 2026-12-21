// tests/support/client.mjs - a browser-like API client for tests: keeps the
// cookies, sends the CSRF token and the Origin header the way the dashboard does.

export const PASSWORD = "Correct-Horse-Battery-9"

export class Client {
  constructor(base) {
    this.base = base
    this.jar = {}
    this.csrf = null
    this.user = null
  }

  cookieHeader() {
    return Object.entries(this.jar)
      .map(([k, v]) => `${k}=${v}`)
      .join("; ")
  }

  store(res) {
    for (const c of res.headers.getSetCookie?.() || []) {
      const [kv] = c.split(";")
      const i = kv.indexOf("=")
      const k = kv.slice(0, i)
      const v = kv.slice(i + 1)
      if (v === "" || /Max-Age=0/i.test(c)) delete this.jar[k]
      else this.jar[k] = v
    }
  }

  /** req(method, path, body?, { headers, raw, stream }) -> { status, data, text, headers } */
  async req(method, path, body, { headers = {}, raw = false, stream = false } = {}) {
    const h = { Cookie: this.cookieHeader(), ...headers }
    if (method !== "GET" && method !== "HEAD") {
      h.Origin ??= this.base
      if (this.csrf && !("X-CSRF-Token" in headers)) h["X-CSRF-Token"] = this.csrf
    }
    let payload
    if (body !== undefined) {
      if (raw) payload = body
      else {
        payload = JSON.stringify(body)
        h["Content-Type"] ??= "application/json"
      }
    }
    const ctl = new AbortController()
    const res = await fetch(this.base + path, { method, headers: h, body: payload, redirect: "manual", signal: ctl.signal })
    this.store(res)
    if (stream) {
      const reader = res.body?.getReader()
      const first = reader ? await reader.read().catch(() => ({})) : {}
      ctl.abort()
      return { status: res.status, headers: res.headers, first: first.value }
    }
    const text = await res.text()
    let data = null
    try {
      data = JSON.parse(text)
    } catch {
      data = text
    }
    return { status: res.status, data, text, headers: res.headers }
  }

  async preCsrf() {
    const r = await this.req("GET", "/api/auth/csrf")
    this.csrf = r.data.csrf_token
    return r
  }

  async register(organization_name, email, password = PASSWORD) {
    await this.preCsrf()
    const r = await this.req("POST", "/api/auth/register", { organization_name, email, password })
    if (r.status === 201) {
      this.csrf = r.data.csrf_token
      this.user = r.data.user
    }
    return r
  }

  async login(email, password = PASSWORD, account_type) {
    await this.preCsrf()
    const r = await this.req("POST", "/api/auth/login", { email, password, ...(account_type ? { account_type } : {}) })
    if (r.status === 200) {
      this.csrf = r.data.csrf_token
      this.user = r.data.user
    }
    return r
  }

  /** Invite `email` as this admin and accept it with a new client. */
  async inviteViewer(email, password = PASSWORD) {
    const r = await this.req("POST", "/api/users/invite", { email })
    const token = String(r.data?.invite_url || "").split("#token=")[1]
    const viewer = new Client(this.base)
    await viewer.preCsrf()
    const a = await viewer.req("POST", "/api/auth/invite/accept", { token, password })
    if (a.status === 201) {
      viewer.csrf = a.data.csrf_token
      viewer.user = a.data.user
    }
    return viewer
  }
}
