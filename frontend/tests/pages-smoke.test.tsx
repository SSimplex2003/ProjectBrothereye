// Every page renders for the administrator and for a viewer against the seeded API.
import { describe, expect, test } from "vitest"
import { screen, waitFor } from "@testing-library/react"
import { renderPage, seed, signIn } from "./helpers"
import { AppShell } from "@/components/app-shell"

const pages: [string, () => Promise<any>, Record<string, string>?][] = [
  ["/dashboard", () => import("@/app/dashboard/page")],
  ["/alerts", () => import("@/app/alerts/page")],
  ["/cameras", () => import("@/app/cameras/page")],
  ["/cycles", () => import("@/app/cycles/page")],
  ["/events", () => import("@/app/events/page")],
  ["/history", () => import("@/app/history/page")],
  ["/live", () => import("@/app/live/page")],
  ["/planning", () => import("@/app/planning/page")],
  ["/stations", () => import("@/app/stations/page")],
  ["/summary", () => import("@/app/summary/page")],
  ["/users", () => import("@/app/users/page")],
  ["/account", () => import("@/app/account/page")],
  ["/operators", () => import("@/app/operators/page")],
  ["/settings/monitoring", () => import("@/app/settings/monitoring/page")],
]

for (const who of ["admin", "watcher", "viewer"] as const) {
  describe(`pages as ${who}`, () => {
    for (const [path, load] of pages) {
      test(path, async () => {
        await signIn(who)
        const { default: Page } = await load()
        const { container } = await renderPage(<AppShell><Page /></AppShell>, { path })
        await waitFor(() => expect(container.textContent!.length).toBeGreaterThan(50))
        await new Promise((r) => setTimeout(r, 300))
      })
    }
    test("dynamic pages", async () => {
      await signIn(who)
      for (const [path, mod, params] of [
        [`/stations/${seed.stationIds[0]}`, await import("@/app/stations/[id]/page"), { id: String(seed.stationIds[0]) }],
        ["/cameras/Line1", await import("@/app/cameras/[id]/page"), { id: "Line1" }],
        ["/operator/Ana", await import("@/app/operator/[name]/page"), { name: "Ana" }],
        ["/operator/Nobody", await import("@/app/operator/[name]/page"), { name: "Nobody" }],
      ] as const) {
        const Page = mod.default as any
        const { container, unmount } = await renderPage(<Page params={Promise.resolve(params)} />, { path, params: params as any })
        await waitFor(() => expect(container.textContent!.length).toBeGreaterThan(30))
        await new Promise((r) => setTimeout(r, 300))
        unmount()
      }
    })
  })
}

test("public pages", async () => {
  await signIn(null)
  for (const [path, load] of [["/login", () => import("@/app/login/page")], ["/cookies", () => import("@/app/cookies/page")], ["/", () => import("@/app/page")], ["/invite", () => import("@/app/invite/page")]] as const) {
    const { default: Page } = await load()
    const { container, unmount } = await renderPage(<Page />, { path })
    await waitFor(() => expect(container.textContent!.length).toBeGreaterThan(20))
    unmount()
  }
  expect(screen.queryByText(/Checking your session/)).not.toBeInTheDocument()
})
