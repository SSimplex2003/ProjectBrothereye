// Starts the real API on an in-memory PostgreSQL plus a fake AI server, and
// seeds one organization the dashboard tests render against.
import { startApi, startDatabase, startFakeAi } from "../backend/tests/support/stack.mjs"
import { Client, PASSWORD } from "../backend/tests/support/client.mjs"

const today = new Date().toISOString().slice(0, 10)

export default async function setup({ provide }) {
  const db = await startDatabase()
  const ai = await startFakeAi()
  const api = await startApi(db.env, {
    AI_SERVER_URL: ai.url,
    RATE_LOGIN_IP_MAX: "100000",
    RATE_LOGIN_EMAIL_MAX: "100000",
    RATE_API_PER_MIN: "1000000",
    RATE_INVITES_MAX: "100000",
    RATE_INVITE_TOKEN_IP_MAX: "100000",
    RATE_REGISTER_IP_MAX: "100000",
  })
  const admin = new Client(api.base)
  const reg = await admin.register("Acme Test Works", "admin@acme.test")
  if (reg.status !== 201) throw new Error("seed register failed: " + JSON.stringify(reg.data))
  const org = reg.data.user.organization.id
  const viewer = await admin.inviteViewer("viewer@acme.test")
  const watcher = await admin.inviteViewer("watcher@acme.test")
  await admin.req("PATCH", `/api/users/${watcher.user.id}`, { can_view_cameras: true })
  await viewer.req("POST", "/api/auth/camera-access/request")
  await admin.req("POST", "/api/users/invite", { email: "pending@acme.test" })

  for (const [id, source] of [["Line1", "rtsp://10.0.0.5/main"], ["Line2", "rtsp://10.0.0.6/main"], ["Desk", "0"]]) {
    await admin.req("POST", "/api/stream/cameras", { id, source, label: `${id} hall` })
  }
  const tpl = (await admin.req("POST", "/api/cycle-templates", { station_type: "Assembly", template_name: "Screwing", tolerance_percent: 20 })).data
  await admin.req("POST", `/api/cycle-templates/${tpl.id}/steps`, { step_name: "Pick part", expected_seconds: 10, step_order: 1 })
  await admin.req("POST", `/api/cycle-templates/${tpl.id}/steps`, { step_name: "Screw", expected_seconds: 30, step_order: 2 })
  const day = (await admin.req("POST", "/api/shifts", { shift_name: "Day", start_time: "00:00:00", end_time: "23:59:59" })).data
  await admin.req("POST", "/api/shifts", { shift_name: "Night", start_time: "22:00:00", end_time: "06:00:00" })
  const stations = []
  for (const [name, cam, op] of [["Station A", "Line1", "Ana"], ["Station B", "Line2", "Bo"], ["Station C", null, null]]) {
    const s = await admin.req("POST", "/api/stations", {
      name, station_type: "Assembly", cycle_template_id: tpl.id, expected_operator_name: op,
      ...(cam ? { camera_stream_url: `/api/stream/video/${cam}` } : {}),
    })
    stations.push(s.data)
  }
  for (const [st, who] of [[stations[0], "Ana"], [stations[1], "Bo"]]) {
    await admin.req("POST", "/api/planning", { plan_date: today, shift_id: day.id, station_id: st.id, worker_name: who })
  }
  await db.db.query(
    `INSERT INTO activity_logs (worker_name, activity_type, start_time, end_time, duration_minutes, organization_id) VALUES
      ('Ana', 'screwing', NOW() - INTERVAL '90 minutes', NOW() - INTERVAL '80 minutes', 10, $1),
      ('Ana', 'cycle', NOW() - INTERVAL '70 minutes', NOW() - INTERVAL '69 minutes', 1, $1),
      ('Ana', 'idle', NOW() - INTERVAL '60 minutes', NOW() - INTERVAL '45 minutes', 15, $1),
      ('Ana', 'working', NOW() - INTERVAL '40 minutes', NULL, NULL, $1),
      ('Bo', 'working', NOW() - INTERVAL '50 minutes', NOW() - INTERVAL '20 minutes', 30, $1),
      ('Bo', 'break', NOW() - INTERVAL '19 minutes', NOW() - INTERVAL '5 minutes', 14, $1)`,
    [org],
  )
  // Registered operators with status intervals, written the way the AI server writes them.
  const ops = {}
  for (const name of ["Ana", "Bo"]) ops[name] = (await admin.req("POST", "/api/operators", { display_name: name })).data.id
  const tr = (op, status, sql, source = "ai", action = null) =>
    db.db.query(`SELECT * FROM be_operator_transition($1, $2, ${sql}, $3, 'seed', 0.9, $4, 'o${org}_Line1', NULL, 'seed')`, [op, status, source, action])
  await tr(ops.Ana, "WORKING", "NOW() - INTERVAL '90 minutes'", "ai", "screwing")
  await tr(ops.Ana, "IDLE", "NOW() - INTERVAL '60 minutes'")
  await tr(ops.Ana, "WORKING", "NOW() - INTERVAL '40 minutes'", "ai", "screwing")
  await tr(ops.Ana, "WORKING", "NOW()", "ai", "screwing")
  await tr(ops.Bo, "WORKING", "NOW() - INTERVAL '50 minutes'", "ai", "cutting")
  await tr(ops.Bo, "ON_BREAK", "NOW() - INTERVAL '19 minutes'", "manual")
  await db.db.query(
    `INSERT INTO break_sessions (organization_id, operator_id, break_type, origin, confirmation_status, start_ts, end_ts) VALUES
      ($1, $2, 'unscheduled', 'manual', 'confirmed', NOW() - INTERVAL '19 minutes', NULL),
      ($1, $3, 'unscheduled', 'ai_suggested', 'suggested', NOW() - INTERVAL '58 minutes', NOW() - INTERVAL '50 minutes')`,
    [org, ops.Bo, ops.Ana],
  )
  await db.db.query(
    `INSERT INTO alerts (plan_date, alert_type, severity, message, status, organization_id, category, operator_id, operator_status,
       last_action, last_action_ts, inactivity_start_ts, detected_at, duration_s, dedupe_key, worker_name)
     VALUES (CURRENT_DATE, 'OperatorInactive', 'Low', 'Ana: no recognised work for 5 min', 'Open', $1, 'operator', $2, 'IDLE',
       'screwing', NOW() - INTERVAL '60 minutes', NOW() - INTERVAL '60 minutes', NOW() - INTERVAL '55 minutes', 300, $3, 'Ana')`,
    [org, ops.Ana, `inactivity:${ops.Ana}`],
  )
  await db.db.query(
    `INSERT INTO activity_state (worker_name, last_activity, last_start_time, last_seen_time, organization_id) VALUES
      ('Ana', 'working', NOW() - INTERVAL '40 minutes', NOW(), $1),
      ('Bo', 'break', NOW() - INTERVAL '19 minutes', NOW() - INTERVAL '2 minutes', $1)`,
    [org],
  )
  await admin.req("POST", `/api/alerts/recompute?date=${today}`)
  await admin.req("POST", "/api/alerts", { plan_date: today, alert_type: "Manual", severity: "Error", message: "Guard rail open at Station A", worker_name: "Ana" })
  ai.state.events.push(
    { camera_id: `o${org}_Line1`, worker_name: "Line1_Op1", activity_type: "screwing", confidence: 0.91, event_time: new Date().toISOString() },
    { camera_id: `o${org}_Line2`, worker_name: "Line2_Op1", activity_type: "idle", confidence: 0.7, event_time: new Date().toISOString() },
  )

  const cams = (await admin.req("GET", "/api/cameras")).data
  for (const c of [admin, watcher, viewer]) {
    const layout = [
      ["stats", 0, 0, {}], ["quick_links", 0, 1, {}], ["live_operators", 0, 2, { limit: 4 }],
      ["alerts_list", 0, 3, { limit: 3 }], ["operator_pie", 1, 0, { operatorName: "Ana" }],
      ["camera_grid", 1, 1, { cameraIds: cams.slice(0, 2).map((x) => x.id), columns: 2 }], ["operator_pie", 1, 2, {}],
    ]
    for (const [widget_type, page_index, position, config] of layout) {
      await c.req("POST", "/api/dashboard/widgets", { widget_type, page_index, position, config })
    }
  }

  provide("apiBase", api.base)
  provide("password", PASSWORD)
  provide("seed", { org, today, stationIds: stations.map((s) => s.id), viewerId: viewer.user.id, watcherId: watcher.user.id, operatorIds: ops })

  return async () => {
    await api.stop()
    await ai.stop()
    await db.stop()
  }
}
