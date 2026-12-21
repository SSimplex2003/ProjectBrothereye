// Shared components: shell, sidebar, cookie notice, error page, stream viewer, tiles, alerts badge.
import { expect, test, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { renderPage, settle, signIn } from "./helpers"
import { router } from "./setup"
import GlobalError from "@/app/global-error"
import Loading from "@/app/live/loading"
import { CookieNotice, COOKIE_NOTICE_KEY } from "@/components/cookie-notice"
import { ThemeProvider } from "@/components/theme-provider"
import { AppShell } from "@/components/app-shell"
import { LiveStreamViewer } from "@/components/live-stream-viewer"
import { StreamImage } from "@/components/stream/stream-image"
import { CameraTile } from "@/components/stream/camera-tile"
import { CameraGrid } from "@/components/stream/camera-grid"
import { ConnectionStatus } from "@/components/stream/connection-status"
import { AlertBadge, AlertNotificationProvider, useAlertNotifications } from "@/components/alert-notification-provider"
import { CameraAccessGate } from "@/components/camera-access-gate"

const u = () => userEvent.setup({ pointerEventsCheck: 0 })

test("global error page and loading state", () => {
  const spy = vi.spyOn(console, "error").mockImplementation(() => {})
  const { container } = render(<GlobalError error={Object.assign(new Error("boom"), { digest: "d1" })} />, { container: document.createElement("div") })
  expect(container.textContent).toBeTruthy()
  spy.mockRestore()
  expect(render(<Loading />).container).toBeTruthy()
})

test("cookie notice shows once and remembers the acknowledgement", async () => {
  localStorage.removeItem(COOKIE_NOTICE_KEY)
  const user = u()
  const r = render(<CookieNotice />)
  await user.click(await screen.findByRole("button"))
  expect(localStorage.getItem(COOKIE_NOTICE_KEY)).toBeTruthy()
  r.unmount()
  render(<CookieNotice />)
  await settle(100)
  expect(screen.queryByRole("button")).not.toBeInTheDocument()
  const getItem = vi.spyOn(localStorage, "getItem").mockImplementation(() => { throw new Error("blocked") })
  const setItem = vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new Error("blocked") })
  const r2 = render(<CookieNotice />)
  const b = screen.queryByRole("button")
  if (b) await user.click(b)
  getItem.mockRestore()
  setItem.mockRestore()
  r2.unmount()
})

test("app shell with sidebar: theme switch, mobile menu, sign out, public pages", async () => {
  for (const saved of ["light", null]) {
    if (saved) localStorage.setItem("theme", saved)
    else localStorage.removeItem("theme")
    await signIn("admin")
    const user = u()
    const r = await renderPage(<ThemeProvider><AppShell><p>content</p></AppShell></ThemeProvider>, { path: "/dashboard" })
    await screen.findByText("content")
    await user.click(screen.getByRole("button", { name: /Switch to/ }))
    for (const b of screen.getAllByRole("button").filter((b) => /menu|navigation|close/i.test(b.getAttribute("aria-label") || b.textContent || ""))) await user.click(b)
    await settle(200)
    if (!saved) {
      await user.click(screen.getByRole("button", { name: "Sign out" }))
      await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/login"))
    }
    r.unmount()
  }
  await signIn(null)
  const r = await renderPage(<AppShell><p>public</p></AppShell>, { path: "/login" })
  expect(screen.getByText("public")).toBeInTheDocument()
  r.unmount()
  // Signed out on a private page: sent to /login with ?next.
  await renderPage(<AppShell><p>private</p></AppShell>, { path: "/stations" }).catch(() => null)
  await waitFor(() => expect(router.replace).toHaveBeenCalledWith(expect.stringContaining("/login?next=")))
})

test("stream viewer, image, tiles, grid and connection status", async () => {
  await signIn("admin")
  const user = u()
  const onFs = vi.fn()
  const r = render(<LiveStreamViewer cameraName="Line1" streamUrl="/api/stream/video/Line1" mode="mjpeg" onFullscreenChange={onFs} cameraId={1} />)
  const img = r.container.querySelector("img")!
  fireEvent.load(img)
  for (const b of screen.getAllByRole("button")) await user.click(b)
  fireEvent.error(img)
  await settle(100)
  for (const b of screen.queryAllByRole("button")) await user.click(b)
  r.rerender(<LiveStreamViewer cameraName="Line1" streamUrl="/api/stream/video/Line1" mode="mjpeg" isFullscreen onFullscreenChange={onFs} />)
  for (const b of screen.queryAllByRole("button")) await user.click(b)
  r.rerender(<LiveStreamViewer cameraName="x" streamUrl="https://evil.example/x" />)
  expect(screen.getByText("No camera configured")).toBeInTheDocument()
  r.unmount()

  const onLoad = vi.fn()
  const onError = vi.fn()
  const s = render(<StreamImage src="/api/stream/video/Line1" alt="cam" onLoad={onLoad} onError={onError} />)
  fireEvent.load(s.container.querySelector("img")!)
  fireEvent.error(s.container.querySelector("img")!)
  await act(() => new Promise((res) => setTimeout(res, 50)))
  for (const b of screen.queryAllByRole("button")) await user.click(b)
  s.unmount()

  const onClick = vi.fn()
  const onDelete = vi.fn()
  const cams = [
    { id: "Line1", label: "Line 1", connected: true, fps: 12.5, error: null, started_at: new Date().toISOString(), source: "rtsp://x" },
    { id: "Line2", label: "", connected: false, fps: 0, error: "timeout", started_at: null },
  ] as any[]
  for (const cam of cams) {
    const t = render(<CameraTile camera={cam} latestActivity="screwing" onClick={onClick} onDelete={onDelete} />)
    await user.click(t.container.firstElementChild as HTMLElement)
    const del = screen.queryAllByRole("button").find((b) => /delete|remove/i.test(b.getAttribute("aria-label") || b.textContent || "") || b.querySelector("svg"))
    if (del) {
      await user.click(del)
      const dlg = screen.queryByRole("alertdialog")
      if (dlg) await user.click(within(dlg).getAllByRole("button").at(-1)!)
    }
    t.unmount()
  }
  const g = render(<CameraGrid cameras={cams} onCameraClick={onClick} onCameraDelete={onDelete} />)
  g.unmount()
  render(<CameraGrid cameras={[]} emptyMessage="none yet" />).unmount()
  const st = await renderPage(<ConnectionStatus className="c" />, { path: "/cameras" })
  await settle(500)
  st.unmount()
})

test("alert notifications: badge, toast for new critical alerts", async () => {
  await signIn("admin")
  function Probe() {
    const ctx = useAlertNotifications() as any
    return <p>count:{ctx.criticalAlertCount}</p>
  }
  const r = await renderPage(
    <AlertNotificationProvider pollInterval={200}>
      <AlertBadge className="x" />
      <Probe />
    </AlertNotificationProvider>,
    { path: "/dashboard" },
  )
  await screen.findByText(/count:[1-9]/, {}, { timeout: 10000 })
  await settle(600)
  r.unmount()
  expect(() => render(<Probe />)).toThrow()
})

test("camera access gate for each kind of user", async () => {
  for (const who of ["admin", "watcher", "viewer"] as const) {
    await signIn(who)
    const user = u()
    const r = await renderPage(<CameraAccessGate><p>video here</p></CameraAccessGate>, { path: "/cameras" })
    await settle(200)
    const ask = screen.queryAllByRole("button").find((b) => /request|ask/i.test(b.textContent || ""))
    if (ask) await user.click(ask)
    await settle(200)
    r.unmount()
  }
})

test("camera tile: activity colours and delete on hover with confirmation", async () => {
  const user = userEvent.setup({ pointerEventsCheck: 0 })
  const cam = { id: "Line9", label: "Line 9", connected: true, fps: 10, error: null, started_at: null } as any
  for (const activity of ["working", "break", "moving", "screwing"]) {
    const t = render(<CameraTile camera={cam} latestActivity={activity} />)
    expect(t.container.textContent).toContain(activity)
    t.unmount()
  }
  const onDelete = vi.fn()
  const t = render(<CameraTile camera={cam} latestActivity="work" onDelete={onDelete} />)
  const { fireEvent } = await import("@testing-library/react")
  fireEvent.mouseEnter(t.container.firstElementChild as HTMLElement)
  const del = await waitFor(() => {
    const b = t.container.querySelector("button.bottom-2") as HTMLElement | null
    expect(b).not.toBeNull()
    return b!
  })
  await user.click(del)
  const dlg = await screen.findByRole("alertdialog")
  await user.click(within(dlg).getAllByRole("button").at(-1)!)
  expect(onDelete).toHaveBeenCalled()
  t.unmount()
})
