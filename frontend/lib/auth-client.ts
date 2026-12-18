// lib/auth-client.ts - browser-side session handling.
//
// The session lives in an HttpOnly cookie that JavaScript cannot read. What the
// browser keeps is the per-session CSRF token, held in memory only (never in
// localStorage), and sent as X-CSRF-Token on every state-changing request.

// The API is served by the same HTTPS gateway as the pages (/api/*), so every
// call is same-origin: no CORS, no second port, nothing else exposed.
export const API_BASE = ""

// Every account belongs to one organization. Its administrator (the account
// that registered it) changes things; viewers, who join by invitation, read.
export type Role = "admin" | "viewer"
export type AccountType = Role

export interface Organization {
  id: number
  name: string
}

export interface SessionUser {
  id: number
  email: string
  role: Role
  mfa_enabled: boolean
  organization: Organization
  /** Admins always; viewers only when the administrator allowed it. */
  camera_access: boolean
  /** A viewer asked for camera access and is waiting for the administrator. */
  camera_access_requested: boolean
}

export const ROLE_LABEL: Record<Role, string> = { admin: "Administrator", viewer: "Viewer" }

/** True when the signed-in user may change the organization's data. */
export function canEdit(user: SessionUser | null | undefined) {
  return user?.role === "admin"
}

/** Cameras, video and camera events: the administrator, or a viewer they allowed. */
export function canSeeCameras(user: SessionUser | null | undefined) {
  return user?.role === "admin" || user?.camera_access === true
}

/** Alerts (status, flag, re-check) and the schedule CSV upload: every member. */
export function canHandleAlerts(user: SessionUser | null | undefined) {
  return Boolean(user)
}

export interface AuthConfig {
  registration_open: boolean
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
// Pages anyone may open: the landing page (exactly "/"), sign-in, accepting an
// invitation and the cookie policy.
export const PUBLIC_PATHS = ["/login", "/invite", "/cookies"]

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

async function signedIn(res: Response): Promise<SessionUser> {
  const data = (await res.json()) as { user: SessionUser; csrf_token: string }
  setCsrfToken(data.csrf_token)
  return data.user
}

export async function login(email: string, password: string, accountType: AccountType, totpCode?: string): Promise<SessionUser> {
  return signedIn(
    await preSessionPost("/api/auth/login", {
      email,
      password,
      account_type: accountType,
      ...(totpCode ? { totp_code: totpCode } : {}),
    }),
  )
}

/** Creates a new organization with this account as its administrator, and signs in. */
export async function registerOrganization(organizationName: string, email: string, password: string): Promise<SessionUser> {
  return signedIn(await preSessionPost("/api/auth/register", { organization_name: organizationName, email, password }))
}

export interface InviteDetails {
  email: string
  organization_name: string
  expires_at: string
}

export async function inspectInvite(token: string): Promise<InviteDetails> {
  return (await preSessionPost("/api/auth/invite/inspect", { token })).json()
}

/** Creates the viewer account the invitation is for, and signs in. */
export async function acceptInvite(token: string, password: string): Promise<SessionUser> {
  return signedIn(await preSessionPost("/api/auth/invite/accept", { token, password }))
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
// Organization
// ---------------------------------------------------------------------------
export interface OrganizationSummary extends Organization {
  created_at: string
  member_count: number
}

export async function getOrganization(): Promise<OrganizationSummary> {
  const res = await apiFetch(`${API_BASE}/api/organization`)
  if (!res.ok) throw await toApiError(res)
  return res.json()
}

export async function renameOrganization(name: string): Promise<OrganizationSummary> {
  const res = await apiFetch(`${API_BASE}/api/organization`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  })
  if (!res.ok) throw await toApiError(res)
  return res.json()
}

// ---------------------------------------------------------------------------
// Admin: members and invitations of the organization
// ---------------------------------------------------------------------------
export interface ManagedUser {
  id: number
  email: string
  role: Role
  is_active: boolean
  mfa_enabled: boolean
  created_at: string
  last_login_at: string | null
  can_view_cameras: boolean
  camera_access_requested_at: string | null
}

export interface PendingInvitation {
  id: number
  email: string
  created_at: string
  expires_at: string
}

export interface Members {
  members: ManagedUser[]
  invitations: PendingInvitation[]
  mail_configured: boolean
}

export interface InviteResult {
  invitation: PendingInvitation
  emailed: boolean
  invite_url?: string
  mail_error?: boolean
}

export async function listMembers(): Promise<Members> {
  const res = await apiFetch(`${API_BASE}/api/users`)
  if (!res.ok) throw await toApiError(res)
  return res.json()
}

export async function inviteViewer(email: string): Promise<InviteResult> {
  const res = await apiFetch(`${API_BASE}/api/users/invite`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email }),
  })
  if (!res.ok) throw await toApiError(res)
  return res.json()
}

export async function revokeInvite(id: number) {
  const res = await apiFetch(`${API_BASE}/api/users/invites/${id}`, { method: "DELETE" })
  if (!res.ok) throw await toApiError(res)
}

export async function setViewerActive(id: number, isActive: boolean): Promise<ManagedUser> {
  const res = await apiFetch(`${API_BASE}/api/users/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ is_active: isActive }),
  })
  if (!res.ok) throw await toApiError(res)
  return res.json()
}

export async function setViewerCameraAccess(id: number, allowed: boolean): Promise<ManagedUser> {
  const res = await apiFetch(`${API_BASE}/api/users/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ can_view_cameras: allowed }),
  })
  if (!res.ok) throw await toApiError(res)
  return res.json()
}

/** A viewer asks their administrator for camera access. */
export async function requestCameraAccess(): Promise<"requested" | "granted"> {
  const res = await apiFetch(`${API_BASE}/api/auth/camera-access/request`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  })
  if (!res.ok) throw await toApiError(res)
  return (await res.json()).status
}

export async function removeViewer(id: number) {
  const res = await apiFetch(`${API_BASE}/api/users/${id}`, { method: "DELETE" })
  if (!res.ok) throw await toApiError(res)
}
