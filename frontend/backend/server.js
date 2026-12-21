// backend/server.js - Enhanced Factory Manager Backend with Camera Support
import express from "express"
import pg from "pg"
import { ensureAuthSchema, errorHandler, installAuth, installEarlyMiddleware } from "./auth/index.js"
import { NO_CAMERA_ACCESS, hasCameraAccess } from "./auth/middleware.js"
import { CSV_LIMIT_BYTES, CsvRejected, checkCsvRequest, parseCsv, sniffCsv, toPlanningEntries } from "./csv-import.js"
import { CAMERA_NAME, aiIdFor, createStreamRouter } from "./streams.js"
import { unsafeCameraSource } from "./camera-source.js"
import { createOperatorsRouter, startMonitoringWatchdog } from "./operators.js"
import { loadSettings } from "./monitoring-settings.js"
import { accountWindow, liveStatus } from "./time-accounting.js"

const { Pool } = pg

const app = express()
installEarlyMiddleware(app) // request id, security headers, trust-proxy setting

const PORT = Number(process.env.PORT || 3001)
// Loopback only: browsers reach this API through the HTTPS gateway (frontend/server.mjs).
const HOST = process.env.HOST || "127.0.0.1"

// =====================
// DB
// =====================
const pool = new Pool({
  host: process.env.DB_HOST || "localhost",
  port: Number(process.env.DB_PORT || 5432),
  user: process.env.DB_USER || "postgres",
  password: process.env.DB_PASSWORD || "mysecretpassword",
  database: process.env.DB_NAME || "factory_manager",
})

// =====================
// Middleware
// =====================
// No CORS: the dashboard and this API share one origin (the gateway), so no
// cross-origin browser request is ever needed - and none is ever allowed.
app.use(express.json({ limit: "2mb", strict: true }))

// Sessions, login/registration routes, rate limits, CSRF, content-type and role
// checks. Every /api route registered below this line requires a signed-in user.
installAuth(app, { pool })

// Every numeric :id in a path must be a plain positive 32-bit integer. Anything
// else ("1 OR 1=1", "abc", "-1", "1.5", huge numbers) is answered like an id
// that does not exist, before any query runs.
app.param("id", (req, res, next, id) => {
  if (/^[1-9][0-9]{0,9}$/.test(id) && Number(id) <= 2147483647) return next()
  res.status(404).json({ error: "Not found" })
})

// =====================
// Utilities
// =====================
function isISODate(s) {
  return typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s)
}

function logDbError(prefix, err) {
  console.error(prefix, {
    message: err?.message,
    code: err?.code,
    detail: err?.detail,
    where: err?.where,
  })
}

// Every row of factory data belongs to one organization, and every route below
// reads and writes only the caller's (req.user.organization_id). Rows of another
// organization answer exactly like rows that do not exist.
const orgOf = (req) => req.user.organization_id

const isId = (v) => /^[1-9][0-9]{0,9}$/.test(String(v)) && Number(v) <= 2147483647

// Ids sent in request bodies must name a row of the caller's own organization.
const BELONGS = {
  station: "SELECT 1 FROM stations WHERE id = $1 AND organization_id = $2",
  shift: "SELECT 1 FROM shifts WHERE id = $1 AND organization_id = $2",
  "cycle template": "SELECT 1 FROM cycle_templates WHERE id = $1 AND organization_id = $2",
  camera: "SELECT 1 FROM cameras WHERE id = $1 AND organization_id = $2",
}

/** Checks each { kind: id } (empty values are skipped). Answers 400 and returns false on the first unknown id. */
async function checkRefs(req, res, refs) {
  for (const [kind, value] of Object.entries(refs)) {
    if (value === undefined || value === null || value === "") continue
    const ok = isId(value) && (await pool.query(BELONGS[kind], [Number(value), orgOf(req)])).rows.length > 0
    if (!ok) {
      res.status(400).json({ error: `Unknown ${kind}` })
      return false
    }
  }
  return true
}

/** A camera's source URL may carry its credentials: only the administrator receives it. */
function cameraForRole(req, row) {
  if (row && req.user.role !== "admin") delete row.stream_url
  return row
}

/** Viewers without camera access see stations, but nothing about their camera. */
function stationForUser(req, row) {
  if (row && !hasCameraAccess(req.user)) {
    row.camera_id = null
    row.camera_name = null
    row.camera_stream_url = null
    row.camera_stream_url_default = null
    row.camera_mode = null
  }
  return row
}

/** Camera routes answer 403 to a viewer the administrator has not given camera access. */
function cameraAccess(req, res) {
  if (hasCameraAccess(req.user)) return true
  res.status(403).json({ error: NO_CAMERA_ACCESS })
  return false
}

// DB test on startup
async function testDb() {
  try {
    const r = await pool.query("SELECT NOW() as now")
    console.log("[Database] Connected successfully:", r.rows[0].now)
  } catch (e) {
    logDbError("[Database] CONNECTION FAILED", e)
  }
}
testDb()
ensureAuthSchema(pool).catch((e) => logDbError("[Auth] Could not create auth tables", e))

// =====================
// CAMERA VIDEO / AI SERVER (organization-scoped)
// =====================
// /api/stream/cameras, /video/:id, /snapshot/:id, /rtsp/:id, /events, /health
app.use("/api/stream", createStreamRouter({ pool, logDbError }))

// Registered operators, live status, time accounting, breaks, corrections and
// monitoring settings (operators.js). The legacy worker endpoints below read the
// same status intervals, so every page shows the same numbers.
app.use("/api", createOperatorsRouter({ pool, logDbError }))

// =====================
// CAMERA ENDPOINTS
// =====================

// GET /api/cameras - list all cameras
app.get("/api/cameras", async (req, res) => {
  if (!cameraAccess(req, res)) return
  try {
    const result = await pool.query(
      `SELECT id, name, location, stream_url, mode, notes, created_at
       FROM cameras WHERE organization_id = $1
       ORDER BY name`,
      [orgOf(req)],
    )
    res.json(result.rows.map((row) => cameraForRole(req, row)))
  } catch (error) {
    logDbError("Error fetching cameras", error)
    res.status(500).json({ error: "Failed to fetch cameras" })
  }
})

// GET /api/cameras/:id - get single camera
app.get("/api/cameras/:id", async (req, res) => {
  if (!cameraAccess(req, res)) return
  try {
    const { id } = req.params
    const result = await pool.query(
      `SELECT id, name, location, stream_url, mode, notes, created_at FROM cameras WHERE id = $1 AND organization_id = $2`,
      [id, orgOf(req)],
    )

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Camera not found" })
    }
    res.json(cameraForRole(req, result.rows[0]))
  } catch (error) {
    logDbError("Error fetching camera", error)
    res.status(500).json({ error: "Failed to fetch camera" })
  }
})

// POST /api/cameras - create new camera
app.post("/api/cameras", async (req, res) => {
  try {
    const { name, location, stream_url, mode, notes } = req.body

    if (!name || !stream_url) {
      return res.status(400).json({ error: "name and stream_url are required" })
    }
    if (!CAMERA_NAME.test(String(name))) {
      return res.status(400).json({ error: "name: letters, digits, space, _ . - (max 64)" })
    }
    if (!/^((rtsps?|https?):\/\/\S{1,2000}|[0-9])$/i.test(String(stream_url))) {
      return res.status(400).json({ error: "stream_url must be an rtsp://, rtsps://, http:// or https:// URL" })
    }
    const unsafe = await unsafeCameraSource(stream_url)
    if (unsafe) return res.status(400).json({ error: unsafe })

    if (!["mjpeg", "hls", "webrtc", "rtsp"].includes(mode || "mjpeg")) {
      return res.status(400).json({ error: "mode must be one of: mjpeg, hls, webrtc, rtsp" })
    }

    const result = await pool.query(
      `INSERT INTO cameras (name, location, stream_url, mode, notes, owner_user_id, organization_id, ai_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, name, location, stream_url, mode, notes, created_at`,
      [name, location || null, stream_url, mode || "mjpeg", notes || null, req.user.id, orgOf(req), aiIdFor(orgOf(req), name)],
    )
    res.status(201).json(result.rows[0])
  } catch (error) {
    logDbError("Error creating camera", error)
    if (error.code === "23505") {
      return res.status(400).json({ error: "Camera name already exists" })
    }
    res.status(500).json({ error: "Failed to create camera" })
  }
})

// PUT /api/cameras/:id - update camera
app.put("/api/cameras/:id", async (req, res) => {
  try {
    const { id } = req.params
    const { name, location, stream_url, mode, notes } = req.body

    if (mode && !["mjpeg", "hls", "webrtc", "rtsp"].includes(mode)) {
      return res.status(400).json({ error: "mode must be one of: mjpeg, hls, webrtc, rtsp" })
    }
    if (name != null && !CAMERA_NAME.test(String(name))) {
      return res.status(400).json({ error: "name: letters, digits, space, _ . - (max 64)" })
    }
    if (stream_url != null && !/^((rtsps?|https?):\/\/\S{1,2000}|[0-9])$/i.test(String(stream_url))) {
      return res.status(400).json({ error: "stream_url must be an rtsp://, rtsps://, http:// or https:// URL" })
    }
    if (stream_url != null) {
      const unsafe = await unsafeCameraSource(stream_url)
      if (unsafe) return res.status(400).json({ error: unsafe })
    }

    const result = await pool.query(
      `UPDATE cameras
       SET name = COALESCE($1, name),
           location = COALESCE($2, location),
           stream_url = COALESCE($3, stream_url),
           mode = COALESCE($4, mode),
           notes = COALESCE($5, notes)
       WHERE id = $6 AND organization_id = $7
       RETURNING id, name, location, stream_url, mode, notes, created_at`,
      [name, location, stream_url, mode, notes, id, orgOf(req)],
    )

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Camera not found" })
    }
    res.json(result.rows[0])
  } catch (error) {
    logDbError("Error updating camera", error)
    if (error.code === "23505") {
      return res.status(400).json({ error: "Camera name already exists" })
    }
    res.status(500).json({ error: "Failed to update camera" })
  }
})

// DELETE /api/cameras/:id - delete camera
app.delete("/api/cameras/:id", async (req, res) => {
  try {
    const { id } = req.params
    const result = await pool.query(
      "DELETE FROM cameras WHERE id = $1 AND organization_id = $2 RETURNING id, name",
      [id, orgOf(req)],
    )

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Camera not found" })
    }
    res.json({ success: true, deleted: result.rows[0] })
  } catch (error) {
    logDbError("Error deleting camera", error)
    res.status(500).json({ error: "Failed to delete camera" })
  }
})

// =====================
// WORKERS ENDPOINTS
// =====================

// Legacy names for the status of a registered operator (widgets colour by these).
const LEGACY_ACTIVITY = {
  WORKING: "working",
  IDLE: "idle",
  ON_BREAK: "break",
  AWAY: "away",
  SHIFT_ENDED: "shift_ended",
  UNKNOWN: "unknown",
  TRACKING_LOST: "unknown",
  CAMERA_OFFLINE: "camera_offline",
  UNOBSERVED: "unobserved",
}
const LEGACY_CATEGORY = { active: "working", idle: "idle", break: "break", away: "away", unknown: "unknown" }

/** [start of startDate, start of the day after endDate) in the organization's time zone. */
async function dateRange(startDate, endDate, tz) {
  const r = await pool.query(
    "SELECT ($1::date::timestamp AT TIME ZONE $3) AS s, (($2::date + 1)::timestamp AT TIME ZONE $3) AS e",
    [startDate, endDate, tz],
  )
  return { start: r.rows[0].s, end: r.rows[0].e }
}

function dateParams(req, res) {
  const { date, start_date, end_date } = req.query
  if (start_date && end_date) {
    if (!isISODate(start_date) || !isISODate(end_date)) {
      res.status(400).json({ error: "dates must be YYYY-MM-DD" })
      return null
    }
    return [start_date, end_date]
  }
  if (date) {
    if (!isISODate(date)) {
      res.status(400).json({ error: "date must be YYYY-MM-DD" })
      return null
    }
    return [date, date]
  }
  res.status(400).json({ error: "date or start_date/end_date required" })
  return null
}

async function accountOperator(operatorId, range, settings) {
  const r = await pool.query(
    `SELECT status, start_ts, end_ts, last_evidence_ts, source, action, confidence, reason
       FROM operator_state_intervals
      WHERE operator_id = $1 AND superseded_at IS NULL AND start_ts < $3 AND (end_ts IS NULL OR end_ts > $2)
      ORDER BY start_ts`,
    [operatorId, range.start, range.end],
  )
  return accountWindow({
    windowStart: range.start,
    windowEnd: range.end,
    now: new Date(),
    maxPredictionAgeS: Number(settings.max_prediction_age_s),
    intervals: r.rows,
  })
}

// GET /api/workers - registered operators and planned names (tracker ids are not people)
app.get("/api/workers", async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT DISTINCT name AS worker_name
       FROM (
         SELECT display_name AS name FROM operators WHERE organization_id = $1 AND active
         UNION
         SELECT btrim(worker_name) FROM station_plan WHERE organization_id = $1
       ) AS combined
       WHERE name IS NOT NULL AND name != ''
       ORDER BY worker_name`,
      [orgOf(req)],
    )
    res.json(result.rows.map((row) => row.worker_name))
  } catch (error) {
    logDbError("Error fetching workers", error)
    res.status(500).json({ error: "Failed to fetch workers" })
  }
})

// GET /api/workers/current - live status of registered operators (stale evidence = unknown)
app.get("/api/workers/current", async (req, res) => {
  try {
    const settings = await loadSettings(pool, orgOf(req))
    const result = await pool.query(
      `SELECT o.id AS operator_id, o.display_name AS worker_name, i.status, i.start_ts, i.end_ts,
              i.last_evidence_ts, i.source, i.action, i.confidence, i.camera_ai_id
         FROM operators o
         JOIN operator_state_intervals i ON i.operator_id = o.id AND i.end_ts IS NULL AND i.superseded_at IS NULL
        WHERE o.organization_id = $1 AND o.active
        ORDER BY lower(o.display_name)`,
      [orgOf(req)],
    )
    const now = new Date()
    res.json(
      result.rows.map((row) => {
        const live = liveStatus(row, now, Number(settings.max_prediction_age_s))
        return {
          operator_id: row.operator_id,
          worker_name: row.worker_name,
          current_activity: LEGACY_ACTIVITY[live.status] ?? "unknown",
          status: live.status,
          stale: live.stale,
          action: row.action,
          confidence: row.confidence,
          camera_ai_id: row.camera_ai_id,
          session_start_time: row.start_ts,
          last_event_time: row.last_evidence_ts,
        }
      }),
    )
  } catch (error) {
    logDbError("Error fetching current workers", error)
    res.json([])
  }
})

// GET /api/activity?worker_name=...&date=YYYY-MM-DD OR start_date=...&end_date=...
// Status periods of one registered operator, cut to the validated evidence.
app.get("/api/activity", async (req, res) => {
  try {
    const { worker_name } = req.query
    if (!worker_name) {
      return res.status(400).json({ error: "worker_name is required" })
    }
    const dates = dateParams(req, res)
    if (!dates) return
    const settings = await loadSettings(pool, orgOf(req))
    const op = await pool.query(
      "SELECT id, display_name FROM operators WHERE organization_id = $1 AND lower(display_name) = lower($2) ORDER BY active DESC LIMIT 1",
      [orgOf(req), String(worker_name)],
    )
    if (!op.rows[0]) return res.json([])
    const acc = await accountOperator(op.rows[0].id, await dateRange(dates[0], dates[1], settings.timezone), settings)
    const rows = acc.segments
      .filter((s) => s.status !== "UNOBSERVED")
      .map((s, i) => ({
        id: i + 1,
        worker_name: op.rows[0].display_name,
        activity_type: LEGACY_ACTIVITY[s.status] ?? "unknown",
        status: s.status,
        action: s.action,
        confidence: s.confidence,
        source: s.source,
        start_time: s.start,
        end_time: s.open ? null : s.end,
        counted_until: s.end,
        duration_seconds: s.seconds,
        duration_minutes: s.seconds / 60,
      }))
      .reverse()
    res.json(rows)
  } catch (error) {
    logDbError("Error fetching activity", error)
    res.status(500).json({ error: "Failed to fetch activity" })
  }
})

// GET /api/summary?date=YYYY-MM-DD OR start_date=...&end_date=...
// Per operator and category; the categories add up to the elapsed time.
app.get("/api/summary", async (req, res) => {
  try {
    const dates = dateParams(req, res)
    if (!dates) return
    const settings = await loadSettings(pool, orgOf(req))
    const range = await dateRange(dates[0], dates[1], settings.timezone)
    const ops = await pool.query(
      `SELECT DISTINCT o.id, o.display_name FROM operators o
         JOIN operator_state_intervals i ON i.operator_id = o.id AND i.superseded_at IS NULL
        WHERE o.organization_id = $1 AND i.start_ts < $3 AND (i.end_ts IS NULL OR i.end_ts > $2)`,
      [orgOf(req), range.start, range.end],
    )
    const out = []
    for (const op of ops.rows) {
      const acc = await accountOperator(op.id, range, settings)
      // The unobserved remainder of the range is not reported as a category here.
      const observedUnknown = acc.segments.filter((s) => s.category === "unknown" && s.status !== "UNOBSERVED").reduce((a, s) => a + s.seconds, 0)
      for (const [category, seconds] of Object.entries({ ...acc.totals, unknown: observedUnknown })) {
        if (seconds > 0) {
          out.push({ worker_name: op.display_name, operator_id: op.id, activity_type: LEGACY_CATEGORY[category], total_seconds: seconds, total_minutes: seconds / 60 })
        }
      }
    }
    out.sort((a, b) => a.worker_name.localeCompare(b.worker_name) || b.total_seconds - a.total_seconds)
    res.json(out)
  } catch (error) {
    logDbError("Error fetching summary", error)
    res.status(500).json({ error: "Failed to fetch summary" })
  }
})

// =====================
// HEALTH CHECK
// =====================

app.get("/api/health", (req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() })
})

// =====================
// STATIONS ENDPOINTS (WITH CAMERA SUPPORT)
// =====================

const STATION_STREAM = /^\/api\/stream\/(video|rtsp)\/[A-Za-z0-9][A-Za-z0-9 _.%-]{0,190}$/

/** A station may only point at its own organization's cameras, streams and cycle templates. */
async function checkStationRefs(req, res) {
  const { camera_id, camera_stream_url, cycle_template_id } = req.body
  if (camera_stream_url != null && camera_stream_url !== "" && !STATION_STREAM.test(String(camera_stream_url))) {
    res.status(400).json({ error: "camera_stream_url must be one of your BrotherEye camera streams" })
    return false
  }
  if (camera_stream_url) {
    let name
    try {
      name = decodeURIComponent(String(camera_stream_url).split("/").pop())
    } catch {
      name = ""
    }
    const r = await pool.query("SELECT 1 FROM cameras WHERE name = $1 AND organization_id = $2", [name, orgOf(req)])
    if (r.rows.length === 0) {
      res.status(400).json({ error: "Unknown camera" })
      return false
    }
  }
  return checkRefs(req, res, { camera: camera_id, "cycle template": cycle_template_id })
}

// GET /api/stations - get all stations with camera and template info
app.get("/api/stations", async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT s.*, ct.template_name, ct.tolerance_percent,
        COALESCE(
          (SELECT SUM(cs.expected_seconds) FROM cycle_steps cs WHERE cs.template_id = s.cycle_template_id),
          0
        ) AS expected_cycle_seconds,
        c.name AS camera_name,
        CASE WHEN c.id IS NULL THEN NULL ELSE '/api/stream/video/' || c.name END AS camera_stream_url_default
      FROM stations s
      LEFT JOIN cycle_templates ct ON s.cycle_template_id = ct.id AND ct.organization_id = s.organization_id
      LEFT JOIN cameras c ON s.camera_id = c.id AND c.organization_id = s.organization_id
      WHERE s.organization_id = $1
      ORDER BY s.name
    `, [orgOf(req)])
    res.json(result.rows.map((row) => stationForUser(req, row)))
  } catch (error) {
    logDbError("Error fetching stations", error)
    res.status(500).json({ error: "Failed to fetch stations" })
  }
})

// POST /api/stations - create station with optional camera
app.post("/api/stations", async (req, res) => {
  try {
    const { name, station_type, has_robot, is_active, notes, cycle_template_id, camera_id, camera_mode, camera_stream_url, expected_operator_name } = req.body

    if (!name || !station_type) {
      return res.status(400).json({ error: "name and station_type are required" })
    }
    if (!(await checkStationRefs(req, res))) return

    const result = await pool.query(
      `INSERT INTO stations (name, station_type, has_robot, is_active, notes, cycle_template_id, camera_id, camera_mode, camera_stream_url, expected_operator_name, organization_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING *`,
      [name, station_type, has_robot ?? false, is_active ?? true, notes || null, cycle_template_id || null, camera_id || null, camera_mode || "mjpeg", camera_stream_url || null, expected_operator_name || null, orgOf(req)],
    )
    res.status(201).json(result.rows[0])
  } catch (error) {
    logDbError("Error creating station", error)
    if (error.code === "23505") {
      return res.status(400).json({ error: "Station name already exists" })
    }
    res.status(500).json({ error: "Failed to create station" })
  }
})

// GET /api/stations/:id - get single station with camera and template info
app.get("/api/stations/:id", async (req, res) => {
  try {
    const { id } = req.params
    const result = await pool.query(`
      SELECT s.*, ct.template_name, ct.tolerance_percent,
        COALESCE(
          (SELECT SUM(cs.expected_seconds) FROM cycle_steps cs WHERE cs.template_id = s.cycle_template_id),
          0
        ) AS expected_cycle_seconds,
        c.name AS camera_name,
        CASE WHEN c.id IS NULL THEN NULL ELSE '/api/stream/video/' || c.name END AS camera_stream_url_default
      FROM stations s
      LEFT JOIN cycle_templates ct ON s.cycle_template_id = ct.id AND ct.organization_id = s.organization_id
      LEFT JOIN cameras c ON s.camera_id = c.id AND c.organization_id = s.organization_id
      WHERE s.id = $1 AND s.organization_id = $2
    `, [id, orgOf(req)])

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Station not found" })
    }
    res.json(stationForUser(req, result.rows[0]))
  } catch (error) {
    logDbError("Error fetching station", error)
    res.status(500).json({ error: "Failed to fetch station" })
  }
})

// PUT /api/stations/:id - update station with camera support
app.put("/api/stations/:id", async (req, res) => {
  try {
    const { id } = req.params
    const { name, station_type, has_robot, is_active, notes, cycle_template_id, camera_id, camera_mode, camera_stream_url, expected_operator_name } = req.body
    if (!(await checkStationRefs(req, res))) return

    const result = await pool.query(
      `UPDATE stations
       SET name = COALESCE($1, name),
           station_type = COALESCE($2, station_type),
           has_robot = COALESCE($3, has_robot),
           is_active = COALESCE($4, is_active),
           notes = $5,
           cycle_template_id = $6,
           camera_id = $7,
           camera_mode = COALESCE($8, camera_mode),
           camera_stream_url = $9,
           expected_operator_name = $10
       WHERE id = $11 AND organization_id = $12
       RETURNING *`,
      [name, station_type, has_robot, is_active, notes, cycle_template_id || null, camera_id || null, camera_mode, camera_stream_url || null, expected_operator_name, id, orgOf(req)],
    )

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Station not found" })
    }
    res.json(stationForUser(req, result.rows[0]))
  } catch (error) {
    logDbError("Error updating station", error)
    if (error.code === "23505") {
      return res.status(400).json({ error: "Station name already exists" })
    }
    res.status(500).json({ error: "Failed to update station" })
  }
})

// DELETE /api/stations/:id
app.delete("/api/stations/:id", async (req, res) => {
  try {
    const { id } = req.params
    const result = await pool.query("DELETE FROM stations WHERE id = $1 AND organization_id = $2 RETURNING *", [id, orgOf(req)])

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Station not found" })
    }
    res.json({ success: true, deleted: result.rows[0] })
  } catch (error) {
    logDbError("Error deleting station", error)
    res.status(500).json({ error: "Failed to delete station" })
  }
})

// =====================
// SHIFTS ENDPOINTS
// =====================

// GET /api/shifts
app.get("/api/shifts", async (req, res) => {
  try {
    const result = await pool.query(`SELECT * FROM shifts WHERE organization_id = $1 ORDER BY start_time`, [orgOf(req)])
    res.json(result.rows)
  } catch (error) {
    logDbError("Error fetching shifts", error)
    res.status(500).json({ error: "Failed to fetch shifts" })
  }
})

// POST /api/shifts
app.post("/api/shifts", async (req, res) => {
  try {
    const { shift_name, start_time, end_time } = req.body

    if (!shift_name || !start_time || !end_time) {
      return res.status(400).json({ error: "shift_name, start_time, and end_time are required" })
    }

    const result = await pool.query(
      `INSERT INTO shifts (shift_name, start_time, end_time, organization_id)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [shift_name, start_time, end_time, orgOf(req)],
    )
    res.status(201).json(result.rows[0])
  } catch (error) {
    logDbError("Error creating shift", error)
    res.status(500).json({ error: "Failed to create shift" })
  }
})

// PUT /api/shifts/:id
app.put("/api/shifts/:id", async (req, res) => {
  try {
    const { id } = req.params
    const { shift_name, start_time, end_time } = req.body

    const result = await pool.query(
      `UPDATE shifts
       SET shift_name = COALESCE($1, shift_name),
           start_time = COALESCE($2, start_time),
           end_time = COALESCE($3, end_time)
       WHERE id = $4 AND organization_id = $5
       RETURNING *`,
      [shift_name, start_time, end_time, id, orgOf(req)],
    )

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Shift not found" })
    }
    res.json(result.rows[0])
  } catch (error) {
    logDbError("Error updating shift", error)
    res.status(500).json({ error: "Failed to update shift" })
  }
})

// DELETE /api/shifts/:id
app.delete("/api/shifts/:id", async (req, res) => {
  try {
    const { id } = req.params
    const result = await pool.query("DELETE FROM shifts WHERE id = $1 AND organization_id = $2 RETURNING *", [id, orgOf(req)])

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Shift not found" })
    }
    res.json({ success: true, deleted: result.rows[0] })
  } catch (error) {
    logDbError("Error deleting shift", error)
    res.status(500).json({ error: "Failed to delete shift" })
  }
})

// =====================
// PLANNING ENDPOINTS
// =====================

// GET /api/planning?date=YYYY-MM-DD
app.get("/api/planning", async (req, res) => {
  try {
    const { date } = req.query

    if (!date) {
      return res.status(400).json({ error: "date is required" })
    }
    if (!isISODate(date)) {
      return res.status(400).json({ error: "date must be YYYY-MM-DD" })
    }

    const result = await pool.query(
      `SELECT sp.*, s.name AS station_name, s.station_type, sh.shift_name, sh.start_time AS shift_start, sh.end_time AS shift_end
       FROM station_plan sp
       JOIN stations s ON sp.station_id = s.id
       JOIN shifts sh ON sp.shift_id = sh.id
       WHERE sp.plan_date = $1 AND sp.organization_id = $2
       ORDER BY sh.start_time, s.name`,
      [date, orgOf(req)],
    )
    res.json(result.rows)
  } catch (error) {
    logDbError("Error fetching planning", error)
    res.status(500).json({ error: "Failed to fetch planning" })
  }
})

// POST /api/planning
app.post("/api/planning", async (req, res) => {
  try {
    const { plan_date, shift_id, station_id, worker_name } = req.body

    if (!plan_date || !shift_id || !station_id) {
      return res.status(400).json({ error: "plan_date, shift_id, and station_id are required" })
    }
    if (!isISODate(plan_date)) {
      return res.status(400).json({ error: "plan_date must be YYYY-MM-DD" })
    }
    if (!(await checkRefs(req, res, { shift: shift_id, station: station_id }))) return

    // Check for duplicate worker assignment in same shift
    if (worker_name) {
      const duplicateCheck = await pool.query(
        `SELECT 1 FROM station_plan
         WHERE plan_date = $1 AND shift_id = $2 AND worker_name = $3 AND station_id != $4 AND organization_id = $5`,
        [plan_date, shift_id, worker_name, station_id, orgOf(req)],
      )
      if (duplicateCheck.rows.length > 0) {
        return res.status(400).json({
          error: `Worker ${worker_name} is already assigned to another station in this shift`,
          warning: true,
        })
      }
    }

    const result = await pool.query(
      `INSERT INTO station_plan (plan_date, shift_id, station_id, worker_name, organization_id)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (plan_date, shift_id, station_id)
       DO UPDATE SET worker_name = $4
       RETURNING *`,
      [plan_date, shift_id, station_id, worker_name || null, orgOf(req)],
    )
    res.status(201).json(result.rows[0])
  } catch (error) {
    logDbError("Error creating/updating planning", error)
    res.status(500).json({ error: "Failed to create/update planning" })
  }
})

// POST /api/planning/import-csv[?dry_run=1] - the only upload endpoint (CSV only).
// See csv-import.js for the checks. dry_run=1 validates and returns the parsed
// rows for the preview without writing anything.
app.post(
  "/api/planning/import-csv",
  (req, res, next) => {
    try {
      req.csvFileName = checkCsvRequest(req)
      next()
    } catch (e) {
      if (e instanceof CsvRejected) return res.status(e.status).json({ error: e.message })
      next(e)
    }
  },
  express.raw({ type: "text/csv", limit: CSV_LIMIT_BYTES }),
  async (req, res) => {
  try {
    let entries, parseErrors
    try {
      const text = sniffCsv(req.body)
      ;({ entries, errors: parseErrors } = toPlanningEntries(parseCsv(text)))
    } catch (e) {
      if (e instanceof CsvRejected) return res.status(e.status).json({ error: e.message })
      throw e
    }
    if (entries.length === 0) {
      return res.status(400).json({ error: "No valid rows in the file", errors: parseErrors })
    }
    if (req.query.dry_run === "1") {
      return res.json({ file: req.csvFileName, rows: entries, errors: parseErrors })
    }

    const org = orgOf(req)
    const client = await pool.connect()
    try {
      await client.query("BEGIN")

      // Get the organization's stations
      const stationsResult = await client.query("SELECT id, name FROM stations WHERE organization_id = $1", [org])
      const stationMap = {}
      stationsResult.rows.forEach(s => {
        stationMap[s.name.toLowerCase()] = s.id
      })

      // Get existing shifts
      const shiftsResult = await client.query("SELECT id, shift_name FROM shifts WHERE organization_id = $1", [org])
      const shiftMap = {}
      shiftsResult.rows.forEach(s => {
        const shiftNum = s.shift_name.match(/\d+/)?.[0]
        if (shiftNum) {
          shiftMap[parseInt(shiftNum)] = s.id
        }
        // Also map by full name lowercase
        shiftMap[s.shift_name.toLowerCase()] = s.id
      })

      // If no shifts exist, create default shifts
      if (shiftsResult.rows.length === 0) {
        const defaultShifts = [
          { name: 'Morning', start: '06:00:00', end: '14:00:00' },
          { name: 'Evening', start: '14:00:00', end: '22:00:00' },
          { name: 'Night', start: '22:00:00', end: '06:00:00' }
        ]
        for (let i = 0; i < defaultShifts.length; i++) {
          const shift = defaultShifts[i]
          const result = await client.query(
            "INSERT INTO shifts (shift_name, start_time, end_time, organization_id) VALUES ($1, $2, $3, $4) RETURNING id",
            [shift.name, shift.start, shift.end, org]
          )
          shiftMap[i + 1] = result.rows[0].id
          shiftMap[shift.name.toLowerCase()] = result.rows[0].id
        }
      }

      let imported = 0
      let stationsCreated = 0
      const errors = []

      for (const entry of entries) {
        const { date, operator_name, station_name, shift_number } = entry

        if (!date || !station_name) {
          errors.push(`Missing date or station_name for entry`)
          continue
        }

        // Auto-create station if it doesn't exist (administrator only: a viewer's
        // schedule upload may fill in existing stations, never add new ones).
        let stationId = stationMap[station_name.toLowerCase()]
        if (!stationId && req.user.role !== "admin") {
          errors.push(`Unknown station "${station_name}": only your administrator can add stations`)
          continue
        }
        if (!stationId) {
          const newStation = await client.query(
            `INSERT INTO stations (name, station_type, has_robot, is_active, notes, organization_id)
             VALUES ($1, 'Assembly', false, true, 'Auto-created from planning import', $2)
             ON CONFLICT (organization_id, name) DO UPDATE SET name = EXCLUDED.name
             RETURNING id`,
            [station_name, org]
          )
          stationId = newStation.rows[0].id
          stationMap[station_name.toLowerCase()] = stationId
          stationsCreated++
        }

        // Get shift ID (default to shift 1 if not found)
        const shiftId = shiftMap[shift_number] || shiftMap[1] || Object.values(shiftMap)[0]
        if (!shiftId) {
          errors.push(`No shifts available for ${station_name}`)
          continue
        }

        // Insert planning entry
        await client.query(
          `INSERT INTO station_plan (plan_date, shift_id, station_id, worker_name, organization_id)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (plan_date, shift_id, station_id)
           DO UPDATE SET worker_name = $4`,
          [date, shiftId, stationId, operator_name || null, org]
        )
        imported++
      }

      await client.query("COMMIT")

      res.json({
        success: true,
        imported,
        stations_created: stationsCreated,
        errors: [...parseErrors, ...errors].slice(0, 20),
      })
    } catch (e) {
      await client.query("ROLLBACK")
      throw e
    } finally {
      client.release()
    }
  } catch (error) {
    logDbError("Error importing planning CSV", error)
    res.status(500).json({ error: "Failed to import planning" })
  }
})

// DELETE /api/planning/:id
app.delete("/api/planning/:id", async (req, res) => {
  try {
    const { id } = req.params
    const result = await pool.query("DELETE FROM station_plan WHERE id = $1 AND organization_id = $2 RETURNING *", [id, orgOf(req)])

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Planning entry not found" })
    }
    res.json({ success: true, deleted: result.rows[0] })
  } catch (error) {
    logDbError("Error deleting planning", error)
    res.status(500).json({ error: "Failed to delete planning" })
  }
})

// =====================
// CYCLE TEMPLATES ENDPOINTS
// =====================

// GET /api/cycle-templates?station_type=Assembly
app.get("/api/cycle-templates", async (req, res) => {
  try {
    const { station_type } = req.query

    let query = `
      SELECT ct.*,
        COALESCE((SELECT SUM(cs.expected_seconds) FROM cycle_steps cs WHERE cs.template_id = ct.id), 0) AS total_expected_seconds
      FROM cycle_templates ct
      WHERE ct.organization_id = $1
    `
    const params = [orgOf(req)]

    if (station_type) {
      query += " AND ct.station_type = $2"
      params.push(String(station_type))
    }
    query += " ORDER BY ct.template_name"

    const result = await pool.query(query, params)
    res.json(result.rows)
  } catch (error) {
    logDbError("Error fetching cycle templates", error)
    res.status(500).json({ error: "Failed to fetch cycle templates" })
  }
})

// POST /api/cycle-templates
app.post("/api/cycle-templates", async (req, res) => {
  try {
    const { station_type, template_name, tolerance_percent } = req.body

    if (!station_type || !template_name) {
      return res.status(400).json({ error: "station_type and template_name are required" })
    }

    const result = await pool.query(
      `INSERT INTO cycle_templates (station_type, template_name, tolerance_percent, organization_id)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [station_type, template_name, tolerance_percent ?? 20, orgOf(req)],
    )
    res.status(201).json(result.rows[0])
  } catch (error) {
    logDbError("Error creating cycle template", error)
    res.status(500).json({ error: "Failed to create cycle template" })
  }
})

// PUT /api/cycle-templates/:id
app.put("/api/cycle-templates/:id", async (req, res) => {
  try {
    const { id } = req.params
    const { station_type, template_name, tolerance_percent } = req.body

    const result = await pool.query(
      `UPDATE cycle_templates
       SET station_type = COALESCE($1, station_type),
           template_name = COALESCE($2, template_name),
           tolerance_percent = COALESCE($3, tolerance_percent)
       WHERE id = $4 AND organization_id = $5
       RETURNING *`,
      [station_type, template_name, tolerance_percent, id, orgOf(req)],
    )

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Cycle template not found" })
    }
    res.json(result.rows[0])
  } catch (error) {
    logDbError("Error updating cycle template", error)
    res.status(500).json({ error: "Failed to update cycle template" })
  }
})

// DELETE /api/cycle-templates/:id
app.delete("/api/cycle-templates/:id", async (req, res) => {
  try {
    const { id } = req.params
    const result = await pool.query("DELETE FROM cycle_templates WHERE id = $1 AND organization_id = $2 RETURNING *", [id, orgOf(req)])

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Cycle template not found" })
    }
    res.json({ success: true, deleted: result.rows[0] })
  } catch (error) {
    logDbError("Error deleting cycle template", error)
    res.status(500).json({ error: "Failed to delete cycle template" })
  }
})

// GET /api/cycle-templates/:id/steps
app.get("/api/cycle-templates/:id/steps", async (req, res) => {
  try {
    const { id } = req.params
    const result = await pool.query(
      `SELECT cs.* FROM cycle_steps cs
       JOIN cycle_templates ct ON ct.id = cs.template_id
       WHERE cs.template_id = $1 AND ct.organization_id = $2
       ORDER BY cs.step_order`,
      [id, orgOf(req)],
    )
    res.json(result.rows)
  } catch (error) {
    logDbError("Error fetching cycle steps", error)
    res.status(500).json({ error: "Failed to fetch cycle steps" })
  }
})

// POST /api/cycle-templates/:id/steps
app.post("/api/cycle-templates/:id/steps", async (req, res) => {
  try {
    const { id } = req.params
    const { step_name, expected_seconds, step_order } = req.body

    if (!step_name || expected_seconds === undefined || step_order === undefined) {
      return res.status(400).json({ error: "step_name, expected_seconds, and step_order are required" })
    }
    const template = await pool.query(BELONGS["cycle template"], [id, orgOf(req)])
    if (template.rows.length === 0) {
      return res.status(404).json({ error: "Cycle template not found" })
    }

    const result = await pool.query(
      `INSERT INTO cycle_steps (template_id, step_name, expected_seconds, step_order)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [id, step_name, expected_seconds, step_order],
    )
    res.status(201).json(result.rows[0])
  } catch (error) {
    logDbError("Error creating cycle step", error)
    res.status(500).json({ error: "Failed to create cycle step" })
  }
})

// PUT /api/cycle-steps/:id
app.put("/api/cycle-steps/:id", async (req, res) => {
  try {
    const { id } = req.params
    const { step_name, expected_seconds, step_order } = req.body

    const result = await pool.query(
      `UPDATE cycle_steps cs
       SET step_name = COALESCE($1, cs.step_name),
           expected_seconds = COALESCE($2, cs.expected_seconds),
           step_order = COALESCE($3, cs.step_order)
       FROM cycle_templates ct
       WHERE cs.id = $4 AND ct.id = cs.template_id AND ct.organization_id = $5
       RETURNING cs.*`,
      [step_name, expected_seconds, step_order, id, orgOf(req)],
    )

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Cycle step not found" })
    }
    res.json(result.rows[0])
  } catch (error) {
    logDbError("Error updating cycle step", error)
    res.status(500).json({ error: "Failed to update cycle step" })
  }
})

// DELETE /api/cycle-steps/:id
app.delete("/api/cycle-steps/:id", async (req, res) => {
  try {
    const { id } = req.params
    const result = await pool.query(
      `DELETE FROM cycle_steps cs USING cycle_templates ct
       WHERE cs.id = $1 AND ct.id = cs.template_id AND ct.organization_id = $2
       RETURNING cs.*`,
      [id, orgOf(req)],
    )

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Cycle step not found" })
    }
    res.json({ success: true, deleted: result.rows[0] })
  } catch (error) {
    logDbError("Error deleting cycle step", error)
    res.status(500).json({ error: "Failed to delete cycle step" })
  }
})

// =====================
// ALERTS ENDPOINTS
// =====================

// GET /api/alerts?date=YYYY-MM-DD&status=Open
app.get("/api/alerts", async (req, res) => {
  try {
    const { date, status } = req.query

    let query = `
      SELECT a.*, s.name AS station_name, sh.shift_name
      FROM alerts a
      LEFT JOIN stations s ON a.station_id = s.id
      LEFT JOIN shifts sh ON a.shift_id = sh.id
      WHERE a.organization_id = $1
    `
    const params = [orgOf(req)]
    let idx = 2

    if (date) {
      if (!isISODate(date)) return res.status(400).json({ error: "date must be YYYY-MM-DD" })
      query += ` AND a.plan_date = $${idx++}`
      params.push(date)
    }
    if (status) {
      query += ` AND a.status = $${idx++}`
      params.push(String(status))
    }
    query += " ORDER BY a.created_at DESC"

    const result = await pool.query(query, params)
    res.json(result.rows)
  } catch (error) {
    logDbError("Error fetching alerts", error)
    res.status(500).json({ error: "Failed to fetch alerts" })
  }
})

// PUT /api/alerts/:id/status
app.put("/api/alerts/:id/status", async (req, res) => {
  try {
    const { id } = req.params
    const { status } = req.body

    if (!status || !["Open", "Acknowledged", "Resolved"].includes(status)) {
      return res.status(400).json({ error: "Valid status required: Open, Acknowledged, or Resolved" })
    }

    const who = `user:${req.user.id}`
    const result = await pool.query(
      `UPDATE alerts SET status = $1, updated_at = NOW(),
              acknowledged_at = CASE WHEN $1 IN ('Acknowledged', 'Resolved') THEN COALESCE(acknowledged_at, NOW()) ELSE acknowledged_at END,
              acknowledged_by = CASE WHEN $1 IN ('Acknowledged', 'Resolved') THEN COALESCE(acknowledged_by, $4) ELSE acknowledged_by END,
              resolved_at = CASE WHEN $1 = 'Resolved' THEN COALESCE(resolved_at, NOW()) WHEN $1 = 'Open' THEN NULL ELSE resolved_at END,
              resolved_by = CASE WHEN $1 = 'Resolved' THEN COALESCE(resolved_by, $4) WHEN $1 = 'Open' THEN NULL ELSE resolved_by END
        WHERE id = $2 AND organization_id = $3 RETURNING *`,
      [status, id, orgOf(req), who],
    )

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Alert not found" })
    }
    res.json(result.rows[0])
  } catch (error) {
    if (error?.code === "23505") return res.status(409).json({ error: "A newer alert for the same issue is already open" })
    logDbError("Error updating alert status", error)
    res.status(500).json({ error: "Failed to update alert status" })
  }
})

// POST /api/alerts/recompute - recompute alerts for a given date
app.post("/api/alerts/recompute", async (req, res) => {
  try {
    const date = req.query.date || new Date().toISOString().split("T")[0]
    if (!isISODate(date)) return res.status(400).json({ error: "date must be YYYY-MM-DD" })
    // Only this organization's stations, shifts, plans and activity are looked at.
    const org = orgOf(req)

    let alertsCreated = 0
    const client = await pool.connect()

    try {
      await client.query("BEGIN")

      // Get all stations and shifts with their times (calculate expected_cycle_seconds from cycle_steps)
      const stationsResult = await client.query(`
        SELECT s.id, s.name, s.cycle_template_id, ct.tolerance_percent,
          COALESCE(
            (SELECT SUM(cs.expected_seconds) FROM cycle_steps cs WHERE cs.template_id = s.cycle_template_id),
            0
          ) AS expected_cycle_seconds
        FROM stations s
        LEFT JOIN cycle_templates ct ON s.cycle_template_id = ct.id AND ct.organization_id = s.organization_id
        WHERE s.is_active = true AND s.organization_id = $1
      `, [org])
      const shiftsResult = await client.query("SELECT id, shift_name, start_time, end_time FROM shifts WHERE organization_id = $1", [org])

      // Get station plans for the date
      const plansResult = await client.query(
        `SELECT sp.*, s.name as station_name, sh.shift_name, sh.start_time as shift_start, sh.end_time as shift_end
         FROM station_plan sp
         JOIN stations s ON s.id = sp.station_id
         JOIN shifts sh ON sh.id = sp.shift_id
         WHERE sp.plan_date = $1 AND sp.organization_id = $2`,
        [date, org]
      )

      // Helper to create alert if not exists
      const createAlertIfNotExists = async (alertData) => {
        const { plan_date, station_id, shift_id, worker_name, alert_type, severity, message } = alertData
        const existing = await client.query(
          `SELECT id FROM alerts
           WHERE plan_date = $1
           AND COALESCE(station_id, 0) = COALESCE($2, 0)
           AND COALESCE(shift_id, 0) = COALESCE($3, 0)
           AND COALESCE(worker_name, '') = COALESCE($4, '')
           AND alert_type = $5 AND status != 'Resolved'
           AND organization_id = $6`,
          [plan_date, station_id || null, shift_id || null, worker_name || null, alert_type, org]
        )

        if (existing.rows.length === 0) {
          await client.query(
            `INSERT INTO alerts (plan_date, station_id, shift_id, worker_name, alert_type, severity, message, status, organization_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'Open', $8)`,
            [plan_date, station_id || null, shift_id || null, worker_name || null, alert_type, severity, message, org]
          )
          alertsCreated++
          return true
        }
        return false
      }

      // 1. Check for missing operators (stations without assigned workers)
      for (const station of stationsResult.rows) {
        for (const shift of shiftsResult.rows) {
          const plan = plansResult.rows.find(
            p => p.station_id === station.id && p.shift_id === shift.id
          )

          if (!plan || !plan.worker_name) {
            await createAlertIfNotExists({
              plan_date: date,
              station_id: station.id,
              shift_id: shift.id,
              alert_type: 'MissingOperator',
              severity: 'Warning',
              message: `No operator assigned to ${station.name} for ${shift.shift_name} shift`
            })
          }
        }
      }

      // 2. Check for operator not present at station (assigned but no activity)
      const now = new Date()
      const currentTime = now.toTimeString().slice(0, 8) // HH:MM:SS format

      // Get current worker states from activity_state table
      const currentWorkersResult = await client.query(
        `SELECT worker_name, last_activity, last_seen_time FROM activity_state WHERE organization_id = $1`,
        [org]
      )
      const currentWorkerStates = {}
      for (const w of currentWorkersResult.rows) {
        currentWorkerStates[w.worker_name] = {
          lastActivity: w.last_activity,
          lastSeen: w.last_seen_time
        }
      }

      for (const plan of plansResult.rows) {
        // Check if current time is within shift hours
        const isCurrentShift = currentTime >= plan.shift_start && currentTime <= plan.shift_end

        if (isCurrentShift && plan.worker_name) {
          // Check activity_state for this worker
          const workerState = currentWorkerStates[plan.worker_name]
          const isStale = !workerState ||
            !workerState.lastSeen ||
            (now - new Date(workerState.lastSeen)) > 5 * 60 * 1000 // 5 minutes stale threshold

          // Also check activity_logs as fallback
          const recentActivity = await client.query(
            `SELECT COUNT(*) as count FROM activity_logs
             WHERE worker_name = $1 AND organization_id = $2
             AND start_time > NOW() - INTERVAL '15 minutes'`,
            [plan.worker_name, org]
          )

          const hasRecentActivity = parseInt(recentActivity.rows[0].count) > 0

          if (isStale && !hasRecentActivity) {
            await createAlertIfNotExists({
              plan_date: date,
              station_id: plan.station_id,
              shift_id: plan.shift_id,
              worker_name: plan.worker_name,
              alert_type: 'OperatorNotPresent',
              severity: 'Error',
              message: `${plan.worker_name} is assigned to ${plan.station_name} but is not detected as active`
            })
          }
        }
      }

      // 3. Check for operator idle (assigned, present but not working)
      for (const plan of plansResult.rows) {
        const isCurrentShift = currentTime >= plan.shift_start && currentTime <= plan.shift_end

        if (isCurrentShift && plan.worker_name) {
          // Check if operator has activity but last activity was "idle" or break > 10 min
          const lastActivity = await client.query(
            `SELECT activity_type, start_time, end_time
             FROM activity_logs
             WHERE worker_name = $1 AND organization_id = $2
             ORDER BY start_time DESC LIMIT 1`,
            [plan.worker_name, org]
          )

          if (lastActivity.rows.length > 0) {
            const lastAct = lastActivity.rows[0]
            const idleTypes = ['idle', 'break', 'waiting', 'stopped']

            if (idleTypes.includes(lastAct.activity_type?.toLowerCase())) {
              const idleMinutes = lastAct.end_time
                ? (new Date(lastAct.end_time) - new Date(lastAct.start_time)) / 60000
                : (now - new Date(lastAct.start_time)) / 60000

              if (idleMinutes > 10) {
                await createAlertIfNotExists({
                  plan_date: date,
                  station_id: plan.station_id,
                  shift_id: plan.shift_id,
                  worker_name: plan.worker_name,
                  alert_type: 'OperatorIdle',
                  severity: 'Warning',
                  message: `${plan.worker_name} at ${plan.station_name} has been idle for ${Math.round(idleMinutes)} minutes`
                })
              }
            }
          }
        }
      }

      // 4. Check for overtime alerts
      for (const plan of plansResult.rows) {
        if (plan.worker_name) {
          // Check if operator is working past their shift end time
          const shiftEndToday = new Date(`${date}T${plan.shift_end}`)

          if (now > shiftEndToday) {
            // Check if they have activity after shift end
            const overtimeActivity = await client.query(
              `SELECT COUNT(*) as count FROM activity_logs
               WHERE worker_name = $1 AND organization_id = $4
               AND DATE(start_time) = $2
               AND start_time::time > $3`,
              [plan.worker_name, date, plan.shift_end, org]
            )

            if (parseInt(overtimeActivity.rows[0].count) > 0) {
              const overtimeMinutes = Math.round((now - shiftEndToday) / 60000)
              await createAlertIfNotExists({
                plan_date: date,
                station_id: plan.station_id,
                shift_id: plan.shift_id,
                worker_name: plan.worker_name,
                alert_type: 'OvertimeAlert',
                severity: 'Info',
                message: `${plan.worker_name} is working ${overtimeMinutes} minutes overtime at ${plan.station_name}`
              })
            }
          }
        }
      }

      // 5. Check for cycle time issues (too slow or record-breaking fast)
      // Based on workers assigned to stations via planning
      for (const plan of plansResult.rows) {
        if (!plan.worker_name) continue

        // Find the station and its expected cycle time
        const station = stationsResult.rows.find(s => s.id === plan.station_id)
        if (!station || !station.expected_cycle_seconds) continue

        const tolerance = station.tolerance_percent || 20
        const expectedCycle = station.expected_cycle_seconds
        const minAcceptable = expectedCycle * (1 - tolerance / 100)
        const maxAcceptable = expectedCycle * (1 + tolerance / 100)

        // Get today's cycle times for this worker (activity_logs doesn't have station_id, so we check by worker)
        const cycleTimes = await client.query(
          `SELECT worker_name,
                  AVG(EXTRACT(EPOCH FROM (end_time - start_time))) as avg_cycle,
                  MIN(EXTRACT(EPOCH FROM (end_time - start_time))) as min_cycle,
                  COUNT(*) as cycle_count
           FROM activity_logs
           WHERE worker_name = $1 AND organization_id = $3
           AND DATE(start_time) = $2
           AND activity_type = 'cycle'
           AND end_time IS NOT NULL
           GROUP BY worker_name`,
          [plan.worker_name, date, org]
        )

        for (const ct of cycleTimes.rows) {
          // Check for slow cycles
          if (ct.avg_cycle > maxAcceptable) {
            await createAlertIfNotExists({
              plan_date: date,
              station_id: station.id,
              worker_name: ct.worker_name,
              alert_type: 'CycleTooSlow',
              severity: 'Warning',
              message: `${ct.worker_name} avg cycle time (${Math.round(ct.avg_cycle)}s) exceeds expected (${expectedCycle}s) at ${station.name}`
            })
          }

          // Check for record-breaking fast cycles (potential quality issue or new record)
          if (ct.min_cycle < minAcceptable && ct.cycle_count >= 3) {
            // Check if this is actually a new record for this worker
            const historicalMin = await client.query(
              `SELECT MIN(EXTRACT(EPOCH FROM (end_time - start_time))) as all_time_min
               FROM activity_logs
               WHERE worker_name = $1 AND organization_id = $3
               AND activity_type = 'cycle'
               AND end_time IS NOT NULL
               AND DATE(start_time) < $2`,
              [ct.worker_name, date, org]
            )

            const allTimeMin = historicalMin.rows[0]?.all_time_min

            if (!allTimeMin || ct.min_cycle < allTimeMin) {
              await createAlertIfNotExists({
                plan_date: date,
                station_id: station.id,
                worker_name: ct.worker_name,
                alert_type: 'FastCycleRecord',
                severity: 'Info',
                message: `${ct.worker_name} set new cycle time record (${Math.round(ct.min_cycle)}s) at ${station.name}!`
              })
            }
          }
        }
      }

      // 6. Check for stale data (workers with no recent activity)
      const activityResult = await client.query(
        `SELECT DISTINCT worker_name, MAX(start_time) as last_activity
         FROM activity_logs
         WHERE DATE(start_time) = $1 AND organization_id = $2
         GROUP BY worker_name
         HAVING MAX(start_time) < NOW() - INTERVAL '30 minutes'`,
        [date, org]
      )

      for (const stale of activityResult.rows) {
        await createAlertIfNotExists({
          plan_date: date,
          worker_name: stale.worker_name,
          alert_type: 'DataStale',
          severity: 'Warning',
          message: `No recent activity data from ${stale.worker_name}`
        })
      }

      await client.query("COMMIT")
      res.json({ success: true, alerts_created: alertsCreated })
    } catch (e) {
      await client.query("ROLLBACK")
      throw e
    } finally {
      client.release()
    }
  } catch (error) {
    logDbError("Error recomputing alerts", error)
    res.status(500).json({ error: "Failed to recompute alerts" })
  }
})

// POST /api/alerts - create a new alert manually
app.post("/api/alerts", async (req, res) => {
  try {
    const { plan_date, station_id, shift_id, worker_name, alert_type, severity, message } = req.body

    if (!plan_date || !alert_type || !severity || !message) {
      return res.status(400).json({ error: "plan_date, alert_type, severity, and message are required" })
    }
    if (!isISODate(plan_date)) {
      return res.status(400).json({ error: "plan_date must be YYYY-MM-DD" })
    }
    if (!["Info", "Warning", "Error"].includes(severity)) {
      return res.status(400).json({ error: "severity must be Info, Warning, or Error" })
    }
    if (!(await checkRefs(req, res, { station: station_id, shift: shift_id }))) return

    const result = await pool.query(
      `INSERT INTO alerts (plan_date, station_id, shift_id, worker_name, alert_type, severity, message, status, organization_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'Open', $8)
       RETURNING *`,
      [plan_date, station_id || null, shift_id || null, worker_name || null, alert_type, severity, message, orgOf(req)]
    )

    // Fetch with station and shift names
    const alert = await pool.query(
      `SELECT a.*, s.name AS station_name, sh.shift_name
       FROM alerts a
       LEFT JOIN stations s ON a.station_id = s.id
       LEFT JOIN shifts sh ON a.shift_id = sh.id
       WHERE a.id = $1 AND a.organization_id = $2`,
      [result.rows[0].id, orgOf(req)]
    )

    res.status(201).json(alert.rows[0])
  } catch (error) {
    logDbError("Error creating alert", error)
    res.status(500).json({ error: "Failed to create alert" })
  }
})

// =====================
// DASHBOARD WIDGETS ENDPOINTS
// =====================

// Auto-create dashboard_widgets table if not exists
async function ensureDashboardWidgetsTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS dashboard_widgets (
        id SERIAL PRIMARY KEY,
        user_id VARCHAR(100) NOT NULL DEFAULT 'default',
        page_index INTEGER NOT NULL DEFAULT 0,
        position INTEGER NOT NULL DEFAULT 0,
        widget_type VARCHAR(50) NOT NULL,
        config JSONB DEFAULT '{}',
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `)
    // Check if any default widgets exist for 'default' user
    const check = await pool.query(`SELECT COUNT(*) FROM dashboard_widgets WHERE user_id = 'default'`)
    if (parseInt(check.rows[0].count) === 0) {
      // Insert default widgets
      await pool.query(`
        INSERT INTO dashboard_widgets (user_id, page_index, position, widget_type, config) VALUES
        ('default', 0, 0, 'stats', '{}'),
        ('default', 0, 1, 'quick_links', '{}'),
        ('default', 0, 2, 'live_operators', '{"limit": 6}'),
        ('default', 0, 3, 'alerts_list', '{"limit": 5}')
      `)
      console.log("[Dashboard] Created default widgets")
    }
  } catch (e) {
    logDbError("[Dashboard] Failed to ensure widgets table", e)
  }
}
ensureDashboardWidgetsTable()

// GET /api/dashboard/widgets?user_id=...
app.get("/api/dashboard/widgets", async (req, res) => {
  try {
    const userId = String(req.user.id) // never taken from the request
    const result = await pool.query(
      `SELECT * FROM dashboard_widgets WHERE user_id = $1 ORDER BY page_index, position`,
      [userId]
    )
    res.json(result.rows)
  } catch (error) {
    logDbError("Error fetching dashboard widgets", error)
    res.status(500).json({ error: "Failed to fetch dashboard widgets" })
  }
})

// POST /api/dashboard/widgets - create new widget
app.post("/api/dashboard/widgets", async (req, res) => {
  try {
    const { page_index = 0, position = 0, widget_type, config = {} } = req.body
    const user_id = String(req.user.id)

    if (!widget_type) {
      return res.status(400).json({ error: "widget_type is required" })
    }

    const validTypes = ["stats", "quick_links", "camera_grid", "operator_pie", "alerts_list", "live_operators"]
    if (!validTypes.includes(widget_type)) {
      return res.status(400).json({ error: `widget_type must be one of: ${validTypes.join(", ")}` })
    }

    const result = await pool.query(
      `INSERT INTO dashboard_widgets (user_id, page_index, position, widget_type, config)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [user_id, page_index, position, widget_type, JSON.stringify(config)]
    )
    res.status(201).json(result.rows[0])
  } catch (error) {
    logDbError("Error creating dashboard widget", error)
    res.status(500).json({ error: "Failed to create dashboard widget" })
  }
})

// PUT /api/dashboard/widgets/bulk-reorder - reorder multiple widgets at once
// NOTE: This route MUST be defined BEFORE the :id route, otherwise Express matches "bulk-reorder" as an :id
app.put("/api/dashboard/widgets/bulk-reorder", async (req, res) => {
  try {
    const { widgets } = req.body // Array of { id, page_index, position }

    if (!Array.isArray(widgets)) {
      return res.status(400).json({ error: "widgets array is required" })
    }

    const client = await pool.connect()
    try {
      await client.query("BEGIN")

      for (const w of widgets) {
        await client.query(
          `UPDATE dashboard_widgets SET page_index = $1, position = $2, updated_at = NOW() WHERE id = $3 AND user_id = $4`,
          [w.page_index, w.position, w.id, String(req.user.id)]
        )
      }

      await client.query("COMMIT")
      res.json({ success: true, updated: widgets.length })
    } catch (e) {
      await client.query("ROLLBACK")
      throw e
    } finally {
      client.release()
    }
  } catch (error) {
    logDbError("Error bulk reordering widgets", error)
    res.status(500).json({ error: "Failed to reorder widgets" })
  }
})

// PUT /api/dashboard/widgets/:id - update widget
app.put("/api/dashboard/widgets/:id", async (req, res) => {
  try {
    const { id } = req.params
    const { page_index, position, widget_type, config } = req.body

    const result = await pool.query(
      `UPDATE dashboard_widgets
       SET page_index = COALESCE($1, page_index),
           position = COALESCE($2, position),
           widget_type = COALESCE($3, widget_type),
           config = COALESCE($4, config),
           updated_at = NOW()
       WHERE id = $5 AND user_id = $6
       RETURNING *`,
      [page_index, position, widget_type, config ? JSON.stringify(config) : null, id, String(req.user.id)]
    )

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Widget not found" })
    }
    res.json(result.rows[0])
  } catch (error) {
    logDbError("Error updating dashboard widget", error)
    res.status(500).json({ error: "Failed to update dashboard widget" })
  }
})

// DELETE /api/dashboard/widgets/:id
app.delete("/api/dashboard/widgets/:id", async (req, res) => {
  try {
    const { id } = req.params
    const result = await pool.query("DELETE FROM dashboard_widgets WHERE id = $1 AND user_id = $2 RETURNING *", [
      id,
      String(req.user.id),
    ])

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Widget not found" })
    }
    res.json({ success: true, deleted: result.rows[0] })
  } catch (error) {
    logDbError("Error deleting dashboard widget", error)
    res.status(500).json({ error: "Failed to delete dashboard widget" })
  }
})

// =====================
// Server startup
// =====================
// Unknown /api paths: plain JSON 404 (Express's default page would echo the path back as HTML).
app.use("/api", (req, res) => res.status(404).json({ error: "Not found" }))
app.use(errorHandler)

// The test harness stops the API with an IPC message so it exits cleanly
// (a clean exit is what lets the coverage tool write its report).
if (process.send) {
  process.on("message", (m) => {
    if (m === "shutdown") process.exit(0)
  })
}

app.listen(PORT, HOST, () => {
  console.log(`[Server] BrotherEye API listening on http://${HOST}:${PORT} (reach it through the HTTPS gateway)`)
})

if (process.env.MONITORING_WATCHDOG !== "0") startMonitoringWatchdog(pool, logDbError)
