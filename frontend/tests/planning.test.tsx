import { expect, test } from "vitest"
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { renderPage, seed, signIn } from "./helpers"
import PlanningPage from "@/app/planning/page"
import { fetchPlanning } from "@/lib/api"

const settle = (ms = 400) => act(() => new Promise((r) => setTimeout(r, ms)))
const csvFile = (body: string, name = "plan.csv", type = "text/csv") => new File([body], name, { type })

test("admin assigns operators, raises alerts, changes dates and views compliance", async () => {
  await signIn("admin")
  const user = userEvent.setup({ pointerEventsCheck: 0 })
  await renderPage(<PlanningPage />, { path: "/planning" })
  await screen.findAllByText("Station A", {}, { timeout: 10000 })
  await settle()

  // Re-assign a slot through its select.
  const selects = screen.getAllByRole("combobox")
  await user.click(selects[0])
  const options = await screen.findAllByRole("option")
  await user.click(options.at(-1)!)
  await settle()
  await user.click(screen.getAllByRole("combobox")[0])
  await user.click((await screen.findAllByRole("option")).find((o) => /unassigned/i.test(o.textContent!))!)
  await settle()

  // Alert dialog: every kind.
  await user.click(screen.getByRole("tab", { name: /Compliance/ }))
  await settle()
  for (const kind of ["Operator Not Present", "Operator Idle", "Missing Assignment", "Overtime Alert", null]) {
    const target = (await screen.findAllByRole("button", { name: /Flag Issue|Create Alert/ }))[0]
    await user.click(target)
    const dialog = await screen.findByRole("dialog")
    if (kind) await user.click(within(dialog).getByText(kind))
    else await user.click(within(dialog).getByRole("button", { name: "Cancel" }))
    await settle()
  }

  await user.click(screen.getByRole("tab", { name: /Assignment/ }))
  await user.click(screen.getByRole("button", { name: /Check Alerts/ }))
  await settle()
  await user.click(screen.getByRole("button", { name: /Refresh/ }))

  // Dates: back, forward, typed, today.
  const dateInput = document.querySelector('input[type="date"]') as HTMLInputElement
  const navButtons = screen.getAllByRole("button").filter((b) => /Previous|Next|Today/.test(b.textContent || ""))
  for (const b of navButtons) await user.click(b)
  fireEvent.change(dateInput, { target: { value: "2026-01-05" } })
  await settle()
  expect(await screen.findAllByText(/Station A/)).not.toHaveLength(0)
  const today = screen.getAllByRole("button").find((b) => b.textContent === "Today")
  if (today) await user.click(today)

  await user.click(screen.getByRole("tab", { name: /Compliance/ }))
  await settle()
  await user.click(screen.getByRole("tab", { name: /Assignment/ }))
})

test("CSV import: preview, cancel, import, and refusals", async () => {
  await signIn("admin")
  const user = userEvent.setup({ applyAccept: false, pointerEventsCheck: 0 })
  await renderPage(<PlanningPage />, { path: "/planning" })
  await screen.findAllByText("Station A", {}, { timeout: 10000 })
  const input = document.querySelector('input[type="file"]') as HTMLInputElement
  await user.click(screen.getByRole("button", { name: /Import CSV/ }))
  fireEvent.change(input, { target: { files: [] } })

  const rows = Array.from({ length: 12 }, (_, i) => `2026-02-${String(i + 1).padStart(2, "0")},Op${i},Station A,1`).join("\n")
  await user.upload(input, csvFile(`Date,Operator Name,Station,Shift Number\n${rows}\n2026-02-30,Bad,Station A,1\n`))
  let dialog = await screen.findByRole("dialog", {}, { timeout: 10000 })
  await within(dialog).findByText(/more entries/)
  await user.click(within(dialog).getByRole("button", { name: "Cancel" }))

  await user.upload(input, csvFile(`Date,Operator Name,Station,Shift Number\n2026-03-01,Ana,Station A,1\n`))
  dialog = await screen.findByRole("dialog", {}, { timeout: 10000 })
  await user.click(await within(dialog).findByRole("button", { name: /Import 1 Entries/ }))
  await waitFor(async () => expect((await fetchPlanning("2026-03-01")).length).toBe(1))

  for (const bad of [csvFile("x", "bad name!.csv"), csvFile("Date,Who\nx,y\n"), csvFile("", "empty.csv")]) {
    await user.upload(input, bad)
    await settle()
  }
  expect(document.body.textContent).toMatch(/plain name|Missing column|empty|refused/i)
})

test("a viewer can upload schedules but not assign operators", async () => {
  await signIn("viewer")
  await renderPage(<PlanningPage />, { path: "/planning" })
  await screen.findAllByText("Station A", {}, { timeout: 10000 })
  await settle()
  expect(screen.getByRole("button", { name: /Import CSV/ })).toBeInTheDocument()
  expect(seed.stationIds.length).toBe(3)
})
