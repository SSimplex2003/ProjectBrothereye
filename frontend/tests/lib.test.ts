// The browser API clients (lib/api.ts, lib/auth-client.ts, lib/stream-server.ts)
// against the real test API: success paths and the errors they turn into.
import { beforeEach, describe, expect, test, vi } from "vitest"
import * as api from "@/lib/api"
import * as auth from "@/lib/auth-client"
import * as stream from "@/lib/stream-server"
import * as utils from "@/lib/utils"
import { seed, signIn } from "./helpers"

const T = seed.today
const fails = async (p: Promise<unknown>, re?: RegExp) => {
  const e = await p.then(() => null, (err) => err)
  expect(e, "expected a rejection").toBeInstanceOf(Error)
  if (re) expect(String(e.message)).toMatch(re)
}

describe("lib/api as admin", () => {
  beforeEach(() => signIn("admin"))

  test("workers, activity, summary", async () => {
    expect(await api.fetchWorkers()).toEqual(expect.arrayContaining(["Ana", "Bo"]))
    expect((await api.fetchCurrentWorkers()).length).toBeGreaterThan(0)
    expect((await api.fetchActivity("Ana", T)).length).toBeGreaterThan(0)
    expect(Array.isArray(await api.fetchActivity("Ana", T, T))).toBe(true)
    expect(Array.isArray(await api.fetchSummary(T))).toBe(true)
    expect(Array.isArray(await api.fetchSummary(T, T))).toBe(true)
    await fails(api.fetchActivity("Ana", "bad"))
    await fails(api.fetchSummary("bad"))
  })

  test("cameras", async () => {
    const all = await api.fetchCameras()
    expect(all.length).toBeGreaterThanOrEqual(3)
    expect((await api.fetchCamera(all[0].id)).name).toBe(all[0].name)
    await fails(api.fetchCamera(999999))
    const c = await api.createCamera({ name: "LibCam", location: null, stream_url: "rtsp://10.0.0.40/a", mode: "mjpeg", notes: null })
    await fails(api.createCamera({ name: "LibCam", location: null, stream_url: "rtsp://10.0.0.40/a", mode: "mjpeg", notes: null }), /exists/)
    expect((await api.updateCamera(c.id, { name: "LibCam2", stream_url: "rtsp://10.0.0.41/a" })).name).toBe("LibCam2")
    await fails(api.updateCamera(999999, { name: "x", stream_url: "rtsp://10.0.0.41/a" }))
    await api.deleteCamera(c.id)
    await fails(api.deleteCamera(c.id))
  })

  test("stations, shifts, planning", async () => {
    expect((await api.fetchStations()).length).toBeGreaterThanOrEqual(3)
    expect((await api.fetchStation(seed.stationIds[0])).name).toBe("Station A")
    await fails(api.fetchStation(999999))
    const st = await api.createStation({ name: "Lib St", station_type: "Assembly" } as any)
    await fails(api.createStation({ name: "Lib St", station_type: "Assembly" } as any))
    expect((await api.updateStation(st.id, { name: "Lib St 2", station_type: "Assembly" })).name).toBe("Lib St 2")
    await fails(api.updateStation(999999, { name: "x" }))
    const sh = await api.createShift({ shift_name: "Lib", start_time: "01:00", end_time: "02:00" } as any)
    await fails(api.createShift({ shift_name: "" } as any))
    await api.updateShift(sh.id, { shift_name: "Lib2", start_time: "01:00", end_time: "02:00" })
    await fails(api.updateShift(999999, { shift_name: "x", start_time: "01:00", end_time: "02:00" }))
    expect((await api.fetchShifts()).some((s) => s.id === sh.id)).toBe(true)
    const plan = await api.createOrUpdatePlanning({ plan_date: T, shift_id: sh.id, station_id: st.id, worker_name: "Cy" } as any)
    await fails(api.createOrUpdatePlanning({ plan_date: "bad", shift_id: sh.id, station_id: st.id } as any))
    expect((await api.fetchPlanning(T)).some((p) => p.id === plan.id)).toBe(true)
    await fails(api.fetchPlanning("bad"))
    await api.deletePlanning(plan.id)
    await fails(api.deletePlanning(plan.id))
    await api.deleteShift(sh.id)
    await fails(api.deleteShift(sh.id))
    await api.deleteStation(st.id)
    await fails(api.deleteStation(st.id))
  })

  test("CSV checks, preview and import", async () => {
    const csv = (name: string, body: string, type = "text/csv") => new File([body], name, { type })
    expect(api.checkCsvFile(csv("plan.csv", "x"))).toBeNull()
    expect(api.checkCsvFile(csv("../plan.csv", "x"))).toMatch(/plain name/)
    expect(api.checkCsvFile(csv("plan.csv", "x", "image/png"))).toMatch(/not a CSV/)
    expect(api.checkCsvFile(csv("plan.csv", ""))).toMatch(/empty/)
    expect(api.checkCsvFile(new File([new Uint8Array(api.CSV_MAX_BYTES + 1)], "big.csv", { type: "text/csv" }))).toMatch(/1 MB/)
    const good = csv("plan.csv", `Date,Operator Name,Station,Shift Number\n${T},Ana,Station A,1\n`)
    const pre = await api.previewPlanningCsv(good)
    expect(pre.rows.length).toBe(1)
    expect((await api.importPlanningCsv(good)).imported).toBe(1)
    await fails(api.importPlanningCsv(csv("p.csv", "Date,Who\nx,y\n")), /Missing column/)
    await fails(api.importPlanningCsv(csv("p.csv", `Date,Station\n${T},<b>\n`)))
    await fails(api.previewPlanningCsv(csv("bad name!.csv", "x")), /plain name/)
  })

  test("cycle templates and steps", async () => {
    const t = await api.createCycleTemplate({ station_type: "Lib", template_name: "LibT", tolerance_percent: 10 } as any)
    await fails(api.createCycleTemplate({} as any))
    expect((await api.fetchCycleTemplates()).some((x) => x.id === t.id)).toBe(true)
    expect(Array.isArray(await api.fetchCycleTemplates("Lib"))).toBe(true)
    await api.updateCycleTemplate(t.id, { template_name: "LibT2", station_type: "Lib" })
    await fails(api.updateCycleTemplate(999999, { template_name: "x" }))
    const s = await api.createCycleStep(t.id, { step_name: "a", expected_seconds: 5, step_order: 1 } as any)
    await fails(api.createCycleStep(t.id, {} as any))
    expect((await api.fetchCycleSteps(t.id)).length).toBe(1)
    await api.updateCycleStep(s.id, { step_name: "b", expected_seconds: 6, step_order: 1 })
    await fails(api.updateCycleStep(999999, { step_name: "b", expected_seconds: 6, step_order: 1 }))
    await api.deleteCycleStep(s.id)
    await fails(api.deleteCycleStep(s.id))
    await api.deleteCycleTemplate(t.id)
    await fails(api.deleteCycleTemplate(t.id))
  })

  test("alerts", async () => {
    const list = await api.fetchAlerts(T)
    expect(list.length).toBeGreaterThan(0)
    expect(Array.isArray(await api.fetchAlerts(T, "Open"))).toBe(true)
    expect(Array.isArray(await api.fetchAlerts())).toBe(true)
    await fails(api.fetchAlerts("bad"))
    const a = await api.createAlert({ plan_date: T, alert_type: "Manual", severity: "Info", message: "lib" } as any)
    await fails(api.createAlert({} as any))
    expect((await api.updateAlertStatus(a.id, "Acknowledged")).status).toBe("Acknowledged")
    await fails(api.updateAlertStatus(999999, "Resolved"))
    expect((await api.recomputeAlerts(T)).success).toBe(true)
    await fails(api.recomputeAlerts("bad"))
  })

  test("dashboard widgets", async () => {
    expect(Array.isArray(await api.fetchDashboardWidgets())).toBe(true)
    const w = await api.createDashboardWidget({ widget_type: "stats" } as any)
    await fails(api.createDashboardWidget({ widget_type: "teapot" } as any), /widget_type/)
    await api.updateDashboardWidget(w.id, { position: 5 } as any)
    await fails(api.updateDashboardWidget(999999, { position: 1 } as any))
    expect((await api.bulkReorderWidgets([{ id: w.id, page_index: 0, position: 0 }])).success).toBe(true)
    await api.deleteDashboardWidget(w.id)
    await fails(api.deleteDashboardWidget(w.id))
  })

  test("endpoints the API does not offer fail cleanly", async () => {
    await fails(api.fetchStationMetrics(T))
    await fails(api.fetchStationMetrics(T, 1))
    await fails(api.fetchOperatorSchedule("Ana", T))
    await fails(api.fetchOperatorCycleRecords("Ana"))
    await fails(api.fetchComplianceStatus(T))
    await fails(api.fetchComplianceStatus(T, 1))
    await fails(api.fetchOvertimeRecords(T))
  })
})

describe("lib/stream-server", () => {
  test("URLs and data", async () => {
    await signIn("admin")
    expect(stream.getStreamUrl("Line 1")).toBe("/api/stream/video/Line%201")
    expect(stream.getSnapshotUrl("Line1")).toContain("/api/stream/snapshot/Line1")
    expect(stream.viewerUrl(null)).toBeNull()
    expect(stream.viewerUrl("/api/stream/video/Line1")).toBe("/api/stream/video/Line1")
    expect(stream.viewerUrl("/api/stream/rtsp/Line1", "rtsp")).toContain("Line1")
    expect(stream.viewerUrl("http://evil.example/x")).toBeNull()
    expect((await stream.fetchStreamCameras()).map((c) => c.id)).toEqual(expect.arrayContaining(["Line1", "Line2"]))
    expect((await stream.fetchStreamEvents()).length).toBeGreaterThan(0)
    expect(Array.isArray(await stream.fetchStreamEvents("Line1"))).toBe(true)
    await signIn("viewer")
    await fails(stream.fetchStreamCameras())
    await fails(stream.fetchStreamEvents())
  })
})

describe("lib/auth-client", () => {
  test("roles and paths", () => {
    const admin = { role: "admin", camera_access: true } as any
    const viewer = { role: "viewer", camera_access: false } as any
    expect(auth.canEdit(admin)).toBe(true)
    expect(auth.canEdit(viewer)).toBe(false)
    expect(auth.canEdit(null)).toBe(false)
    expect(auth.canSeeCameras(viewer)).toBe(false)
    expect(auth.canSeeCameras({ ...viewer, camera_access: true })).toBe(true)
    expect(auth.canHandleAlerts(viewer)).toBe(true)
    expect(auth.canHandleAlerts(null)).toBe(false)
    expect(auth.isPublicPath("/invite")).toBe(true)
    expect(auth.isPublicPath("/dashboard")).toBe(false)
    expect(auth.ROLE_LABEL.viewer).toBe("Viewer")
  })

  test("sign in, organization, members, invites, viewer controls", async () => {
    await signIn(null)
    expect((await auth.getAuthConfig()).registration_open).toBeDefined()
    expect(await auth.fetchMe(true)).toBeNull()
    await fails(auth.login("admin@acme.test", "wrong-password-123", "admin"))
    const me = await auth.login("admin@acme.test", (await import("vitest")).inject("password") as string, "admin")
    expect(me.role).toBe("admin")
    expect((await auth.fetchMe(true))!.user.email).toBe("admin@acme.test")
    const org = await auth.getOrganization()
    expect(org.name).toBe("Acme Test Works")
    expect((await auth.renameOrganization("Acme Test Works")).name).toBe("Acme Test Works")
    await fails(auth.renameOrganization(""))
    const members = await auth.listMembers()
    expect(members.members.length).toBeGreaterThanOrEqual(3)
    const inv = await auth.inviteViewer("libnew@acme.test")
    expect(inv.invite_url).toContain("#token=")
    await fails(auth.inviteViewer("not-an-email"))
    const pending = (await auth.listMembers()).invitations.find((i: any) => i.email === "libnew@acme.test")!
    const token = inv.invite_url!.split("#token=")[1]
    const watcher = members.members.find((u: any) => u.email === "watcher@acme.test")!
    expect((await auth.setViewerCameraAccess(watcher.id, true)).can_view_cameras).toBe(true)
    expect((await auth.setViewerActive(watcher.id, true)).is_active).toBe(true)
    await fails(auth.setViewerActive(999999, false))
    await fails(auth.setViewerCameraAccess(999999, false))
    await fails(auth.removeViewer(999999))
    await fails(auth.revokeInvite(999999))
    await fails(auth.registerOrganization("Acme Test Works", "admin@acme.test", "Correct-Horse-Battery-9"))

    // The invited person accepts in a fresh browser.
    await signIn(null)
    expect((await auth.inspectInvite(token)).email).toBe("libnew@acme.test")
    await fails(auth.inspectInvite("A".repeat(64)))
    const viewer = await auth.acceptInvite(token, "Another-Strong-Pass-77")
    expect(viewer.role).toBe("viewer")
    await fails(auth.acceptInvite(token, "Another-Strong-Pass-77"), /./)
    expect(await auth.requestCameraAccess()).toBe("requested")
    await fails(auth.changePassword("wrong-current-pass", "Brand-New-Pass-88"))
    await auth.changePassword("Another-Strong-Pass-77", "Brand-New-Pass-88")
    const setup = await auth.startMfaSetup()
    expect(setup.otpauth_uri).toMatch(/^otpauth:/)
    await fails(auth.enableMfa("000000"))
    await fails(auth.disableMfa("000000"))
    await auth.logout()
    expect(await auth.fetchMe(true)).toBeNull()

    await signIn("admin")
    const gone = (await auth.listMembers()).members.find((u: any) => u.email === "libnew@acme.test")!
    await auth.removeViewer(gone.id)
    const inv2 = await auth.inviteViewer("librevoke@acme.test")
    const p2 = (await auth.listMembers()).invitations.find((i: any) => i.email === "librevoke@acme.test")!
    await auth.revokeInvite(p2.id)
    expect(inv2.invite_url).toBeTruthy()
    expect(pending).toBeTruthy()
    await auth.logout(true)
  })

  test("apiFetch: retries once on a stale CSRF token, 401 goes to /login", async () => {
    await signIn("admin")
    auth.setCsrfToken("stale-token")
    const res = await auth.apiFetch("/api/dashboard/widgets", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ widget_type: "stats" }) })
    expect(res.status).toBe(201)
    await signIn(null)
    window.location.pathname = "/stations"
    const assign = window.location.assign as any
    assign.mockClear()
    expect((await auth.apiFetch("/api/stations")).status).toBe(401)
    expect(assign).toHaveBeenCalledWith(expect.stringContaining("/login?next="))
    window.location.pathname = "/login"
    assign.mockClear()
    await auth.apiFetch("/api/stations")
    expect(assign).not.toHaveBeenCalled()
  })

  test("rate-limit message", async () => {
    const realFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async (u: any) =>
      String(u).includes("/csrf")
        ? new Response(JSON.stringify({ csrf_token: "x" }), { status: 200 })
        : new Response(JSON.stringify({ error: "Too many" }), { status: 429, headers: { "Retry-After": "120" } }),
    ) as any
    try {
      await fails(auth.login("a@b.c", "x", "admin"), /Try again in 2 minutes/)
      globalThis.fetch = vi.fn(async () => new Response("{}", { status: 503 })) as any
      await fails(auth.getAuthConfig())
      await fails(auth.login("a@b.c", "x", "admin"))
      globalThis.fetch = vi.fn(async () => { throw new Error("offline") }) as any
      expect(await auth.fetchMe(true)).toBeNull()
    } finally {
      globalThis.fetch = realFetch
    }
  })
})

describe("lib/utils", () => {
  test("formatting helpers", () => {
    expect(utils.cn("a", false && "b", "c")).toBe("a c")
    expect(utils.formatDuration(0)).toBe("0m")
    expect(utils.formatDuration(0.5)).toBe("1m")
    expect(utils.formatDuration(90)).toMatch(/h/)
    expect(utils.formatDuration(5)).toMatch(/m/)
    expect(utils.formatDateTime("2026-12-21T10:00:00Z")).toBeTruthy()
    expect(utils.formatTime("2026-12-21T10:00:00Z")).toBeTruthy()
    expect(utils.isStale(new Date(Date.now() - 10 * 60000).toISOString())).toBe(true)
    expect(utils.isStale(new Date().toISOString())).toBe(false)
    for (const mins of [0.2, 5, 70, 60 * 30]) {
      expect(utils.getElapsedTime(new Date(Date.now() - mins * 60000).toISOString())).toBeTruthy()
    }
  })
  test("downloadCSV escapes and neutralises formulas", () => {
    let blob: Blob | null = null
    URL.createObjectURL = ((b: Blob) => ((blob = b), "blob:x")) as any
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
    utils.downloadCSV([{ a: '=1+1', b: 'x,"y"', c: null }], "out.csv")
    utils.downloadCSV([], "empty.csv")
    expect(click).toHaveBeenCalledTimes(1)
    return blob!.text().then((t) => {
      expect(t.split("\n")[1].startsWith("'=1+1")).toBe(true)
      expect(t).toContain('"x,""y"""')
    })
  })
})
