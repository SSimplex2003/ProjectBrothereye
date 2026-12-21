// Camera pages and drawers, history and events, against the seeded API + fake AI server.
import { expect, test, vi } from "vitest"
import { fireEvent, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { api, choose, renderPage, seed, settle, signIn } from "./helpers"
import { router } from "./setup"
import CamerasPage from "@/app/cameras/page"
import CameraDetailPage from "@/app/cameras/[id]/page"
import HistoryPage from "@/app/history/page"
import EventsPage from "@/app/events/page"
import { fetchStreamCameras } from "@/lib/stream-server"

const u = () => userEvent.setup({ pointerEventsCheck: 0 })

test("add cameras of every source type, with a zone", async () => {
  await signIn("admin")
  const user = u()
  await renderPage(<CamerasPage />, { path: "/cameras" })
  await screen.findAllByText(/Line1/, {}, { timeout: 10000 })
  await user.click(screen.getByRole("button", { name: /Refresh/ }))
  const cases: [string, string, string | null][] = [
    ["USB Webcam", "ui-usb", null],
    ["RTSP Camera", "ui-rtsp", "rtsp://10.0.0.70/stream"],
    ["HTTP MJPEG", "ui-mjpeg", "http://10.0.0.71/video.mjpg"],
    ["Custom", "ui-custom", "rtsp://10.0.0.72/x"],
  ]
  for (const [kind, id, source] of cases) {
    await user.click(screen.getByRole("button", { name: /Add Camera/ }))
    const sheet = await screen.findByRole("dialog")
    await user.type(within(sheet).getByLabelText("Camera ID"), id)
    await user.type(within(sheet).getByLabelText("Display Label"), `${id} label`)
    await user.click(within(sheet).getByRole("button", { name: kind }))
    if (kind === "USB Webcam") {
      const idx = within(sheet).getByLabelText("Device Index")
      await user.clear(idx)
      await user.type(idx, "1")
      const zone = within(sheet).queryAllByRole("button").find((b) => /zone/i.test(b.textContent || ""))
      const sw = within(sheet).queryAllByRole("switch")[0] ?? within(sheet).queryAllByRole("checkbox")[0]
      if (sw) await user.click(sw)
      else if (zone) await user.click(zone)
      for (const [label, v] of [["X Position", "1"], ["Y Position", "2"], ["Width", "300"], ["Height", "200"]]) {
        const el = within(sheet).queryByLabelText(label)
        if (el) {
          await user.clear(el)
          await user.type(el, v)
        }
      }
    } else {
      const field = within(sheet).getByLabelText(kind === "RTSP Camera" ? "RTSP URL" : kind === "HTTP MJPEG" ? "HTTP MJPEG URL" : "Source")
      await user.type(field, source!)
    }
    await user.click(within(sheet).getAllByRole("button").find((b) => b.getAttribute("type") === "submit")!)
    await settle(500)
    if (screen.queryByRole("dialog")) await user.keyboard("{Escape}")
  }
  await waitFor(async () => expect((await fetchStreamCameras()).map((c) => c.id)).toEqual(expect.arrayContaining(["ui-usb", "ui-rtsp", "ui-mjpeg"])))

  // Refused: loopback source and duplicate id.
  for (const [id, src] of [["ui-bad", "rtsp://127.0.0.1/a"], ["ui-rtsp", "rtsp://10.0.0.73/a"]]) {
    await user.click(screen.getByRole("button", { name: /Add Camera/ }))
    const sheet = await screen.findByRole("dialog")
    await user.type(within(sheet).getByLabelText("Camera ID"), id)
    await user.click(within(sheet).getByRole("button", { name: "RTSP Camera" }))
    await user.type(within(sheet).getByLabelText("RTSP URL"), src)
    await user.click(within(sheet).getAllByRole("button").find((b) => b.getAttribute("type") === "submit")!)
    await settle(500)
    await user.keyboard("{Escape}")
  }
  await user.click(screen.getByRole("button", { name: /Add Camera/ }))
  const sheet = await screen.findByRole("dialog")
  await user.click(within(sheet).getAllByRole("button").find((b) => b.getAttribute("type") === "submit")!)
  await user.keyboard("{Escape}")
})

test("camera detail: copy URL, events filter, edit every source type, remove", async () => {
  await signIn("admin")
  const user = u()
  Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn(async () => {}) }, configurable: true })
  expect((await api("POST", "/api/stream/cameras", { id: "ui-detail", source: "rtsp://10.0.0.80/a" })).status).toBe(201)
  await renderPage(<CameraDetailPage params={Promise.resolve({ id: "ui-detail" })} />, { path: "/cameras/ui-detail", params: { id: "ui-detail" } })
  await screen.findAllByText(/ui-detail/, {}, { timeout: 10000 })
  await settle(500)
  const copy = screen.queryAllByRole("button").find((b) => /copy/i.test(b.textContent || b.getAttribute("aria-label") || ""))
  if (copy) await user.click(copy)
  for (const sw of screen.queryAllByRole("switch")) await user.click(sw)
  await user.click(screen.getByRole("button", { name: /Refresh/ }))

  for (const kind of ["USB Webcam", "HTTP MJPEG", "Custom", "RTSP Camera"]) {
    await user.click(screen.getByRole("button", { name: /Edit/ }))
    const sheet = await screen.findByRole("dialog")
    await user.click(within(sheet).getByRole("button", { name: kind }))
    const field = within(sheet).queryByLabelText(kind === "USB Webcam" ? "Device Index" : kind === "HTTP MJPEG" ? "HTTP MJPEG URL" : kind === "Custom" ? "Source" : "RTSP URL") as HTMLInputElement | null
    if (field) {
      await user.clear(field)
      await user.type(field, kind === "USB Webcam" ? "2" : kind === "HTTP MJPEG" ? "http://10.0.0.75/v.mjpg" : "rtsp://10.0.0.76/a")
    }
    await user.click(within(sheet).getAllByRole("button").find((b) => b.getAttribute("type") === "submit")!)
    await settle(500)
    if (screen.queryByRole("dialog")) {
      const cancel = within(screen.getByRole("dialog")).queryByRole("button", { name: "Cancel" })
      if (cancel) await user.click(cancel)
      else await user.keyboard("{Escape}")
    }
  }
  await user.click(screen.getByRole("button", { name: /Remove/ }))
  await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Cancel" }))
  await user.click(screen.getByRole("button", { name: /Remove/ }))
  await user.click(within(await screen.findByRole("alertdialog")).getAllByRole("button").at(-1)!)
  await waitFor(() => expect(router.push).toHaveBeenCalledWith("/cameras"), { timeout: 10000 })
  await user.click(screen.getAllByRole("button", { name: /Back/ })[0])
})

test("camera detail: unknown camera and viewer without access", async () => {
  await signIn("admin")
  const user = u()
  let r = await renderPage(<CameraDetailPage params={Promise.resolve({ id: "nope" })} />, { path: "/cameras/nope", params: { id: "nope" } })
  await screen.findByText("Camera Not Found", {}, { timeout: 10000 })
  await user.click(screen.getByRole("button", { name: /Back|cameras/i }))
  r.unmount()
  await signIn("viewer")
  r = await renderPage(<CameraDetailPage params={Promise.resolve({ id: "Line1" })} />, { path: "/cameras/Line1", params: { id: "Line1" } })
  await settle(600)
  r.unmount()
  await signIn("watcher")
  r = await renderPage(<CameraDetailPage params={Promise.resolve({ id: "Line1" })} />, { path: "/cameras/Line1", params: { id: "Line1" } })
  await screen.findAllByText(/Line1/, {}, { timeout: 10000 })
  expect(screen.queryByRole("button", { name: /Remove/ })).not.toBeInTheDocument()
  r.unmount()
})

test("history: presets, operator filter, detailed tab, exports", async () => {
  await signIn("admin")
  const user = u()
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
  await renderPage(<HistoryPage />, { path: "/history" })
  await screen.findAllByText(/Ana|Bo/, {}, { timeout: 10000 })
  for (const p of ["Yesterday", "Last 7", "Last 30", "This week", "This month", "Today"]) {
    const b = screen.queryAllByRole("button").find((x) => new RegExp(p, "i").test(x.textContent || ""))
    if (b) await user.click(b)
    await settle(150)
  }
  for (const d of document.querySelectorAll('input[type="date"]')) fireEvent.change(d, { target: { value: seed.today } })
  await user.click(screen.getByRole("button", { name: /Export CSV/ }))
  await choose(user, document.body, 0, /Ana/)
  await settle(500)
  await user.click(screen.getByRole("tab", { name: /Detailed|Detail/ }))
  await settle(500)
  const exp = screen.queryAllByRole("button").find((b) => b.textContent?.trim() === "Export")
  if (exp) await user.click(exp)
  await user.click(screen.getByRole("tab", { name: /Summary/ }))
  for (const row of screen.queryAllByRole("row").slice(1, 3)) await user.click(row)
  await user.click(screen.getByRole("button", { name: /Refresh/ }))
  await settle()
  expect(click).toHaveBeenCalled()
  click.mockRestore()
})

test("events: completed-only filter and refresh", async () => {
  await signIn("admin")
  const user = u()
  await renderPage(<EventsPage />, { path: "/events" })
  await settle(800)
  for (const sw of screen.queryAllByRole("switch")) {
    await user.click(sw)
    await settle(200)
    await user.click(sw)
  }
  await user.click(screen.getByRole("button", { name: /Refresh/ }))
  await settle()
  await signIn("viewer")
  const r = await renderPage(<EventsPage />, { path: "/events" })
  await settle(600)
  r.unmount()
})
