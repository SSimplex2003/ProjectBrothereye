// Route tests for the data API (server.js): every endpoint's success, validation
// and not-found paths for one organization, against a real API and database.
import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { startApi, startDatabase, startFakeAi } from "../support/stack.mjs"
import { Client } from "../support/client.mjs"

let db, ai, api, admin, viewer, org
const today = new Date().toISOString().slice(0, 10)
const q = (sql, params) => db.db.query(sql, params)

before(async () => {
  db = await startDatabase()
  ai = await startFakeAi()
  api = await startApi(db.env, { AI_SERVER_URL: ai.url })
  admin = new Client(api.base)
  const r = await admin.register("Routes Org", "routes-admin@example.com")
  assert.equal(r.status, 201, JSON.stringify(r.data))
  org = r.data.user.organization.id
  viewer = await admin.inviteViewer("routes-viewer@example.com")
  assert.ok(viewer.user, "viewer joined")
})

after(async () => {
  await api?.stop()
  await ai?.stop()
  await db?.stop()
})

describe("health and unknown routes", () => {
  test("health answers without a session", async () => {
    const r = await new Client(api.base).req("GET", "/api/health")
    assert.equal(r.status, 200)
  })
  test("unknown API path is a JSON 404", async () => {
    const r = await admin.req("GET", "/api/does-not-exist")
    assert.equal(r.status, 404)
    assert.equal(r.data.error, "Not found")
  })
})

describe("cameras (/api/cameras)", () => {
  let cam
  test("validation", async () => {
    for (const [body, re] of [
      [{ name: "x" }, /required/],
      [{ name: "bad/name", stream_url: "rtsp://10.0.0.5/a" }, /letters, digits/],
      [{ name: "cam1", stream_url: "ftp://10.0.0.5/a" }, /rtsp/],
      [{ name: "cam1", stream_url: "rtsp://127.0.0.1/a" }, /./],
      [{ name: "cam1", stream_url: "rtsp://10.0.0.5/a", mode: "flash" }, /mode/],
    ]) {
      const r = await admin.req("POST", "/api/cameras", body)
      assert.equal(r.status, 400, JSON.stringify(body))
      assert.match(r.data.error, re)
    }
  })
  test("create, read, list, duplicate", async () => {
    let r = await admin.req("POST", "/api/cameras", { name: "cam1", stream_url: "rtsp://10.0.0.5/a", location: "Line 1", notes: "n" })
    assert.equal(r.status, 201, JSON.stringify(r.data))
    cam = r.data
    r = await admin.req("POST", "/api/cameras", { name: "cam1", stream_url: "rtsp://10.0.0.5/b" })
    assert.equal(r.status, 400)
    assert.match(r.data.error, /already exists/)
    r = await admin.req("GET", "/api/cameras")
    assert.ok(r.data.some((c) => c.id === cam.id && c.stream_url === "rtsp://10.0.0.5/a"))
    r = await admin.req("GET", `/api/cameras/${cam.id}`)
    assert.equal(r.data.name, "cam1")
    r = await admin.req("GET", "/api/cameras/999999")
    assert.equal(r.status, 404)
  })
  test("update: validation, rename, not found", async () => {
    let r = await admin.req("PUT", `/api/cameras/${cam.id}`, { name: "bad/name", stream_url: "rtsp://10.0.0.5/a" })
    assert.equal(r.status, 400)
    r = await admin.req("PUT", `/api/cameras/${cam.id}`, { name: "cam1", stream_url: "gopher://x" })
    assert.equal(r.status, 400)
    r = await admin.req("PUT", `/api/cameras/${cam.id}`, { name: "cam1", stream_url: "rtsp://localhost/a" })
    assert.equal(r.status, 400)
    r = await admin.req("PUT", `/api/cameras/${cam.id}`, { name: "cam1", stream_url: "rtsp://10.0.0.5/a", mode: "flash" })
    assert.equal(r.status, 400)
    r = await admin.req("PUT", `/api/cameras/${cam.id}`, { name: "cam1b", stream_url: "rtsp://10.0.0.6/a", mode: "hls", location: "L2" })
    assert.equal(r.status, 200, JSON.stringify(r.data))
    assert.equal(r.data.name, "cam1b")
    await admin.req("POST", "/api/cameras", { name: "cam2", stream_url: "rtsp://10.0.0.7/a" })
    r = await admin.req("PUT", `/api/cameras/${cam.id}`, { name: "cam2", stream_url: "rtsp://10.0.0.6/a" })
    assert.equal(r.status, 400, "renaming onto another camera's name")
    r = await admin.req("PUT", "/api/cameras/999999", { name: "zz", stream_url: "rtsp://10.0.0.6/a" })
    assert.equal(r.status, 404)
  })
  test("delete", async () => {
    let r = await admin.req("DELETE", "/api/cameras/999999")
    assert.equal(r.status, 404)
    const c = await admin.req("POST", "/api/cameras", { name: "to-delete", stream_url: "rtsp://10.0.0.9/a" })
    r = await admin.req("DELETE", `/api/cameras/${c.data.id}`)
    assert.equal(r.status, 200)
  })
})

describe("stations, shifts, cycle templates and steps", () => {
  let station, shift, tpl, step
  test("cycle templates", async () => {
    let r = await admin.req("POST", "/api/cycle-templates", {})
    assert.equal(r.status, 400)
    r = await admin.req("POST", "/api/cycle-templates", { station_type: "Assembly", template_name: "Screwing", tolerance_percent: 15 })
    assert.equal(r.status, 201, JSON.stringify(r.data))
    tpl = r.data
    r = await admin.req("GET", "/api/cycle-templates")
    assert.ok(r.data.some((t) => t.id === tpl.id))
    r = await admin.req("GET", "/api/cycle-templates?station_type=Assembly")
    assert.equal(r.status, 200)
    r = await admin.req("PUT", `/api/cycle-templates/${tpl.id}`, { template_name: "Screwing v2", tolerance_percent: 20, station_type: "Assembly" })
    assert.equal(r.status, 200)
    r = await admin.req("PUT", "/api/cycle-templates/999999", { template_name: "x" })
    assert.equal(r.status, 404)
  })
  test("cycle steps", async () => {
    let r = await admin.req("POST", `/api/cycle-templates/${tpl.id}/steps`, {})
    assert.equal(r.status, 400)
    r = await admin.req("POST", `/api/cycle-templates/${tpl.id}/steps`, { step_name: "Pick", expected_seconds: 10, step_order: 1 })
    assert.equal(r.status, 201, JSON.stringify(r.data))
    step = r.data
    await admin.req("POST", `/api/cycle-templates/${tpl.id}/steps`, { step_name: "Screw", expected_seconds: 30, step_order: 2 })
    r = await admin.req("POST", "/api/cycle-templates/999999/steps", { step_name: "x", expected_seconds: 1, step_order: 1 })
    assert.ok([400, 404].includes(r.status))
    r = await admin.req("GET", `/api/cycle-templates/${tpl.id}/steps`)
    assert.equal(r.data.length, 2)
    r = await admin.req("PUT", `/api/cycle-steps/${step.id}`, { step_name: "Pick part", expected_seconds: 12, step_order: 1 })
    assert.equal(r.status, 200)
    r = await admin.req("PUT", "/api/cycle-steps/999999", { step_name: "x", expected_seconds: 1, step_order: 1 })
    assert.equal(r.status, 404)
  })
  test("stations", async () => {
    let r = await admin.req("POST", "/api/stations", {})
    assert.equal(r.status, 400)
    r = await admin.req("POST", "/api/stations", { name: "S1", station_type: "Assembly", camera_stream_url: "http://evil/x" })
    assert.equal(r.status, 400)
    r = await admin.req("POST", "/api/stations", { name: "S1", station_type: "Assembly", camera_stream_url: "/api/stream/video/nope" })
    assert.equal(r.status, 400)
    r = await admin.req("POST", "/api/stations", { name: "S1", station_type: "Assembly", camera_id: 999999 })
    assert.equal(r.status, 400)
    r = await admin.req("POST", "/api/stations", {
      name: "S1",
      station_type: "Assembly",
      cycle_template_id: tpl.id,
      camera_stream_url: "/api/stream/video/cam2",
      notes: "line",
      expected_operator_name: "Ana",
    })
    assert.equal(r.status, 201, JSON.stringify(r.data))
    station = r.data
    r = await admin.req("POST", "/api/stations", { name: "S1", station_type: "Assembly" })
    assert.equal(r.status, 400, "duplicate name")
    r = await admin.req("GET", "/api/stations")
    assert.ok(r.data.some((s) => s.id === station.id && s.template_name === "Screwing v2"))
    r = await admin.req("GET", `/api/stations/${station.id}`)
    assert.equal(r.data.expected_cycle_seconds, "42")
    r = await admin.req("GET", "/api/stations/999999")
    assert.equal(r.status, 404)
    r = await admin.req("PUT", `/api/stations/${station.id}`, { name: "S1", station_type: "Assembly", is_active: true, cycle_template_id: tpl.id, camera_mode: "mjpeg" })
    assert.equal(r.status, 200, JSON.stringify(r.data))
    r = await admin.req("PUT", `/api/stations/${station.id}`, { name: "S1", camera_id: 999999 })
    assert.equal(r.status, 400)
    r = await admin.req("PUT", "/api/stations/999999", { name: "S9", station_type: "Assembly" })
    assert.equal(r.status, 404)
  })
  test("shifts", async () => {
    let r = await admin.req("POST", "/api/shifts", { shift_name: "x" })
    assert.equal(r.status, 400)
    r = await admin.req("POST", "/api/shifts", { shift_name: "All day", start_time: "00:00:00", end_time: "23:59:59" })
    assert.equal(r.status, 201, JSON.stringify(r.data))
    shift = r.data
    r = await admin.req("GET", "/api/shifts")
    assert.ok(r.data.some((s) => s.id === shift.id))
    r = await admin.req("PUT", `/api/shifts/${shift.id}`, { shift_name: "All day", start_time: "00:00:00", end_time: "23:59:59" })
    assert.equal(r.status, 200)
    r = await admin.req("PUT", "/api/shifts/999999", { shift_name: "x", start_time: "01:00", end_time: "02:00" })
    assert.equal(r.status, 404)
  })
  test("planning", async () => {
    let r = await admin.req("POST", "/api/planning", { plan_date: today })
    assert.equal(r.status, 400)
    r = await admin.req("POST", "/api/planning", { plan_date: "18-12-2026", shift_id: shift.id, station_id: station.id })
    assert.equal(r.status, 400)
    r = await admin.req("POST", "/api/planning", { plan_date: today, shift_id: 999999, station_id: station.id, worker_name: "Ana" })
    assert.equal(r.status, 400)
    r = await admin.req("POST", "/api/planning", { plan_date: today, shift_id: shift.id, station_id: station.id, worker_name: "Ana" })
    assert.ok([200, 201].includes(r.status), JSON.stringify(r.data))
    r = await admin.req("POST", "/api/planning", { plan_date: today, shift_id: shift.id, station_id: station.id, worker_name: "Ana B" })
    assert.ok([200, 201].includes(r.status), "re-assigning the same slot")
    const plan = r.data
    r = await admin.req("GET", `/api/planning?date=${today}`)
    assert.ok(r.data.length >= 1)
    r = await admin.req("GET", "/api/planning")
    assert.equal(r.status, 400)
    r = await admin.req("GET", "/api/planning?date=yesterday")
    assert.equal(r.status, 400)
    r = await admin.req("DELETE", "/api/planning/999999")
    assert.equal(r.status, 404)
    r = await admin.req("DELETE", `/api/planning/${plan.id}`)
    assert.equal(r.status, 200)
    await admin.req("POST", "/api/planning", { plan_date: today, shift_id: shift.id, station_id: station.id, worker_name: "Ana" })
  })
  test("delete order: step, template, shift, station", async () => {
    const s2 = await admin.req("POST", "/api/stations", { name: "S-del", station_type: "Assembly" })
    let r = await admin.req("DELETE", `/api/stations/${s2.data.id}`)
    assert.equal(r.status, 200)
    r = await admin.req("DELETE", "/api/stations/999999")
    assert.equal(r.status, 404)
    const sh = await admin.req("POST", "/api/shifts", { shift_name: "Del", start_time: "01:00", end_time: "02:00" })
    r = await admin.req("DELETE", `/api/shifts/${sh.data.id}`)
    assert.equal(r.status, 200)
    r = await admin.req("DELETE", "/api/shifts/999999")
    assert.equal(r.status, 404)
    const t = await admin.req("POST", "/api/cycle-templates", { station_type: "X", template_name: "Del" })
    const st = await admin.req("POST", `/api/cycle-templates/${t.data.id}/steps`, { step_name: "a", expected_seconds: 1, step_order: 1 })
    r = await admin.req("DELETE", `/api/cycle-steps/${st.data.id}`)
    assert.equal(r.status, 200)
    r = await admin.req("DELETE", "/api/cycle-steps/999999")
    assert.equal(r.status, 404)
    r = await admin.req("DELETE", `/api/cycle-templates/${t.data.id}`)
    assert.equal(r.status, 200)
    r = await admin.req("DELETE", "/api/cycle-templates/999999")
    assert.equal(r.status, 404)
  })
})

describe("workers, activity and summary", () => {
  before(async () => {
    // Registered operator Ana with status intervals written like the AI server writes them.
    const r = await admin.req("POST", "/api/operators", { display_name: "Ana" })
    assert.equal(r.status, 201, JSON.stringify(r.data))
    const t = (status, sql) => q(`SELECT * FROM be_operator_transition($1, $2, ${sql}, 'ai', 't', 0.9, NULL, NULL, NULL, 'ai')`, [r.data.id, status])
    await t("WORKING", "NOW() - INTERVAL '50 minutes'")
    await t("IDLE", "NOW() - INTERVAL '40 minutes'")
    await q("SELECT * FROM be_operator_transition($1, 'ON_BREAK', NOW() - INTERVAL '30 minutes', 'manual', 'b', NULL, NULL, NULL, NULL, 'u')", [r.data.id])
  })
  test("workers and current workers", async () => {
    let r = await admin.req("GET", "/api/workers")
    assert.equal(r.status, 200)
    assert.ok(JSON.stringify(r.data).includes("Ana"))
    r = await admin.req("GET", "/api/workers/current")
    assert.equal(r.status, 200)
    assert.ok(r.data.some((w) => w.worker_name === "Ana"))
  })
  test("activity", async () => {
    for (const p of ["", "?worker_name=Ana", "?worker_name=Ana&date=nope", "?worker_name=Ana&start_date=2026-01-01&end_date=bad"]) {
      const r = await admin.req("GET", `/api/activity${p}`)
      assert.equal(r.status, 400, p)
    }
    let r = await admin.req("GET", `/api/activity?worker_name=Ana&date=${today}`)
    assert.equal(r.status, 200)
    assert.equal(r.data.length, 3)
    r = await admin.req("GET", `/api/activity?worker_name=Ana&start_date=${today}&end_date=${today}`)
    assert.equal(r.status, 200)
  })
  test("summary", async () => {
    for (const p of ["", "?date=nope", "?start_date=2026-01-01&end_date=x"]) {
      const r = await admin.req("GET", `/api/summary${p}`)
      assert.equal(r.status, 400, p)
    }
    let r = await admin.req("GET", `/api/summary?date=${today}`)
    assert.equal(r.status, 200)
    r = await admin.req("GET", `/api/summary?start_date=${today}&end_date=${today}`)
    assert.equal(r.status, 200)
  })
})

describe("alerts", () => {
  test("recompute builds every planning alert kind once, from intervals and cycle logs", async () => {
    const st = (await admin.req("GET", "/api/stations")).data.find((s) => s.name === "S1")
    const shift = async (name, start, end) => (await admin.req("POST", "/api/shifts", { shift_name: name, start_time: start, end_time: end })).data
    const plan = (sh, worker_name) => admin.req("POST", "/api/planning", { plan_date: today, shift_id: sh.id, station_id: st.id, worker_name })
    const register = async (name) => (await admin.req("POST", "/api/operators", { display_name: name })).data.id
    const fresh = (id) => q("UPDATE operator_state_intervals SET last_evidence_ts = NOW() WHERE operator_id = $1 AND end_ts IS NULL", [id])
    // An all-day shift without an operator -> MissingOperator.
    await shift("Shadow", "00:00:00", "23:59:59")
    // Planned but never registered -> OperatorNotRegistered.
    await plan(await shift("AllDay1", "00:00:00", "23:59:59"), "Bo")
    // Registered and known to be away (fresh evidence) -> OperatorNotPresent.
    const cy = await register("Cy")
    await plan(await shift("AllDay2", "00:00:00", "23:59:59"), "Cy")
    await q("SELECT * FROM be_operator_transition($1, 'AWAY', NOW() - INTERVAL '2 minutes', 'ai', 'gone', 0.9, NULL, NULL, NULL, 'ai')", [cy])
    await fresh(cy)
    // Registered, camera offline -> unobservable: no OperatorNotPresent for Eve.
    const eve = await register("Eve")
    await plan(await shift("AllDay3", "00:00:00", "23:59:59"), "Eve")
    await q("SELECT * FROM be_operator_transition($1, 'CAMERA_OFFLINE', NOW() - INTERVAL '2 minutes', 'ai', 'cam', NULL, NULL, NULL, NULL, 'ai')", [eve])
    await fresh(eve)
    // A shift that ended at 00:00:01 with Dee WORKING since -> OvertimeAlert.
    const dee = await register("Dee")
    await plan(await shift("Early", "00:00:00", "00:00:01"), "Dee")
    await q("SELECT * FROM be_operator_transition($1, 'WORKING', NOW() - INTERVAL '3 minutes', 'ai', 'w', 0.9, 'screwing', NULL, NULL, 'ai')", [dee])
    await fresh(dee)
    // Ana (planned at S1, expected 40 s +-20 %): avg 53.75 s -> CycleTooSlow; 5 s x3 -> FastCycleRecord.
    await q(
      `INSERT INTO cycle_logs (camera_id, worker_name, action_type, cycle_count, duration_s, ts, organization_id) VALUES
        ('c', 'Ana', 'screwing', 1, 5, NOW(), $1), ('c', 'Ana', 'screwing', 2, 5, NOW(), $1),
        ('c', 'Ana', 'screwing', 3, 5, NOW(), $1), ('c', 'Ana', 'screwing', 4, 200, NOW(), $1)`,
      [org],
    )
    let r = await admin.req("POST", "/api/alerts/recompute?date=bad")
    assert.equal(r.status, 400)
    r = await admin.req("POST", `/api/alerts/recompute?date=${today}`)
    assert.equal(r.status, 200, JSON.stringify(r.data))
    assert.ok(r.data.alerts_created > 0)
    const again = await admin.req("POST", `/api/alerts/recompute?date=${today}`)
    assert.equal(again.data.alerts_created, 0, "no duplicates on a second run")
    r = await admin.req("POST", "/api/alerts/recompute")
    assert.equal(r.status, 200, "defaults to today")
    const alerts = (await admin.req("GET", `/api/alerts?date=${today}`)).data
    const kinds = new Set(alerts.map((a) => a.alert_type))
    for (const k of ["MissingOperator", "OperatorNotRegistered", "OperatorNotPresent", "OvertimeAlert", "CycleTooSlow", "FastCycleRecord"]) {
      assert.ok(kinds.has(k), `${k} in ${[...kinds]}`)
    }
    const notPresent = alerts.filter((a) => a.alert_type === "OperatorNotPresent").map((a) => a.worker_name)
    assert.deepEqual(notPresent, ["Cy"], "camera offline and manual break are not absence")
    for (const k of ["OperatorIdle", "DataStale"]) assert.ok(!kinds.has(k), `${k} is left to the AI and the watchdog`)
    assert.ok(alerts.find((a) => a.alert_type === "OvertimeAlert").message.includes("Dee"))
  })
  test("list, filter, create, status", async () => {
    let r = await admin.req("GET", "/api/alerts")
    assert.equal(r.status, 200)
    r = await admin.req("GET", `/api/alerts?date=${today}&status=Open`)
    assert.ok(r.data.length > 0)
    r = await admin.req("GET", "/api/alerts?date=nope")
    assert.equal(r.status, 400)
    for (const body of [{}, { plan_date: "x", alert_type: "Manual", severity: "Info", message: "m" }, { plan_date: today, alert_type: "Manual", severity: "Loud", message: "m" }]) {
      r = await admin.req("POST", "/api/alerts", body)
      assert.equal(r.status, 400, JSON.stringify(body))
    }
    r = await admin.req("POST", "/api/alerts", { plan_date: today, station_id: 999999, alert_type: "Manual", severity: "Info", message: "m" })
    assert.equal(r.status, 400)
    r = await admin.req("POST", "/api/alerts", { plan_date: today, alert_type: "Manual", severity: "Info", message: "Check line", worker_name: "Ana" })
    assert.equal(r.status, 201)
    const id = r.data.id
    r = await viewer.req("PUT", `/api/alerts/${id}/status`, { status: "Nope" })
    assert.equal(r.status, 400)
    r = await viewer.req("PUT", `/api/alerts/${id}/status`, { status: "Resolved" })
    assert.equal(r.status, 200)
    r = await admin.req("PUT", "/api/alerts/999999/status", { status: "Resolved" })
    assert.equal(r.status, 404)
  })
})

describe("planning CSV import", () => {
  const csv = (body, headers = {}) =>
    admin.req("POST", "/api/planning/import-csv", body, { raw: true, headers: { "Content-Type": "text/csv", "X-File-Name": "plan.csv", ...headers } })
  test("creates default shifts and stations for the admin", async () => {
    const fresh = new Client(api.base)
    await fresh.register("CSV Org", "csv-admin@example.com")
    const r = await fresh.req("POST", "/api/planning/import-csv", `Date,Operator Name,Station,Shift Number\r\n${today},Ana,New St,2\r\n${today},Bo,New St,evening\r\n,Cy,,1\r\n`, {
      raw: true,
      headers: { "Content-Type": "text/csv", "X-File-Name": "plan.csv" },
    })
    assert.equal(r.status, 200, JSON.stringify(r.data))
    assert.equal(r.data.stations_created, 1)
    assert.equal((await fresh.req("GET", "/api/shifts")).data.length, 3)
  })
  test("dry run and refusals", async () => {
    let r = await csv(`Date,Station\r\n${today},S1\r\n`)
    assert.equal(r.status, 200)
    r = await csv(`Date,Station\r\n${today},S1\r\n`, {}, true)
    r = await admin.req("POST", "/api/planning/import-csv?dry_run=1", `Date,Station\r\n${today},S1\r\n`, { raw: true, headers: { "Content-Type": "text/csv", "X-File-Name": "p.csv" } })
    assert.equal(r.status, 200)
    assert.equal(r.data.file, "p.csv")
    r = await csv("Date,Station\r\n")
    assert.equal(r.status, 400)
  })
})

describe("dashboard widgets", () => {
  let w1, w2
  test("default layout and create", async () => {
    let r = await admin.req("GET", "/api/dashboard/widgets")
    assert.equal(r.status, 200)
    r = await admin.req("POST", "/api/dashboard/widgets", {})
    assert.equal(r.status, 400)
    r = await admin.req("POST", "/api/dashboard/widgets", { widget_type: "teapot" })
    assert.equal(r.status, 400)
    w1 = (await admin.req("POST", "/api/dashboard/widgets", { widget_type: "stats", config: { a: 1 } })).data
    w2 = (await admin.req("POST", "/api/dashboard/widgets", { widget_type: "alerts_list", page_index: 1, position: 2 })).data
    assert.ok(w1.id && w2.id)
  })
  test("update, reorder, delete", async () => {
    let r = await admin.req("PUT", `/api/dashboard/widgets/${w1.id}`, { position: 3, config: { b: 2 } })
    assert.equal(r.status, 200)
    r = await admin.req("PUT", "/api/dashboard/widgets/999999", { position: 1 })
    assert.equal(r.status, 404)
    r = await viewer.req("PUT", `/api/dashboard/widgets/${w1.id}`, { position: 1 })
    assert.equal(r.status, 404, "another user's widget")
    r = await admin.req("PUT", "/api/dashboard/widgets/bulk-reorder", {})
    assert.equal(r.status, 400)
    r = await admin.req("PUT", "/api/dashboard/widgets/bulk-reorder", { widgets: [{ id: w1.id, page_index: 0, position: 1 }, { id: w2.id, page_index: 0, position: 0 }] })
    assert.equal(r.status, 200, JSON.stringify(r.data))
    r = await admin.req("DELETE", `/api/dashboard/widgets/${w2.id}`)
    assert.equal(r.status, 200)
    r = await admin.req("DELETE", "/api/dashboard/widgets/999999")
    assert.equal(r.status, 404)
  })
})
