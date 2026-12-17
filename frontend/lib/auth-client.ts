// lib/auth-client.ts - browser-side session handling.
//
// The session lives in an HttpOnly cookie that JavaScript cannot read. What the
// browser keeps is the per-session CSRF token, held in memory only (never in
// localStorage), and sent as X-CSRF-Token on every state-changing request.

// The API is served by the same HTTPS gateway as the pages (/api/*), so every
// call is same-origin: no CORS, no second port, nothing else exposed.
export const API_BASE = ""

export type Role = "admin" | "operator" | "viewer"

export interface SessionUser {
  id: number
  email: string
  role: Role
  mfa_enabled: boolean
}

export interface AuthConfig {
  registration_open: boolean
  first_user: boolean
  approval_required?: boolean
  password_min_length: number
  password_max_length: number
}

export class ApiError extends Error {
  status: number
  retryAfter: number | null
  fieldErrors: { field: string | null; message: string }[]
  constructor(status: number, message: string, retryAfter: number | null = null, fieldErrors: ApiError["fieldErrors"] = []) {
    super(message)
    this.status = status
    this.retryAfter = retryAfter
    this.fieldErrors = fieldErrors
  }
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"])
// Pages anyone may open: the landing page (exactly "/"), sign-in and the cookie policy.
export const PUBLIC_PATHS = ["/login", "/cookies"]

export function isPublicPath(pathname: string) {
  return pathname === "/" || PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`))
}

let csrfToken: string | null = null
let mePromise: Promise<{ user: SessionUser; csrf_token: string } | null> | null = null

export function setCsrfToken(token: string | null) {
  csrfToken = token
}

function redirectToLogin() {
  if (typeof window === "undefined") return
  const { pathname, search } = window.location
  if (isPublicPath(pathname)) return
  const next = encodeURIComponent(pathname + search)
  window.location.assign(`/login?next=${next}`)
}

/** Current session, or null when signed out. Concurrent callers share one request. */
export function fetchMe(force = false) {
  if (!mePromise || force) {
    mePromise = fetch(`${API_BASE}/api/auth/me`, { credentials: "include", cache: "no-store" })
      .then(async (res) => {
        if (!res.ok) {
          setCsrfToken(null)
          return null
        }
        const data = (await res.json()) as { user: SessionUser; csrf_token: string }
        setCsrfToken(data.csrf_token)
        return data
      })
      .catch(() => null)
      .finally(() => {
        // Let later calls re-check the session instead of caching forever.
        setTimeout(() => (mePromise = null), 0)
      })
  }
  return mePromise
}

async function ensureCsrfToken() {
  if (csrfToken) return csrfToken
  await fetchMe()
  return csrfToken
}

/**
 * fetch() for every API call in the app. Sends the session cookie, adds the
 * CSRF header to writes, retries once after a stale CSRF token, and sends the
 * user to /login when the session has expired.
 * All URLs are same-origin ("/api/..."): the gateway relays them to the API.
 */
export async function apiFetch(input: string, init: RequestInit = {}, retried = false): Promise<Response> {
  const method = (init.method ?? "GET").toUpperCase()
  const headers = new Headers(init.headers)
  if (!SAFE_METHODS.has(method)) {
    const token = await ensureCsrfToken()
    if (token) headers.set("X-CSRF-Token", token)
  }
  const res = await fetch(input, { ...init, headers, credentials: "include" })

  if (res.status === 401) {
    setCsrfToken(null)
    redirectToLogin()
  } else if (res.status === 403 && !retried && !SAFE_METHODS.has(method)) {
    const body = await res.clone().json().catch(() => null)
    if (body?.error === "Invalid CSRF token") {
      setCsrfToken(null)
      await fetchMe(true)
      return apiFetch(input, init, true)
    }
  }
  return res
}

async function toApiError(res: Response): Promise<ApiError> {
  const body = await res.json().catch(() => ({}))
  const retry = Number(res.headers.get("Retry-After")) || null
  let message: string = body?.error || `Request failed (${res.status})`
  if (res.status === 429 && retry) {
    const minutes = Math.ceil(retry / 60)
    message = `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`
  }
  return new ApiError(res.status, message, retry, body?.errors ?? [])
}

// ---------------------------------------------------------------------------
// Pre-session (login / register): double-submit CSRF token from /api/auth/csrf
// ---------------------------------------------------------------------------
async function preSessionPost(path: string, body: unknown) {
  const csrf = await fetch(`${API_BASE}/api/auth/csrf`, { credentials: "include", cache: "no-store" })
  if (!csrf.ok) throw await toApiError(csrf)
  const { csrf_token } = await csrf.json()
  const res = await fetch(`${API_BASE}${path}`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf_token },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw await toApiError(res)
  return res
}

export async function getAuthConfig(): Promise<AuthConfig> {
  const res = await fetch(`${API_BASE}/api/auth/config`, { credentials: "include", cache: "no-store" })
  if (!res.ok) throw await toApiError(res)
  return res.json()
}

export async function login(email: string, password: string, totpCode?: string): Promise<SessionUser> {
  const res = await preSessionPost("/api/auth/login", { email, password, ...(totpCode ? { totp_code: totpCode } : {}) })
  const data = (await res.json()) as { user: SessionUser; csrf_token: string }
  setCsrfToken(data.csrf_token)
  return data.user
}

export async function register(
  email: string,
  password: string,
): Promise<{ email: string; role: Role; pending_approval?: boolean }> {
  const res = await preSessionPost("/api/auth/register", { email, password })
  return res.json()
}

// ---------------------------------------------------------------------------
// Signed-in actions
// ---------------------------------------------------------------------------
async function sessionPost(path: string, body?: unknown) {
  const res = await apiFetch(`${API_BASE}${path}`, {
    method: "POST",
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!res.ok) throw await toApiError(res)
  return res
}

export async function logout(everywhere = false) {
  try {
    await sessionPost(everywhere ? "/api/auth/logout-all" : "/api/auth/logout")
  } finally {
    setCsrfToken(null)
  }
}

export async function changePassword(currentPassword: string, newPassword: string) {
  await sessionPost("/api/auth/password", { current_password: currentPassword, new_password: newPassword })
}

export async function startMfaSetup(): Promise<{ secret: string; otpauth_uri: string }> {
  return (await sessionPost("/api/auth/mfa/setup")).json()
}

export async function enableMfa(code: string) {
  await sessionPost("/api/auth/mfa/enable", { code })
}

export async function disableMfa(code: string) {
  await sessionPost("/api/auth/mfa/disable", { code })
}

// ---------------------------------------------------------------------------
// Admin: user management
// ---------------------------------------------------------------------------
export interface ManagedUser {
  id: number
  email: string
  role: Role
  is_active: boolean
  mfa_enabled: boolean
  created_at: string
  last_login_at: string | null
}

export async function listUsers(): Promise<ManagedUser[]> {
  const res = await apiFetch(`${API_BASE}/api/users`)
  if (!res.ok) throw await toApiError(res)
  return res.json()
}

export async function updateUser(id: number, patch: { role?: Role; is_active?: boolean }): Promise<ManagedUser> {
  const res = await apiFetch(`${API_BASE}/api/users/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  })
  if (!res.ok) throw await toApiError(res)
  return res.json()
}
