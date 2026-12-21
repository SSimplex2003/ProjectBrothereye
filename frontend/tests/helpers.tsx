import { expect, inject } from "vitest"
import { render, screen, waitFor } from "@testing-library/react"
import { SWRConfig } from "swr"
import type React from "react"
import { jar, nav } from "./setup"
import { AuthProvider } from "@/components/auth-provider"
import { Toaster } from "@/components/ui/toaster"
import { setCsrfToken } from "@/lib/auth-client"

export const seed = inject("seed") as { org: number; today: string; stationIds: number[]; viewerId: number; watcherId: number; operatorIds: Record<string, number> }
const PASSWORD = inject("password") as string
export const ACCOUNTS = { admin: "admin@acme.test", viewer: "viewer@acme.test", watcher: "watcher@acme.test" } as const

/** Sign in through the real API: the cookie jar then carries that session. */
export async function signIn(who: keyof typeof ACCOUNTS | null) {
  for (const k of Object.keys(jar)) delete jar[k]
  setCsrfToken(null)
  if (!who) return
  const csrf = await (await fetch("/api/auth/csrf")).json()
  const res = await fetch("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf.csrf_token },
    body: JSON.stringify({ email: ACCOUNTS[who], password: PASSWORD, account_type: who === "admin" ? "admin" : "viewer" }),
  })
  if (res.status !== 200) throw new Error(`sign-in ${who} failed: ${res.status} ${await res.text()}`)
  setCsrfToken((await res.json()).csrf_token)
}

/** Render a page the way the app does: auth gate, fresh SWR cache, toasts. */
export async function renderPage(ui: React.ReactElement, { path = "/", params = {} as Record<string, string>, search = "" } = {}) {
  nav.pathname = path
  nav.params = params
  nav.search = new URLSearchParams(search)
  window.location.pathname = path
  window.location.search = search ? `?${search}` : ""
  const r = render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <AuthProvider>{ui}</AuthProvider>
      <Toaster />
    </SWRConfig>,
  )
  await waitFor(() => expect(screen.queryByText(/Checking your session/)).not.toBeInTheDocument(), { timeout: 10000 })
  return r
}

export const api = async (method: string, path: string, body?: unknown) => {
  const { apiFetch } = await import("@/lib/auth-client")
  const res = await apiFetch(path, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined })
  return { status: res.status, data: await res.json().catch(() => null) }
}

/** Open the n-th Radix select inside `scope` and pick an option (by index or name). */
export async function choose(user: { click: (el: Element) => Promise<void> }, scope: HTMLElement, n: number, option: number | RegExp) {
  const { within } = await import("@testing-library/react")
  await user.click(within(scope).getAllByRole("combobox")[n])
  const options = await screen.findAllByRole("option")
  await user.click(typeof option === "number" ? options[Math.min(option, options.length - 1)] : options.find((o) => option.test(o.textContent || ""))!)
}

export const settle = async (ms = 400) => {
  const { act } = await import("@testing-library/react")
  await act(() => new Promise((r) => setTimeout(r, ms)))
}
