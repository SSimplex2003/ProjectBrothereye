// Alerts page: recompute, filters and status changes against the real API.
import { expect, test } from "vitest"
import { screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { choose, renderPage, seed, settle, signIn } from "./helpers"
import AlertsPage from "@/app/alerts/page"

test("admin recomputes, filters and changes an alert's status", async () => {
  await signIn("admin")
  const user = userEvent.setup({ pointerEventsCheck: 0 })
  const { container, unmount } = await renderPage(<AlertsPage />, { path: "/alerts" })
  await user.click(await screen.findByRole("button", { name: /Recompute Alerts/ }, { timeout: 10000 }))
  await settle(800)
  await user.click(screen.getByRole("button", { name: /Refresh/ }))
  const rows = await screen.findAllByRole("row", {}, { timeout: 10000 })
  expect(rows.length).toBeGreaterThan(1)
  // Acknowledge the first alert through its status select (last combobox in the row).
  const row = rows[1]
  const boxes = within(row).getAllByRole("combobox")
  await user.click(boxes[boxes.length - 1])
  await user.click((await screen.findAllByRole("option")).find((o) => /Acknowledge/.test(o.textContent || ""))!)
  await settle(600)
  // Status and type filters, then another date.
  const page = container as HTMLElement
  await choose(user, page, 0, /Acknowledged/)
  await settle(300)
  await choose(user, page, 1, 1)
  await settle(300)
  const { fireEvent } = await import("@testing-library/react")
  const date = page.querySelector('input[type="date"]') as HTMLInputElement
  fireEvent.change(date, { target: { value: "2026-01-05" } })
  await settle(400)
  fireEvent.change(date, { target: { value: seed.today } })
  await settle(400)
  unmount()
})
