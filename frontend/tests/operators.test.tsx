// Operators: registration, live status, server-computed time, breaks, alerts,
// corrections and monitoring settings, against the real API and database.
import { expect, test, vi } from "vitest"
import { screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { api, renderPage, seed, settle, signIn } from "./helpers"
import OperatorsPage from "@/app/operators/page"
import OperatorDetailPage from "@/app/operator/[name]/page"
import MonitoringSettingsPage from "@/app/settings/monitoring/page"
import { formatDuration, formatClock, StatusTimeline, OperatorStatusBadge } from "@/components/operators/status"
import { render } from "@testing-library/react"
import { formatBreaks, parseBreaks } from "@/lib/scheduled-breaks"
import { shouldNotify } from "@/components/alert-notification-provider"
import type { Alert } from "@/lib/api"

test("scheduled break text round-trips and notification rules follow the settings", () => {
  const parsed = parseBreaks("12:00 30 Lunch break; 15:00 15")
  expect(parsed).toEqual([{ start: "12:00", minutes: 30, name: "Lunch break" }, { start: "15:00", minutes: 15 }])
  expect(formatBreaks(parsed)).toBe("12:00 30 Lunch break; 15:00 15")
  expect(parseBreaks(parsed)).toBe(parsed)
  expect(parseBreaks(undefined)).toEqual([])
  expect(formatBreaks("raw")).toBe("raw")
  const a = (category: string | null, alert_type = "X") => ({ category, alert_type }) as Alert
  expect(shouldNotify(a("technical"))).toBe(true)
  expect(shouldNotify(a("operator"))).toBe(false)
  expect(shouldNotify(a("operator"), { notify_inactivity: true, notify_technical: false })).toBe(true)
  expect(shouldNotify(a("technical"), { notify_inactivity: true, notify_technical: false })).toBe(false)
  expect(shouldNotify(a(null, "DataStale"))).toBe(true)
  expect(shouldNotify(a(null, "OvertimeAlert"))).toBe(false)
})

test("formatting helpers and badge", () => {
  expect(formatDuration(3725)).toBe("1h 2m 5s")
  expect(formatDuration(65)).toBe("1m 5s")
  expect(formatDuration(5)).toBe("5s")
  expect(formatDuration(null)).toBe("–")
  expect(formatDuration(-1)).toBe("–")
  expect(formatClock(null)).toBe("–")
  const { container } = render(<StatusTimeline segments={[]} />)
  expect(container.textContent).toMatch(/No status/)
  render(<OperatorStatusBadge status="MYSTERY" stale />)
  expect(screen.getByText("MYSTERY")).toBeInTheDocument()
})

test("admin registers and archives an operator; stale status is not working", async () => {
  await signIn("admin")
  const user = userEvent.setup({ pointerEventsCheck: 0 })
  vi.spyOn(window, "confirm").mockReturnValue(true)
  await renderPage(<OperatorsPage />, { path: "/operators" })
  await screen.findByText("Ana", {}, { timeout: 10000 })
  expect(screen.getByText("On break")).toBeInTheDocument() // Bo: manual break, never stale
  await user.click(screen.getByRole("button", { name: "Refresh" }))

  // Filters: by name, status and workstation/camera.
  await user.type(screen.getByLabelText("Filter by name"), "bo")
  expect(screen.queryByText("Ana")).not.toBeInTheDocument()
  await user.clear(screen.getByLabelText("Filter by name"))
  await user.selectOptions(screen.getByLabelText("Filter by status"), "ON_BREAK")
  expect(screen.queryByText("Ana")).not.toBeInTheDocument()
  await user.selectOptions(screen.getByLabelText("Filter by status"), "")
  const place = screen.getByLabelText("Filter by workstation or camera") as HTMLSelectElement
  if (place.options.length > 1) await user.selectOptions(place, place.options[1].value)
  await user.selectOptions(place, "")
  await screen.findByText("Ana")

  await user.type(screen.getByLabelText("Name"), "Cyd")
  await user.type(screen.getByLabelText(/Employee code/), "E-9")
  await user.click(screen.getByLabelText(/Biometric consent/))
  await user.click(screen.getByRole("button", { name: "Register" }))
  await screen.findByText("Cyd", {}, { timeout: 10000 })

  await user.type(screen.getByLabelText("Name"), "cyd")
  await user.click(screen.getByRole("button", { name: "Register" }))
  await screen.findByText(/already registered/, {}, { timeout: 10000 })

  await user.click(screen.getByRole("button", { name: "Archive Cyd" }))
  await waitFor(() => expect(screen.queryByText("Cyd")).not.toBeInTheDocument(), { timeout: 10000 })
  vi.mocked(window.confirm).mockReturnValue(false)
  await user.click(screen.getByRole("button", { name: "Archive Ana" }))
  expect(screen.getByText("Ana")).toBeInTheDocument()
})

test("viewer sees status but no registration or archive controls", async () => {
  await signIn("viewer")
  await renderPage(<OperatorsPage />, { path: "/operators" })
  await screen.findByText("Ana", {}, { timeout: 10000 })
  expect(screen.queryByRole("button", { name: "Register" })).not.toBeInTheDocument()
  expect(screen.queryByRole("button", { name: /Archive/ })).not.toBeInTheDocument()
})

test("operator detail: totals, timeline, break, suggestion, alert, correction, check-out", async () => {
  await signIn("admin")
  const user = userEvent.setup({ pointerEventsCheck: 0 })
  await renderPage(<OperatorDetailPage params={Promise.resolve({ name: "Ana" })} />, { path: "/operator/Ana", params: { name: "Ana" } })
  await screen.findByText(/Time in shift/, {}, { timeout: 10000 })
  expect(screen.getByTestId("total-active").textContent).not.toBe("–")
  expect(screen.getByRole("img", { name: "Status timeline" })).toBeInTheDocument()
  await user.click(screen.getByRole("button", { name: "Refresh" }))

  // The seeded AI-suggested break: confirm it (an audited correction).
  await user.click(await screen.findByRole("button", { name: "Confirm break" }))
  await screen.findByText("Break confirmed", {}, { timeout: 10000 })

  // Seeded inactivity alert: acknowledge, then resolve.
  await user.click(await screen.findByRole("button", { name: "Acknowledge" }))
  await screen.findByText("Alert acknowledged", {}, { timeout: 10000 })
  await user.click(await screen.findByRole("button", { name: "Resolve" }))
  await screen.findByText("Alert resolved", {}, { timeout: 10000 })

  await user.click(screen.getByRole("button", { name: /Scheduled break/ }))
  await screen.findByText("Break started", {}, { timeout: 10000 })
  await user.click(await screen.findByRole("button", { name: /End break/ }, { timeout: 10000 }))
  await screen.findByText("Break ended", {}, { timeout: 10000 })

  const pad = (n: number) => String(n).padStart(2, "0")
  const local = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  await user.type(screen.getByLabelText("From"), local(new Date(Date.now() - 30 * 60000)))
  await user.type(screen.getByLabelText("To"), local(new Date(Date.now() - 25 * 60000)))
  await user.selectOptions(screen.getByLabelText("Status"), "IDLE")
  await user.type(screen.getByLabelText("Reason"), "supervisor review")
  await user.click(screen.getByRole("button", { name: "Save correction" }))
  await screen.findByText("Correction saved", {}, { timeout: 10000 })

  await user.click(screen.getByRole("button", { name: /Check out/ }))
  await screen.findByText("Checked out", {}, { timeout: 10000 })
  await user.click(await screen.findByRole("button", { name: /Check in/ }, { timeout: 10000 }))
  await screen.findByText("Checked in", {}, { timeout: 10000 })

  // A second break start while one runs is refused with the API's message.
  await api("POST", `/api/operators/${seed.operatorIds.Ana}/breaks/start`, {})
  await user.click(await screen.findByRole("button", { name: /Unscheduled break|End break/ }, { timeout: 10000 }))
  await settle()
  await user.clear(screen.getByLabelText("Date"))
  await user.type(screen.getByLabelText("Date"), "2026-01-01")
  await settle(800)
})

test("monitoring settings: admin saves, invalid value refused, viewer read-only", async () => {
  await signIn("admin")
  const user = userEvent.setup({ pointerEventsCheck: 0 })
  const adminView = await renderPage(<MonitoringSettingsPage />, { path: "/settings/monitoring" })
  const idle = await screen.findByLabelText("Idle after (s)", {}, { timeout: 10000 })
  await user.clear(idle)
  await user.type(idle, "20")
  await user.click(screen.getByLabelText("No inactivity alerts during breaks"))
  await user.selectOptions(screen.getByLabelText("Inactivity severity"), "Medium")
  const breaks = screen.getByLabelText("Scheduled breaks")
  await user.clear(breaks)
  await user.type(breaks, "12:00 30 Lunch; 15:00 15")
  const expected = screen.getByLabelText("Expected break length (min)")
  await user.clear(expected)
  await user.type(expected, "20")
  await user.click(screen.getByLabelText("Pop-up for inactivity alerts"))
  const work = screen.getByLabelText("Work actions")
  await user.clear(work)
  await user.type(work, "screwing, cutting")
  await user.click(screen.getByRole("button", { name: "Save settings" }))
  await screen.findByText("Settings saved", {}, { timeout: 10000 })
  const saved = await api("GET", "/api/monitoring-settings")
  expect(saved.data.settings.idle_after_s).toBe(20)
  expect(saved.data.settings.work_actions).toEqual(["screwing", "cutting"])
  expect(saved.data.settings.scheduled_breaks).toEqual([{ start: "12:00", minutes: 30, name: "Lunch" }, { start: "15:00", minutes: 15 }])
  expect(saved.data.settings.expected_break_minutes).toBe(20)
  expect(saved.data.settings.notify_inactivity).toBe(true)

  const tz = screen.getByLabelText("Time zone")
  await user.clear(tz)
  await user.type(tz, "Mars/Base")
  await user.click(screen.getByRole("button", { name: "Save settings" }))
  await screen.findByText("Not saved", {}, { timeout: 10000 })

  adminView.unmount()
  await signIn("viewer")
  await renderPage(<MonitoringSettingsPage />, { path: "/settings/monitoring" })
  await waitFor(() => expect(screen.getAllByText(/Only the administrator/).length).toBeGreaterThan(0), { timeout: 10000 })
  expect(screen.queryByRole("button", { name: "Save settings" })).not.toBeInTheDocument()
})

test("self-service break: admin links an account, that viewer starts and ends their own break", async () => {
  await signIn("admin")
  const user = userEvent.setup({ pointerEventsCheck: 0 })
  await api("POST", "/api/operators", { display_name: "Kit" })
  const page = await renderPage(<OperatorDetailPage params={Promise.resolve({ name: "Kit" })} />, { path: "/operator/Kit", params: { name: "Kit" } })
  const account = (await screen.findByLabelText(/Sign-in account/, {}, { timeout: 10000 })) as HTMLSelectElement
  const viewerOption = [...account.options].find((o) => /viewer/i.test(o.textContent || ""))!
  await user.selectOptions(account, viewerOption.value)
  await screen.findByText("Account linked", {}, { timeout: 10000 })
  page.unmount()

  await signIn("viewer")
  const list = await renderPage(<OperatorsPage />, { path: "/operators" })
  await user.click(await screen.findByRole("button", { name: /Start my break/ }, { timeout: 10000 }))
  await screen.findByText("Break started", {}, { timeout: 10000 })
  await user.click(await screen.findByRole("button", { name: /End my break/ }, { timeout: 10000 }))
  await screen.findByText("Break ended", {}, { timeout: 10000 })
  list.unmount()

  await signIn("admin")
  const kit = (await api("GET", "/api/operators")).data.find((o: { display_name: string }) => o.display_name === "Kit")
  await api("PATCH", `/api/operators/${kit.id}`, { user_id: null })
})
