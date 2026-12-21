import { expect, test } from "vitest"
import { act, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { renderPage, signIn } from "./helpers"
import CyclesPage from "@/app/cycles/page"
import { fetchCycleTemplates } from "@/lib/api"

const settle = (ms = 300) => act(() => new Promise((r) => setTimeout(r, ms)))

test("admin creates, expands, edits and deletes a cycle template", async () => {
  await signIn("admin")
  const user = userEvent.setup({ pointerEventsCheck: 0 })
  await renderPage(<CyclesPage />, { path: "/cycles" })
  await screen.findByText("Screwing", {}, { timeout: 10000 })

  await user.click(screen.getByText("Screwing"))
  expect(await screen.findByText("Pick part")).toBeInTheDocument()
  await user.click(screen.getByText("Screwing"))
  await user.click(screen.getByRole("button", { name: "Refresh" }))

  // Create with three steps (one added then removed again).
  await user.click(screen.getByRole("button", { name: /Create Template/ }))
  let dialog = await screen.findByRole("dialog")
  await user.type(within(dialog).getByLabelText("Template Name"), "UI Cycle")
  await user.clear(within(dialog).getByLabelText("Tolerance (%)"))
  await user.type(within(dialog).getByLabelText("Tolerance (%)"), "15")
  await user.click(within(dialog).getByRole("combobox"))
  await user.click((await screen.findAllByRole("option"))[1])
  for (let i = 0; i < 3; i++) await user.click(within(dialog).getByRole("button", { name: /Add Step/ }))
  const names = within(dialog).getAllByPlaceholderText("Step name")
  await user.type(names[0], "Load")
  await user.type(names[1], "Fasten")
  await user.type(names[2], "Check")
  await user.click(within(dialog).getAllByRole("button").filter((b) => !b.textContent && !b.hasAttribute("disabled")).at(-2)!)
  await user.click(within(dialog).getByRole("button", { name: /Create Template/ }))
  await waitFor(async () => expect((await fetchCycleTemplates()).some((t) => t.template_name === "UI Cycle")).toBe(true))
  await screen.findByText("UI Cycle")

  // Edit: rename, change a step.
  const cardOf = (name: string) => screen.getByText(name).closest(".bg-card") as HTMLElement
  const [edit] = within(cardOf("UI Cycle")).getAllByRole("button")
  await user.click(edit)
  dialog = await screen.findByRole("dialog")
  await settle()
  const name = within(dialog).getByLabelText("Template Name")
  await user.clear(name)
  await user.type(name, "UI Cycle 2")
  await user.click(within(dialog).getByRole("button", { name: /Add Step/ }))
  const steps = within(dialog).getAllByPlaceholderText("Step name")
  await user.type(steps.at(-1)!, "Extra")
  await user.click(within(dialog).getByRole("button", { name: /Save Changes/ }))
  await screen.findByText("UI Cycle 2", {}, { timeout: 10000 })

  // Create with an empty name is refused by the browser; cancel instead.
  await user.click(screen.getByRole("button", { name: /Create Template/ }))
  await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }))

  // Delete: cancel first, then confirm.
  const del = within(cardOf("UI Cycle 2")).getAllByRole("button")[1]
  await user.click(del)
  await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }))
  await user.click(del)
  await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete" }))
  await waitFor(() => expect(screen.queryByText("UI Cycle 2")).not.toBeInTheDocument())
  expect(screen.getByText("Screwing")).toBeInTheDocument()
})

test("a viewer can read templates but not change them", async () => {
  await signIn("viewer")
  await renderPage(<CyclesPage />, { path: "/cycles" })
  await screen.findByText("Screwing", {}, { timeout: 10000 })
  expect(screen.queryByRole("button", { name: /Create Template/ })).not.toBeInTheDocument()
})

test("signed-out API failure shows the error", async () => {
  await signIn("admin")
  const real = globalThis.fetch
  globalThis.fetch = (async (u: any, i: any) => (String(u).includes("cycle-templates") ? new Response("{}", { status: 500 }) : real(u, i))) as any
  try {
    await renderPage(<CyclesPage />, { path: "/cycles" })
    expect(await screen.findByText(/Failed to load cycle templates/, {}, { timeout: 10000 })).toBeInTheDocument()
  } finally {
    globalThis.fetch = real
  }
})
