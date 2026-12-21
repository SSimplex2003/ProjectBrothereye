// When the database fails mid-request every data route answers a plain 500
// (no SQL, table or stack in the response) and the API keeps running.
import { after, before, test } from "node:test"
import assert from "node:assert/strict"
import { startApi, startDatabase, startFakeAi } from "../support/stack.mjs"
import { Client } from "../support/client.mjs"

const TABLES = ["cameras", "activity_logs", "activity_state", "operator_state_intervals", "operators", "monitoring_settings", "break_sessions", "camera_heartbeats", "technical_incidents", "stations", "shifts", "station_plan", "cycle_templates", "cycle_steps", "alerts", "dashboard_widgets"]
let db, ai, api, admin
const today = new Date().toISOString().slice(0, 10)

before(async () => {
  db = await startDatabase()
  ai = await startFakeAi()
  api = await startApi(db.env, { AI_SERVER_URL: ai.url })
  admin = new Client(api.base)
  await admin.register("Broken Org", "broken-admin@example.com")
})

after(async () => {
  await api?.stop()
  await ai?.stop()
  await db?.stop()
})

const CALLS = [
  ["GET", "/api/me/operator"],
  ["POST", "/api/me/breaks/start", {}],
  ["POST", "/api/me/breaks/end", {}],
  ["GET", "/api/cameras"],
  ["GET", "/api/cameras/1"],
  ["POST", "/api/cameras", { name: "c1", stream_url: "rtsp://10.0.0.5/a" }],
  ["PUT", "/api/cameras/1", { name: "c1", stream_url: "rtsp://10.0.0.5/a" }],
  ["DELETE", "/api/cameras/1"],
  ["GET", "/api/workers"],
  ["GET", `/api/activity?worker_name=Ana&date=${today}`],
  ["GET", `/api/summary?date=${today}`],
  ["GET", "/api/stations"],
  ["GET", "/api/stations/1"],
  ["POST", "/api/stations", { name: "S1", station_type: "Assembly" }],
  ["PUT", "/api/stations/1", { name: "S1", station_type: "Assembly" }],
  ["DELETE", "/api/stations/1"],
  ["GET", "/api/shifts"],
  ["POST", "/api/shifts", { shift_name: "A", start_time: "06:00", end_time: "14:00" }],
  ["PUT", "/api/shifts/1", { shift_name: "A", start_time: "06:00", end_time: "14:00" }],
  ["DELETE", "/api/shifts/1"],
  ["GET", `/api/planning?date=${today}`],
  ["POST", "/api/planning", { plan_date: today, shift_id: 1, station_id: 1, worker_name: "Ana" }],
  ["DELETE", "/api/planning/1"],
  ["GET", "/api/cycle-templates"],
  ["POST", "/api/cycle-templates", { station_type: "A", template_name: "T" }],
  ["PUT", "/api/cycle-templates/1", { template_name: "T" }],
  ["DELETE", "/api/cycle-templates/1"],
  ["GET", "/api/cycle-templates/1/steps"],
  ["POST", "/api/cycle-templates/1/steps", { step_name: "a", expected_seconds: 1, step_order: 1 }],
  ["PUT", "/api/cycle-steps/1", { step_name: "a", expected_seconds: 1, step_order: 1 }],
  ["DELETE", "/api/cycle-steps/1"],
  ["GET", "/api/alerts"],
  ["PUT", "/api/alerts/1/status", { status: "Resolved" }],
  ["POST", `/api/alerts/recompute?date=${today}`],
  ["POST", "/api/alerts", { plan_date: today, alert_type: "Manual", severity: "Info", message: "m" }],
  ["GET", "/api/dashboard/widgets"],
  ["POST", "/api/dashboard/widgets", { widget_type: "stats" }],
  ["PUT", "/api/dashboard/widgets/bulk-reorder", { widgets: [{ id: 1, page_index: 0, position: 0 }] }],
  ["PUT", "/api/dashboard/widgets/1", { position: 1 }],
  ["DELETE", "/api/dashboard/widgets/1"],
  ["GET", "/api/stream/cameras"],
  ["GET", "/api/stream/health"],
  ["GET", "/api/operators"],
  ["POST", "/api/operators", { display_name: "Ana" }],
  ["PATCH", "/api/operators/1", { display_name: "Ana" }],
  ["DELETE", "/api/operators/1"],
  ["GET", "/api/operators/1/summary"],
  ["GET", "/api/operators/1/timeline"],
  ["GET", "/api/operators/1/transitions"],
  ["GET", "/api/operators/1/actions"],
  ["GET", "/api/operators/1/breaks"],
  ["POST", "/api/operators/1/breaks/start", {}],
  ["POST", "/api/operators/1/breaks/end", {}],
  ["POST", "/api/operators/1/check-out", {}],
  ["POST", "/api/operators/1/corrections", { start_ts: "2026-01-01T08:00:00Z", end_ts: "2026-01-01T09:00:00Z", status: "IDLE", reason: "test" }],
  ["PUT", "/api/breaks/1", { action: "reject" }],
  ["GET", "/api/monitoring-settings"],
  ["PUT", "/api/monitoring-settings", { idle_after_s: 20 }],
  ["GET", "/api/system/health"],
]

test("every data route fails closed with a plain 500", async () => {
  for (const t of TABLES) await db.db.exec(`ALTER TABLE ${t} RENAME TO ${t}_gone`)
  try {
    for (const [method, path, body] of CALLS) {
      const r = await admin.req(method, path, body)
      assert.ok(r.status >= 500, `${method} ${path} -> ${r.status} ${r.text.slice(0, 120)}`)
      assert.ok(!/relation|_gone|SELECT|at .*\.js/i.test(r.text), `${method} ${path} leaks: ${r.text.slice(0, 200)}`)
    }
    // Live operators degrade to an empty list (the UI shows "No operators found").
    const live = await admin.req("GET", "/api/workers/current")
    assert.deepEqual([live.status, live.data], [200, []])
    const csv = await admin.req("POST", "/api/planning/import-csv", `Date,Station\r\n${today},S1\r\n`, { raw: true, headers: { "Content-Type": "text/csv", "X-File-Name": "p.csv" } })
    assert.ok(csv.status >= 500, `import -> ${csv.status}`)
  } finally {
    for (const t of TABLES) await db.db.exec(`ALTER TABLE ${t}_gone RENAME TO ${t}`)
  }
  const r = await admin.req("GET", "/api/stations")
  assert.equal(r.status, 200, "the API recovers once the database is back")
})
