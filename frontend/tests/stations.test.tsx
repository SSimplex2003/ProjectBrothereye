import { expect, test } from "vitest"
import { screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { choose, renderPage, seed, settle, signIn } from "./helpers"
import StationsPage from "@/app/stations/page"
import StationDetailPage from "@/app/stations/[id]/page"
import { createCycleStep, createCycleTemplate, fetchStations, updateStation } from "@/lib/api"

const cardOf = (name: string) => screen.getByText(name).closest(".bg-card") as HTMLElement

test("admin adds, edits and deletes a station", async () => {
  await signIn("admin")
  const user = userEvent.setup({ pointerEventsCheck: 0 })
  await renderPage(<StationsPage />, { path: "/stations" })
  await screen.findByText("Station A", {}, { timeout: 10000 })
  await user.click(screen.getByRole("button", { name: "Refresh" }))

  await user.click(screen.getByRole("button", { name: /Add Station/ }))
  let dialog = await screen.findByRole("dialog")
  await user.type(within(dialog).getByLabelText("Name"), "UI Station")
  await choose(user, dialog, 0, 1)
  await choose(user, dialog, 1, /Screwing/)
  await choose(user, dialog, 2, /Line1/)
  for (const sw of within(dialog).getAllByRole("switch")) await user.click(sw)
  await user.type(within(dialog).getByLabelText("Notes"), "made in a test")
  await user.type(within(dialog).getByLabelText(/Expected Operator/), "Cy")
  await user.click(within(dialog).getByRole("button", { name: "Create Station" }))
  await screen.findByText("UI Station", {}, { timeout: 10000 })

  // Duplicate name: the API error is shown in the form.
  await user.click(screen.getByRole("button", { name: /Add Station/ }))
  dialog = await screen.findByRole("dialog")
  await user.type(within(dialog).getByLabelText("Name"), "Station A")
  await user.click(within(dialog).getByRole("button", { name: "Create Station" }))
  await within(dialog).findByText(/exists|already|Failed/i, {}, { timeout: 10000 })
  await user.click(within(dialog).getByRole("button", { name: "Cancel" }))

  await user.click(within(cardOf("UI Station")).getAllByRole("button")[0])
  dialog = await screen.findByRole("dialog")
  const name = within(dialog).getByLabelText("Name")
  await user.clear(name)
  await user.type(name, "UI Station 2")
  await choose(user, dialog, 2, 0)
  await user.click(within(dialog).getByRole("button", { name: "Save Changes" }))
  await screen.findByText("UI Station 2", {}, { timeout: 10000 })

  const del = within(cardOf("UI Station 2")).getAllByRole("button")[1]
  await user.click(del)
  await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }))
  await user.click(del)
  await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete" }))
  await waitFor(async () => expect((await fetchStations()).some((s) => s.name.startsWith("UI Station"))).toBe(false))
})

test("station detail: admin and viewer", async () => {
  const id = String(seed.stationIds[0])
  for (const who of ["admin", "watcher", "viewer"] as const) {
    await signIn(who)
    const user = userEvent.setup({ pointerEventsCheck: 0 })
    const { unmount } = await renderPage(<StationDetailPage params={Promise.resolve({ id })} />, { path: `/stations/${id}`, params: { id } })
    await screen.findAllByText(/Station A/, {}, { timeout: 10000 })
    await settle(600)
    for (const tab of screen.queryAllByRole("tab")) {
      await user.click(tab)
      await settle(200)
    }
    const date = document.querySelector('input[type="date"]') as HTMLInputElement | null
    if (date) {
      const { fireEvent } = await import("@testing-library/react")
      fireEvent.change(date, { target: { value: "2026-01-05" } })
      await settle()
      fireEvent.change(date, { target: { value: seed.today } })
    }
    for (const b of screen.queryAllByRole("button").filter((b) => /Refresh|Previous|Next|Today|Export/i.test(b.textContent || ""))) {
      await user.click(b)
      await settle(150)
    }
    for (const combo of screen.queryAllByRole("combobox").slice(0, 2)) {
      await user.click(combo)
      const opts = screen.queryAllByRole("option")
      if (opts.length) await user.click(opts[opts.length - 1])
      await settle(200)
    }
    unmount()
  }
  await signIn("admin")
  const { unmount } = await renderPage(<StationDetailPage params={Promise.resolve({ id: "999999" })} />, { path: "/stations/999999", params: { id: "999999" } })
  await screen.findByText(/not found|Failed|doesn't exist|No station/i, {}, { timeout: 10000 })
  unmount()
})


test("station detail: admin edits the cycle steps of the assigned template", async () => {
  await signIn("admin")
  const user = userEvent.setup({ pointerEventsCheck: 0 })
  const id = seed.stationIds[0]
  const tpl = await createCycleTemplate({ station_type: "Assembly", template_name: "Steps UI", tolerance_percent: 10 } as any)
  await createCycleStep(tpl.id, { step_name: "Pick part", expected_seconds: 12, step_order: 1 })
  await updateStation(id, { cycle_template_id: tpl.id })
  const { unmount } = await renderPage(<StationDetailPage params={Promise.resolve({ id: String(id) })} />, { path: `/stations/${id}`, params: { id: String(id) } })
  await screen.findByText("Pick part", {}, { timeout: 10000 })

  // Add a step.
  await user.click(screen.getByRole("button", { name: /Add Step/ }))
  await user.type(screen.getByPlaceholderText("Step name"), "Tighten")
  await user.type(screen.getByPlaceholderText("Seconds"), "30")
  const addRow = screen.getByPlaceholderText("Step name").closest("tr") as HTMLElement
  await user.click(within(addRow).getAllByRole("button")[0])
  await screen.findByText("Tighten", {}, { timeout: 10000 })

  // Edit the first step's name (saved on blur), then leave edit mode.
  const pickRow = screen.getByText("Pick part").closest("tr") as HTMLElement
  await user.click(within(pickRow).getAllByRole("button")[0])
  const nameInput = within(pickRow).getAllByRole("textbox")[0]
  await user.clear(nameInput)
  await user.type(nameInput, "Pick housing")
  await user.tab()
  await screen.findByText("Pick housing", {}, { timeout: 10000 })

  // Delete the added step; cancel an empty add.
  const tightenRow = screen.getByText("Tighten").closest("tr") as HTMLElement
  await user.click(within(tightenRow).getAllByRole("button")[1])
  await waitFor(() => expect(screen.queryByText("Tighten")).not.toBeInTheDocument(), { timeout: 10000 })
  await user.click(screen.getByRole("button", { name: /Add Step/ }))
  const emptyRow = screen.getByPlaceholderText("Step name").closest("tr") as HTMLElement
  await user.click(within(emptyRow).getAllByRole("button")[0])          // nothing typed: ignored
  await user.click(within(emptyRow).getAllByRole("button")[1])          // cancel
  await settle(200)
  unmount()
  await updateStation(id, { cycle_template_id: null })
})
