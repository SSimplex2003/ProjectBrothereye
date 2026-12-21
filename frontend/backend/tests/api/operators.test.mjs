// Operator monitoring against a real API and database: the SQL transition and
// recovery functions, the no-overlap constraints, time accounting, breaks,
// corrections, alerts, settings and the watchdog (migration 009).
import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { startApi, startDatabase, startFakeAi } from "../support/stack.mjs"
import { Client } from "../support/client.mjs"
import { startMonitoringWatchdog, applyCorrection } from "../../operators.js"

let db, ai, api, admin, viewer, org
const q = (sql, params) => db.db.query(sql, params)
const ago = (s) => new Date(Date.now() - s * 1000).toISOString()
const today = () => new Date().toISOString().slice(0, 10)
const sum = (t) => t.active + t.idle + t.break + t.away + t.unknown

/** What the AI server does: SELECT be_operator_transition(...). */
const aiTransition = (op, status, ts, action = null) =>
  q("SELECT * FROM be_operator_transition($1, $2, $3::timestamptz, 'ai', 'test', 0.9, $4, 'camX', NULL, 'ai')", [op, status, ts, action])

before(async () => {
  db = await startDatabase()
  ai = await startFakeAi()
  api = await startApi(db.env, { AI_SERVER_URL: ai.url, MONITORING_WATCHDOG: "0" })
  admin = new Client(api.base)
  const r = await admin.register("Ops Org", "ops-admin@example.com")
  assert.equal(r.status, 201, JSON.stringify(r.data))
  org = r.data.user.organization.id
  viewer = await admin.inviteViewer("ops-viewer@example.com")
})

after(async () => {
  await api?.stop()
  await ai?.stop()
  await db?.stop()
})

describe("registration: the AI never creates operators", () => {
  test("register, duplicate, validate, list", async () => {
    let r = await admin.req("POST", "/api/operators", { display_name: "  Ana  ", employee_code: "E1" })
    assert.equal(r.status, 201)
    assert.equal(r.data.display_name, "Ana")
    r = await admin.req("POST", "/api/operators", { display_name: "ana" })
    assert.equal(r.status, 409, "same name (case-insensitive) is one operator")
    r = await admin.req("POST", "/api/operators", { display_name: "" })
    assert.equal(r.status, 400)
    r = await viewer.req("POST", "/api/operators", { display_name: "Zed" })
    assert.equal(r.status, 403, "viewers cannot register operators")
    r = await admin.req("GET", "/api/operators")
    assert.equal(r.status, 200)
    assert.deepEqual(r.data.map((o) => o.display_name), ["Ana"])
    assert.equal(r.data[0].status, "UNKNOWN")
    const count = await q("SELECT COUNT(*)::int AS n FROM operators")
    assert.equal(count.rows[0].n, 1)
  })

  test("patch, consent withdrawal deletes biometrics, 404s", async () => {
    const id = (await admin.req("GET", "/api/operators")).data[0].id
    let r = await admin.req("PATCH", `/api/operators/${id}`, { biometric_consent: true })
    assert.equal(r.status, 200)
    assert.ok(r.data.consent_recorded_at)
    await q("INSERT INTO operator_identity_profiles (organization_id, operator_id, kind, model, embedding_enc) VALUES ($1, $2, 'face', 'm', '\\x00')", [org, id])
    r = await admin.req("PATCH", `/api/operators/${id}`, { biometric_consent: false, employee_code: "" })
    assert.equal(r.status, 200)
    assert.equal(r.data.consent_recorded_at, null)
    assert.equal((await q("SELECT COUNT(*)::int AS n FROM operator_identity_profiles")).rows[0].n, 0)
    assert.equal((await admin.req("PATCH", `/api/operators/${id}`, { display_name: "" })).status, 400)
    assert.equal((await admin.req("PATCH", "/api/operators/999999", {})).status, 404)
    assert.equal((await admin.req("GET", "/api/operators/abc/summary")).status, 404)
  })
})

describe("be_operator_transition: atomic, non-overlapping, held statuses", () => {
  let op
  before(async () => {
    op = (await admin.req("POST", "/api/operators", { display_name: "Bo" })).data.id
  })

  test("transitions close and open intervals; same status is a heartbeat", async () => {
    await aiTransition(op, "WORKING", ago(600), "screwing")
    await aiTransition(op, "WORKING", ago(500))
    await aiTransition(op, "IDLE", ago(400))
    const iv = (await q("SELECT status, end_ts IS NULL AS open, last_evidence_ts FROM operator_state_intervals WHERE operator_id = $1 ORDER BY start_ts", [op])).rows
    assert.deepEqual(iv.map((r) => [r.status, r.open]), [["WORKING", false], ["IDLE", true]])
    const tr = (await q("SELECT prev_status, new_status FROM operator_state_transitions WHERE operator_id = $1 ORDER BY id", [op])).rows
    assert.deepEqual(tr.map((r) => [r.prev_status, r.new_status]), [[null, "WORKING"], ["WORKING", "IDLE"]])
  })

  test("a back-dated transition never reaches before the open interval", async () => {
    await aiTransition(op, "UNKNOWN", ago(3600))
    const open = (await q("SELECT status, start_ts FROM operator_state_intervals WHERE operator_id = $1 AND end_ts IS NULL", [op])).rows[0]
    assert.equal(open.status, "UNKNOWN")
    assert.ok(new Date(open.start_ts) >= new Date(ago(401)))
  })

  test("the database itself refuses overlapping intervals", async () => {
    await assert.rejects(
      q("INSERT INTO operator_state_intervals (organization_id, operator_id, status, start_ts, end_ts, source) VALUES ($1, $2, 'WORKING', $3, $4, 'manual')", [org, op, ago(650), ago(550)]),
      /exclu|conflict/i,
    )
  })

  test("the AI cannot override a manual break; a scheduled shift end yields only to WORKING", async () => {
    await q("SELECT * FROM be_operator_transition($1, 'ON_BREAK', NOW(), 'manual', 'break', NULL, NULL, NULL, NULL, 'user:1')", [op])
    const r = await aiTransition(op, "WORKING", new Date().toISOString())
    assert.deepEqual(r.rows[0], { status: "ON_BREAK", source: "manual" })
    await q("SELECT * FROM be_operator_transition($1, 'SHIFT_ENDED', NOW(), 'schedule', 'end', NULL, NULL, NULL, NULL, 'ai')", [op])
    assert.equal((await aiTransition(op, "IDLE", new Date().toISOString())).rows[0].status, "SHIFT_ENDED")
    assert.equal((await aiTransition(op, "WORKING", new Date().toISOString())).rows[0].status, "WORKING")
  })

  test("unknown operator is refused", async () => {
    await assert.rejects(aiTransition(999999, "WORKING", ago(1)), /unknown operator/)
  })

  test("recovery after an AI crash closes open AI intervals at the last evidence", async () => {
    const op2 = (await admin.req("POST", "/api/operators", { display_name: "Cy" })).data.id
    await aiTransition(op2, "WORKING", ago(7200), "screwing")
    await aiTransition(op2, "WORKING", ago(7000)) // last evidence 7000 s ago, then the AI died
    const n = (await q("SELECT be_recover_open_intervals() AS n")).rows[0].n
    assert.ok(n >= 1)
    const row = (await q("SELECT end_ts, last_evidence_ts FROM operator_state_intervals WHERE operator_id = $1", [op2])).rows[0]
    assert.equal(new Date(row.end_ts).getTime(), new Date(row.last_evidence_ts).getTime())
    const s = await admin.req("GET", `/api/operators/${op2}/summary`)
    assert.equal(Math.round(s.data.totals.active), 200, "only the evidenced 200 s count as working")
  })
})

describe("time accounting: totals add up and stale evidence adds nothing", () => {
  let op
  before(async () => {
    op = (await admin.req("POST", "/api/operators", { display_name: "Dee" })).data.id
    // A crashed AI: WORKING opened 2 h ago, last evidence 1 h 50 min ago, never closed.
    await aiTransition(op, "WORKING", ago(7200), "screwing")
    await aiTransition(op, "WORKING", ago(6600))
  })

  test("summary of the day", async () => {
    const r = await admin.req("GET", `/api/operators/${op}/summary?date=${today()}`)
    assert.equal(r.status, 200, JSON.stringify(r.data))
    const t = r.data.totals
    assert.ok(Math.abs(t.active - 605) < 2, `active ${t.active}: no working time after the evidence stopped`)
    assert.ok(Math.abs(sum(t) - r.data.elapsed_s) < 0.01, "categories add up to the elapsed window")
    assert.equal(r.data.current.stale, true)
    assert.equal(r.data.current.status, "UNKNOWN")
    assert.equal(r.data.window.kind, "day")
    assert.equal(r.data.last_work.action, "screwing")
    assert.equal((await admin.req("GET", `/api/operators/${op}/summary?date=bad`)).status, 400)
  })

  test("timeline, transitions, actions, legacy endpoints agree", async () => {
    const tl = await admin.req("GET", `/api/operators/${op}/timeline?date=${today()}`)
    assert.equal(tl.status, 200)
    const working = tl.data.segments.filter((s) => s.status === "WORKING").reduce((a, s) => a + s.seconds, 0)
    const legacy = await admin.req("GET", `/api/activity?worker_name=Dee&date=${today()}`)
    assert.equal(legacy.status, 200)
    assert.ok(Math.abs(legacy.data.find((a) => a.status === "WORKING").duration_seconds - working) < 1)
    const summary = await admin.req("GET", `/api/summary?date=${today()}`)
    const dee = summary.data.find((x) => x.worker_name === "Dee" && x.activity_type === "working")
    assert.ok(Math.abs(dee.total_seconds - working) < 1, "the summary page shows the same working time")
    const cur = await admin.req("GET", "/api/workers/current")
    assert.equal(cur.data.find((w) => w.worker_name === "Dee").current_activity, "unknown", "stale working is not shown as working")
    assert.equal((await admin.req("GET", `/api/operators/${op}/transitions?date=${today()}`)).status, 200)
    assert.equal((await admin.req("GET", `/api/operators/${op}/actions`)).status, 200)
    for (const p of ["timeline", "transitions", "actions"]) {
      assert.equal((await admin.req("GET", `/api/operators/${op}/${p}?date=x`)).status, 400)
    }
  })

  test("a planned shift sets the window", async () => {
    const sh = await admin.req("POST", "/api/shifts", { shift_name: "All day", start_time: "00:00:00", end_time: "23:59:59" })
    const st = await admin.req("POST", "/api/stations", { name: "Line-1", station_type: "Assembly" })
    await admin.req("POST", "/api/planning", { plan_date: today(), shift_id: sh.data.id, station_id: st.data.id, worker_name: "Dee" })
    const r = await admin.req("GET", `/api/operators/${op}/summary?date=${today()}`)
    assert.equal(r.data.window.kind, "shift")
    assert.equal(r.data.shifts[0].station_name, "Line-1")
    assert.ok(Math.abs(sum(r.data.totals) - r.data.elapsed_s) < 0.01)
  })
})

describe("breaks, check-out, corrections", () => {
  let op
  before(async () => {
    op = (await admin.req("POST", "/api/operators", { display_name: "Eve" })).data.id
    await aiTransition(op, "IDLE", ago(900))
    await q(
      `INSERT INTO alerts (plan_date, alert_type, severity, message, status, organization_id, category, operator_id, dedupe_key)
       VALUES (CURRENT_DATE, 'OperatorInactive', 'Low', 'm', 'Open', $1, 'operator', $2, $3)`,
      [org, op, `inactivity:${op}`],
    )
  })

  test("start a break: confirmed record, ON_BREAK status, inactivity alert resolved", async () => {
    let r = await admin.req("POST", `/api/operators/${op}/breaks/start`, { break_type: "lunch" })
    assert.equal(r.status, 400)
    r = await admin.req("POST", `/api/operators/${op}/breaks/start`, { break_type: "scheduled" })
    assert.equal(r.status, 201, JSON.stringify(r.data))
    assert.equal(r.data.state.status, "ON_BREAK")
    assert.equal(r.data.break.origin, "scheduled")
    r = await admin.req("POST", `/api/operators/${op}/breaks/start`, {})
    assert.equal(r.status, 409, "one break at a time")
    const alert = (await q("SELECT status FROM alerts WHERE dedupe_key = $1", [`inactivity:${op}`])).rows[0]
    assert.equal(alert.status, "Resolved")
    const ops = await admin.req("GET", "/api/operators")
    assert.equal(ops.data.find((o) => o.id === op).status, "ON_BREAK", "a manual break is not stale")
  })

  test("end the break; summary counts it once", async () => {
    let r = await admin.req("POST", `/api/operators/${op}/breaks/end`, {})
    assert.equal(r.status, 200)
    assert.equal(r.data.state.status, "UNKNOWN")
    r = await admin.req("POST", `/api/operators/${op}/breaks/end`, {})
    assert.equal(r.status, 409)
    const s = await admin.req("GET", `/api/operators/${op}/summary`)
    assert.equal(s.data.breaks_count, 1)
    assert.ok(s.data.totals.break >= 0)
    assert.equal((await admin.req("GET", `/api/operators/${op}/breaks`)).data.length, 1)
  })

  test("AI-suggested break: confirm rewrites the period through an audited correction", async () => {
    await q(
      `INSERT INTO break_sessions (organization_id, operator_id, break_type, origin, confirmation_status, start_ts, end_ts)
       VALUES ($1, $2, 'unscheduled', 'ai_suggested', 'suggested', $3, $4), ($1, $2, 'unscheduled', 'ai_suggested', 'suggested', $5, NULL)`,
      [org, op, ago(850), ago(700), ago(5)],
    )
    const [closed, open] = (await q("SELECT id FROM break_sessions WHERE origin = 'ai_suggested' AND operator_id = $1 ORDER BY id", [op])).rows
    assert.equal((await admin.req("PUT", `/api/breaks/${open.id}`, { action: "confirm" })).status, 409)
    assert.equal((await admin.req("PUT", `/api/breaks/${closed.id}`, { action: "maybe" })).status, 400)
    let r = await admin.req("PUT", `/api/breaks/${closed.id}`, { action: "confirm" })
    assert.equal(r.status, 200, JSON.stringify(r.data))
    assert.equal(r.data.confirmation_status, "confirmed")
    assert.equal((await admin.req("PUT", `/api/breaks/${closed.id}`, { action: "confirm" })).status, 409)
    r = await admin.req("PUT", `/api/breaks/${open.id}`, { action: "reject" })
    assert.equal(r.data.confirmation_status, "rejected")
    assert.equal((await admin.req("PUT", "/api/breaks/999999", { action: "reject" })).status, 404)
    const superseded = (await q("SELECT COUNT(*)::int AS n FROM operator_state_intervals WHERE operator_id = $1 AND superseded_at IS NOT NULL", [op])).rows[0].n
    assert.ok(superseded >= 1, "the original AI intervals are kept for audit")
    const s = await admin.req("GET", `/api/operators/${op}/summary`)
    assert.ok(Math.abs(s.data.totals.break - 150) < 2 || s.data.totals.break > 150, JSON.stringify(s.data.totals))
    assert.ok(Math.abs(sum(s.data.totals) - s.data.elapsed_s) < 0.01)
  })

  test("manual correction: validation and audit", async () => {
    for (const body of [
      {},
      { start_ts: ago(100), end_ts: ago(200), status: "IDLE", reason: "abc" },
      { start_ts: ago(100), end_ts: new Date(Date.now() + 60000).toISOString(), status: "IDLE", reason: "abc" },
      { start_ts: ago(200), end_ts: ago(100), status: "NAP", reason: "abc" },
      { start_ts: ago(200), end_ts: ago(100), status: "IDLE", reason: "" },
    ]) {
      assert.equal((await admin.req("POST", `/api/operators/${op}/corrections`, body)).status, 400, JSON.stringify(body))
    }
    const r = await admin.req("POST", `/api/operators/${op}/corrections`, { start_ts: ago(300), end_ts: ago(240), status: "WORKING", reason: "supervisor saw work" })
    assert.equal(r.status, 201, JSON.stringify(r.data))
    assert.equal((await viewer.req("POST", `/api/operators/${op}/corrections`, { start_ts: ago(300), end_ts: ago(240), status: "IDLE", reason: "x x x" })).status, 403)
    const audit = (await q("SELECT COUNT(*)::int AS n FROM state_corrections WHERE operator_id = $1", [op])).rows[0].n
    assert.ok(audit >= 2)
  })

  test("check-out and check-in", async () => {
    let r = await admin.req("POST", `/api/operators/${op}/check-out`, {})
    assert.equal(r.data.state.status, "SHIFT_ENDED")
    r = await admin.req("POST", `/api/operators/${op}/check-in`, {})
    assert.equal(r.data.state.status, "UNKNOWN")
  })

  test("archive keeps history; erase deletes", async () => {
    const tmp = (await admin.req("POST", "/api/operators", { display_name: "Tmp" })).data.id
    await aiTransition(tmp, "IDLE", ago(60))
    let r = await admin.req("DELETE", `/api/operators/${tmp}`)
    assert.equal(r.data.archived, true)
    assert.equal((await admin.req("POST", `/api/operators/${tmp}/breaks/start`, {})).status, 409)
    assert.ok((await admin.req("GET", "/api/operators?include_archived=1")).data.some((o) => o.id === tmp))
    assert.ok(!(await admin.req("GET", "/api/operators")).data.some((o) => o.id === tmp))
    r = await admin.req("DELETE", `/api/operators/${tmp}?erase=1`)
    assert.equal(r.data.erased, true)
    assert.equal((await q("SELECT COUNT(*)::int AS n FROM operator_state_intervals WHERE operator_id = $1", [tmp])).rows[0].n, 0)
  })
})

describe("self-service breaks: an operator's own account, nobody else's", () => {
  test("link an account, start and end your own break, unlink", async () => {
    const sel = (await admin.req("POST", "/api/operators", { display_name: "Sel" })).data.id
    const other = (await admin.req("POST", "/api/operators", { display_name: "Oth" })).data.id
    const viewerId = (await q("SELECT id FROM users WHERE email = 'ops-viewer@example.com'")).rows[0].id

    let r = await viewer.req("GET", "/api/me/operator")
    assert.deepEqual(r.data, { operator: null })
    r = await viewer.req("POST", "/api/me/breaks/start", {})
    assert.equal(r.status, 404, "not linked yet")

    for (const user_id of ["x", 999999]) {
      r = await admin.req("PATCH", `/api/operators/${sel}`, { user_id })
      assert.equal(r.status, 400, String(user_id))
    }
    r = await viewer.req("PATCH", `/api/operators/${sel}`, { user_id: viewerId })
    assert.equal(r.status, 403, "only the administrator links accounts")
    r = await admin.req("PATCH", `/api/operators/${sel}`, { user_id: viewerId })
    assert.equal(r.status, 200)
    assert.equal(r.data.user_id, viewerId)
    r = await admin.req("PATCH", `/api/operators/${other}`, { user_id: viewerId })
    assert.equal(r.status, 409, "one account, one operator")

    r = await viewer.req("GET", "/api/me/operator")
    assert.equal(r.data.operator.display_name, "Sel")
    assert.equal(r.data.break, null)
    r = await viewer.req("POST", "/api/me/breaks/start", { break_type: "lunch" })
    assert.equal(r.status, 400)
    r = await viewer.req("POST", "/api/me/breaks/start", { break_type: "scheduled" })
    assert.equal(r.status, 201, JSON.stringify(r.data))
    assert.equal(r.data.state.status, "ON_BREAK")
    assert.equal(r.data.break.created_by, `user:${viewerId}`)
    r = await viewer.req("POST", "/api/me/breaks/start", {})
    assert.equal(r.status, 409, "already on break")
    r = await viewer.req("GET", "/api/me/operator")
    assert.equal(r.data.status, "ON_BREAK")
    assert.ok(r.data.break)
    r = await viewer.req("POST", `/api/operators/${other}/breaks/start`, {})
    assert.equal(r.status, 403, "cannot start someone else's break")
    const audit = await q("SELECT reason FROM operator_state_transitions WHERE operator_id = $1 ORDER BY id DESC LIMIT 1", [sel])
    assert.match(audit.rows[0].reason, /by the operator/)

    r = await viewer.req("POST", "/api/me/breaks/end", {})
    assert.equal(r.status, 200)
    assert.ok(r.data.break.end_ts)
    r = await viewer.req("POST", "/api/me/breaks/end", {})
    assert.equal(r.status, 409, "no break running")

    r = await admin.req("PATCH", `/api/operators/${sel}`, { user_id: null })
    assert.equal(r.status, 200)
    assert.equal(r.data.user_id, null)
    r = await viewer.req("GET", "/api/me/operator")
    assert.deepEqual(r.data, { operator: null })
  })
})

describe("alerts and settings", () => {
  test("one open alert per dedupe key; acknowledge and resolve are recorded", async () => {
    const ins = () =>
      q(`INSERT INTO alerts (plan_date, alert_type, severity, message, status, organization_id, category, dedupe_key)
         VALUES (CURRENT_DATE, 'CameraOffline', 'Medium', 'm', 'Open', $1, 'technical', 'tech:camX:camera_offline')
         ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL AND resolved_at IS NULL DO NOTHING RETURNING id`, [org])
    const first = await ins()
    assert.equal((await ins()).rows.length, 0, "no duplicate while open")
    const id = first.rows[0].id
    let r = await admin.req("PUT", `/api/alerts/${id}/status`, { status: "Acknowledged" })
    assert.ok(r.data.acknowledged_at && r.data.acknowledged_by)
    r = await admin.req("PUT", `/api/alerts/${id}/status`, { status: "Resolved" })
    assert.ok(r.data.resolved_at)
    await ins()
    r = await admin.req("PUT", `/api/alerts/${id}/status`, { status: "Open" })
    assert.equal(r.status, 409, "cannot reopen while a newer alert for the same issue is open")
  })

  test("settings: defaults, validation, merge, viewer read-only", async () => {
    let r = await admin.req("GET", "/api/monitoring-settings")
    assert.equal(r.status, 200)
    assert.equal(r.data.settings.inactivity_alert_severity, "Low")
    for (const body of [{ idle_after_s: -1 }, { timezone: "Mars/Base" }, { nonsense: 1 }, { work_actions: ["Bad Label"] },
      { scheduled_breaks: [{ start: "25:00", minutes: 10 }] }, { scheduled_breaks: [{ start: "12:00", minutes: 0 }] },
      { scheduled_breaks: [{ start: "12:00", minutes: 10, extra: 1 }] }, { action_infer_every: 0 }, { notify_technical: "yes" }]) {
      assert.equal((await admin.req("PUT", "/api/monitoring-settings", body)).status, 400, JSON.stringify(body))
    }
    r = await admin.req("PUT", "/api/monitoring-settings", { idle_after_s: 20, timezone: "Europe/Bucharest" })
    assert.equal(r.status, 200)
    r = await admin.req("PUT", "/api/monitoring-settings", {
      scheduled_breaks: [{ start: "12:00", minutes: 30, name: "Lunch" }], expected_break_minutes: 20,
      notify_inactivity: true, action_infer_every: 4, tool_infer_every: 2 })
    assert.equal(r.status, 200)
    assert.deepEqual(r.data.settings.scheduled_breaks, [{ start: "12:00", minutes: 30, name: "Lunch" }])
    r = await admin.req("PUT", "/api/monitoring-settings", { inactivity_alert_after_s: 600 })
    assert.equal(r.data.settings.idle_after_s, 20, "patches merge")
    assert.equal(r.data.settings.inactivity_alert_after_s, 600)
    assert.equal((await viewer.req("PUT", "/api/monitoring-settings", { idle_after_s: 30 })).status, 403)
    assert.equal((await viewer.req("GET", "/api/monitoring-settings")).status, 200)
    const s = await admin.req("GET", `/api/summary?date=${today()}`)
    assert.equal(s.status, 200, "time zone is applied to day windows")
  })

  test("system health and the watchdog raise then resolve an AI-offline alert", async () => {
    await q("INSERT INTO cameras (name, stream_url, organization_id, ai_id) VALUES ('wd', 'rtsp://10.0.0.9/a', $1, 'camWD')", [org])
    await q("INSERT INTO camera_heartbeats (camera_ai_id, organization_id, updated_at) VALUES ('camWD', $1, NOW() - INTERVAL '10 minutes')", [org])
    const logged = []
    const wd = startMonitoringWatchdog({ query: (sql, p) => q(sql, p) }, (...a) => logged.push(a), 3600_000)
    wd.stop()
    await wd.run()
    let a = (await q("SELECT * FROM alerts WHERE dedupe_key = 'tech:camWD:ai_offline'")).rows
    assert.equal(a.length, 1)
    assert.equal(a[0].status, "Open")
    await wd.run()
    assert.equal((await q("SELECT COUNT(*)::int AS n FROM alerts WHERE dedupe_key = 'tech:camWD:ai_offline'")).rows[0].n, 1)
    await q("UPDATE camera_heartbeats SET updated_at = NOW() WHERE camera_ai_id = 'camWD'")
    await wd.run()
    a = (await q("SELECT status FROM alerts WHERE dedupe_key = 'tech:camWD:ai_offline'")).rows
    assert.equal(a[0].status, "Resolved")
    assert.deepEqual(logged, [])
    const r = await admin.req("GET", "/api/system/health")
    assert.equal(r.status, 200)
    assert.equal(r.data.cameras[0].camera_ai_id, "camWD")
    const broken = startMonitoringWatchdog({ query: () => Promise.reject(new Error("db down")) }, (...x) => logged.push(x), 3600_000)
    broken.stop()
    await broken.run()
    assert.equal(logged.length, 1)
  })

  test("applyCorrection splits an open interval and keeps the remainder open", async () => {
    const op = (await admin.req("POST", "/api/operators", { display_name: "Fay" })).data.id
    await aiTransition(op, "IDLE", ago(1000))
    await applyCorrection({ query: (s, p) => q(s, p) }, org, op, new Date(ago(800)), new Date(ago(700)), "WORKING", "test", "t")
    const rows = (await q("SELECT status, end_ts IS NULL AS open FROM operator_state_intervals WHERE operator_id = $1 AND superseded_at IS NULL ORDER BY start_ts", [op])).rows
    assert.deepEqual(rows.map((r) => [r.status, r.open]), [["IDLE", false], ["WORKING", false], ["IDLE", true]])
  })
})
