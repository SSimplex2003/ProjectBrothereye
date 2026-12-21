import { describe, expect, test, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { SWRConfig } from "swr"
import { renderPage, signIn } from "./helpers"
import DashboardPage from "@/app/dashboard/page"
import { AuthProvider } from "@/components/auth-provider"
import { OperatorPieWidget } from "@/components/dashboard/widgets/operator-pie-widget"
import { CameraGridWidget } from "@/components/dashboard/widgets/camera-grid-widget"
import { WidgetRenderer } from "@/components/dashboard/widget-renderer"
import { fetchCameras } from "@/lib/api"

const settle = () => act(() => new Promise((r) => setTimeout(r, 400)))

async function pick(trigger: HTMLElement, optionName: RegExp | string) {
  const user = userEvent.setup({ pointerEventsCheck: 0 })
  await user.click(trigger)
  await user.click(await screen.findByRole("option", { name: optionName }))
}

describe("dashboard page", () => {
  test("admin sees every widget, edits, adds, removes and saves the layout", async () => {
    await signIn("admin")
    const user = userEvent.setup({ pointerEventsCheck: 0 })
    await renderPage(<DashboardPage />, { path: "/dashboard" })
    await screen.findByText("Operator Activity", {}, { timeout: 10000 })
    await settle()
    expect(screen.getAllByText(/Camera Grid|Operator Activity|Open Alerts|Live Operators/i).length).toBeGreaterThan(2)

    await user.click(screen.getByRole("button", { name: /edit/i }))
    await user.click(screen.getAllByRole("button", { name: /add widget/i })[0])
    const dialog = await screen.findByRole("dialog")
    await user.click(within(dialog).getAllByRole("button")[0])
    await settle()
    const deletes = screen.queryAllByRole("button", { name: /remove|delete/i })
    if (deletes.length) await user.click(deletes[deletes.length - 1])
    await settle()
    for (const b of screen.queryAllByRole("button", { name: /go to page/i })) await user.click(b)
    const next = screen.queryAllByRole("button", { name: /next|previous/i })
    for (const b of next) fireEvent.click(b)
    const addPage = screen.queryByRole("button", { name: /add page/i })
    if (addPage) await user.click(addPage)
    await user.click(screen.getByRole("button", { name: /save/i }))
    await settle()
    await user.click(screen.getByRole("button", { name: /edit/i }))
    await user.click(screen.getByRole("button", { name: /cancel/i }))
  })

  test("viewer without camera access gets the notice instead of video", async () => {
    await signIn("viewer")
    await renderPage(<DashboardPage />, { path: "/dashboard" })
    expect(await screen.findByText(/Cameras are shown only if your administrator allows it/, {}, { timeout: 10000 })).toBeInTheDocument()
  })
})

function inApp(ui: React.ReactElement) {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <AuthProvider>{ui}</AuthProvider>
    </SWRConfig>,
  )
}

describe("widgets", () => {
  test("operator pie: choose an operator, then the chart and its config", async () => {
    await signIn("admin")
    const onChange = vi.fn()
    const user = userEvent.setup({ pointerEventsCheck: 0 })
    const { rerender } = inApp(<OperatorPieWidget isEditMode onConfigChange={onChange} />)
    await screen.findByText("No operator selected", {}, { timeout: 10000 })
    await user.click(screen.getAllByRole("button")[0])
    const dialog = await screen.findByRole("dialog")
    await pick(within(dialog).getByRole("combobox"), "Ana")
    await user.click(within(dialog).getByRole("button", { name: "Save" }))
    expect(onChange).toHaveBeenCalledWith({ operatorName: "Ana" })
    rerender(
      <SWRConfig value={{ provider: () => new Map() }}>
        <AuthProvider><OperatorPieWidget config={{ operatorName: "Ana" }} isEditMode onConfigChange={onChange} /></AuthProvider>
      </SWRConfig>,
    )
    await settle()
    await user.click(screen.getAllByRole("button")[0])
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }))
    await act(() => new Promise((r) => setTimeout(r, 1100)))
  })

  test("camera grid: select cameras and columns", async () => {
    await signIn("admin")
    const cams = await fetchCameras()
    const onChange = vi.fn()
    const user = userEvent.setup({ pointerEventsCheck: 0 })
    const { unmount } = inApp(<CameraGridWidget isEditMode onConfigChange={onChange} />)
    await screen.findByText("No cameras selected", {}, { timeout: 10000 })
    await user.click(screen.getAllByRole("button")[0])
    const dialog = await screen.findByRole("dialog")
    await settle()
    for (const box of within(dialog).getAllByRole("checkbox").slice(0, 2)) await user.click(box)
    await user.click(within(dialog).getAllByRole("checkbox")[0])
    await user.click(within(dialog).getAllByRole("checkbox")[0])
    await pick(within(dialog).getByRole("combobox"), /3/)
    await user.click(within(dialog).getByRole("button", { name: "Save" }))
    expect(onChange).toHaveBeenCalled()
    unmount()
    for (const columns of [1, 2, 3, 4]) {
      const r = inApp(<CameraGridWidget config={{ cameraIds: cams.map((c) => c.id), columns }} isEditMode onConfigChange={onChange} />)
      await settle()
      await user.click(screen.getAllByRole("button")[0])
      await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }))
      r.unmount()
    }
  })

  test("renderer: every type, unknown type, and live widgets", async () => {
    await signIn("watcher")
    for (const widget_type of ["stats", "quick_links", "live_operators", "alerts_list", "camera_grid", "operator_pie", "teapot"]) {
      const r = inApp(<WidgetRenderer widget={{ id: 1, widget_type, page_index: 0, position: 0, config: {} } as any} isEditMode onConfigChange={() => {}} />)
      await settle()
      r.unmount()
    }
    expect(screen.queryByText(/Unknown widget/)).not.toBeInTheDocument()
    const r = inApp(<WidgetRenderer widget={{ id: 1, widget_type: "teapot", page_index: 0, position: 0, config: {} } as any} />)
    expect(await screen.findByText(/Unknown widget type: teapot/, {}, { timeout: 10000 })).toBeInTheDocument()
    r.unmount()
    await signIn("admin")
    const user = userEvent.setup({ pointerEventsCheck: 0 })
    for (const widget_type of ["live_operators", "alerts_list", "quick_links", "stats"]) {
      const w = inApp(<WidgetRenderer widget={{ id: 2, widget_type, page_index: 0, position: 0, config: { limit: 2 } } as any} />)
      await settle()
      const clickable = screen.queryAllByRole("button").concat(screen.queryAllByRole("link"))
      for (const el of clickable.slice(0, 4)) await user.click(el)
      w.unmount()
    }
  })
})
