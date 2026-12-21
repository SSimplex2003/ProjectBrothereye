// backend/operators.js - registered operators, their status, time accounting,
// breaks, corrections, monitoring settings and the AI watchdog.
//
// Everything is organization-scoped. Status time always comes from
// operator_state_intervals through time-accounting.js, so the dashboard, the API
// and the database agree by construction.
import express from "express"
import { accountWindow, liveStatus } from "./time-accounting.js"
import { DEFAULTS, loadSettings, validatePatch } from "./monitoring-settings.js"

const isId = (v) => /^[1-9][0-9]{0,9}$/.test(String(v)) && Number(v) <= 2147483647
const isISODate = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s)
const STATUSES = ["WORKING", "IDLE", "ON_BREAK", "AWAY", "SHIFT_ENDED", "UNKNOWN", "TRACKING_LOST", "CAMERA_OFFLINE"]
const actorOf = (req) => `user:${req.user.id}`
const breakTypeOf = (req) => req.body?.break_type ?? "unscheduled"

const INTERVAL_COLS = `id, status, start_ts, end_ts, last_evidence_ts, source, reason, confidence, action, camera_ai_id, station_id`

/** Today in a time zone, as YYYY-MM-DD. */
export function dateIn(tz, d = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d)
}

async function inTx(pool, fn) {
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    const out = await fn(client)
    await client.query("COMMIT")
    return out
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {})
    throw e
  } finally {
    client.release()
  }
}

async function transition(db, operatorId, status, source, reason, actor, ts = null) {
  const r = await db.query(
    "SELECT status, source FROM be_operator_transition($1, $2, COALESCE($3::timestamptz, NOW()), $4, $5, NULL, NULL, NULL, NULL, $6)",
    [operatorId, status, ts, source, reason, actor],
  )
  return r.rows[0]
}

/** Planned shifts of an operator on a date (by name, as the planning CSV stores it). */
async function plannedShifts(db, org, name, date, tz) {
  const r = await db.query(
    `SELECT sh.id AS shift_id, sh.shift_name, s.id AS station_id, s.name AS station_name,
            ((sp.plan_date + sh.start_time) AT TIME ZONE $4) AS start_ts,
            ((sp.plan_date + sh.end_time
              + CASE WHEN sh.end_time <= sh.start_time THEN INTERVAL '1 day' ELSE INTERVAL '0' END)
              AT TIME ZONE $4) AS end_ts
       FROM station_plan sp
       JOIN shifts sh ON sh.id = sp.shift_id
       LEFT JOIN stations s ON s.id = sp.station_id
      WHERE sp.organization_id = $1 AND sp.plan_date = $2::date
        AND lower(btrim(sp.worker_name)) = lower(btrim($3))
      ORDER BY start_ts`,
    [org, date, name, tz],
  )
  return r.rows
}

async function dayWindow(db, date, tz) {
  const r = await db.query(
    "SELECT ($1::date::timestamp AT TIME ZONE $2) AS s, (($1::date + 1)::timestamp AT TIME ZONE $2) AS e",
    [date, tz],
  )
  return { start: r.rows[0].s, end: r.rows[0].e }
}

async function intervalsBetween(db, operatorId, start, end) {
  const r = await db.query(
    `SELECT ${INTERVAL_COLS} FROM operator_state_intervals
      WHERE operator_id = $1 AND superseded_at IS NULL
        AND start_ts < $3 AND (end_ts IS NULL OR end_ts > $2)
      ORDER BY start_ts`,
    [operatorId, start, end],
  )
  return r.rows
}

async function openInterval(db, operatorId) {
  const r = await db.query(
    `SELECT ${INTERVAL_COLS} FROM operator_state_intervals
      WHERE operator_id = $1 AND end_ts IS NULL AND superseded_at IS NULL`,
    [operatorId],
  )
  return r.rows[0] ?? null
}

/**
 * Accounting for one operator and date: the planned shift window(s) or, without a
 * plan, the whole calendar day in the organization's time zone.
 */
export async function operatorDay(db, org, op, date, settings, now = new Date()) {
  const shifts = await plannedShifts(db, org, op.display_name, date, settings.timezone)
  const window = shifts.length
    ? { start: shifts[0].start_ts, end: shifts.reduce((m, s) => (s.end_ts > m ? s.end_ts : m), shifts[0].end_ts), kind: "shift" }
    : { ...(await dayWindow(db, date, settings.timezone)), kind: "day" }
  const intervals = await intervalsBetween(db, op.id, window.start, window.end)
  const acc = accountWindow({
    windowStart: window.start,
    windowEnd: window.end,
    now,
    maxPredictionAgeS: Number(settings.max_prediction_age_s),
    intervals,
  })
  return { window, shifts, ...acc }
}

async function loadOperator(db, req, res, { lock = false } = {}) {
  const { id } = req.params
  const r = await db.query(
    `SELECT * FROM operators WHERE id = $1 AND organization_id = $2${lock ? " FOR UPDATE" : ""}`,
    [id, req.user.organization_id],
  )
  if (!r.rows[0]) {
    res.status(404).json({ error: "Operator not found" })
    return null
  }
  return r.rows[0]
}

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

export function createOperatorsRouter({ pool, logDbError }) {
  const router = express.Router()
  router.param("id", (req, res, next, id) => (isId(id) ? next() : res.status(404).json({ error: "Not found" })))
  const org = (req) => req.user.organization_id
  const fail = (res, label, e) => {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message })
    if (e?.code === "23P01") return res.status(409).json({ error: "That would overlap an existing period" })
    logDbError(label, e)
    res.status(500).json({ error: label })
  }

  // ---- settings ---------------------------------------------------------------
  router.get("/monitoring-settings", async (req, res) => {
    try {
      res.json({ settings: await loadSettings(pool, org(req)), defaults: DEFAULTS })
    } catch (e) {
      fail(res, "Failed to load settings", e)
    }
  })

  router.put("/monitoring-settings", async (req, res) => {
    const v = validatePatch(req.body)
    if (!v.ok) return res.status(400).json({ error: v.error })
    try {
      await pool.query(
        `INSERT INTO monitoring_settings (organization_id, settings, updated_at, updated_by)
         VALUES ($1, $2::jsonb, NOW(), $3)
         ON CONFLICT (organization_id) DO UPDATE
           SET settings = monitoring_settings.settings || EXCLUDED.settings, updated_at = NOW(), updated_by = EXCLUDED.updated_by`,
        [org(req), JSON.stringify(v.settings), actorOf(req)],
      )
      res.json({ settings: await loadSettings(pool, org(req)) })
    } catch (e) {
      fail(res, "Failed to save settings", e)
    }
  })

  // ---- operators -----------------------------------------------------------------
  router.get("/operators", async (req, res) => {
    try {
      const settings = await loadSettings(pool, org(req))
      const archived = req.query.include_archived === "1"
      const r = await pool.query(
        `SELECT o.id, o.display_name, o.employee_code, o.active, o.biometric_consent, o.created_at, o.user_id,
                i.status, i.start_ts, i.end_ts, i.last_evidence_ts, i.source, i.action, i.confidence,
                i.camera_ai_id, i.station_id, st.name AS station_name, c.name AS camera_name,
                (SELECT MAX(COALESCE(w.end_ts, w.last_evidence_ts)) FROM operator_state_intervals w
                  WHERE w.operator_id = o.id AND w.status = 'WORKING' AND w.superseded_at IS NULL) AS last_work_ts,
                (SELECT COUNT(*)::int FROM alerts a WHERE a.operator_id = o.id AND a.resolved_at IS NULL) AS open_alerts
           FROM operators o
           LEFT JOIN operator_state_intervals i
             ON i.operator_id = o.id AND i.end_ts IS NULL AND i.superseded_at IS NULL
           LEFT JOIN stations st ON st.id = i.station_id
           LEFT JOIN cameras c ON c.ai_id = i.camera_ai_id AND c.organization_id = o.organization_id
          WHERE o.organization_id = $1 ${archived ? "" : "AND o.active"}
          ORDER BY lower(o.display_name)`,
        [org(req)],
      )
      const now = new Date()
      res.json(
        r.rows.map((row) => {
          const live = liveStatus(row.status ? row : null, now, Number(settings.max_prediction_age_s))
          return {
            id: row.id,
            display_name: row.display_name,
            employee_code: row.employee_code,
            active: row.active,
            biometric_consent: row.biometric_consent,
            created_at: row.created_at,
            status: live.status,
            reported_status: live.reported_status ?? null,
            stale: live.stale,
            status_since: row.start_ts,
            last_evidence_ts: row.last_evidence_ts,
            source: row.source,
            action: row.action,
            confidence: row.confidence,
            camera_ai_id: row.camera_ai_id,
            camera_name: row.camera_name,
            station_id: row.station_id,
            station_name: row.station_name,
            last_work_ts: row.last_work_ts,
            open_alerts: row.open_alerts,
            user_id: row.user_id,
          }
        }),
      )
    } catch (e) {
      fail(res, "Failed to fetch operators", e)
    }
  })

  router.post("/operators", async (req, res) => {
    const name = typeof req.body?.display_name === "string" ? req.body.display_name.trim() : ""
    const code = req.body?.employee_code == null ? null : String(req.body.employee_code).trim().slice(0, 50) || null
    const consent = req.body?.biometric_consent === true
    if (!name || name.length > 100) return res.status(400).json({ error: "display_name is required (1-100 characters)" })
    try {
      const dup = await pool.query(
        "SELECT id FROM operators WHERE organization_id = $1 AND active AND lower(display_name) = lower($2)",
        [org(req), name],
      )
      if (dup.rows[0]) return res.status(409).json({ error: "An operator with this name is already registered", id: dup.rows[0].id })
      const r = await pool.query(
        `INSERT INTO operators (organization_id, display_name, employee_code, biometric_consent, consent_recorded_at, created_by)
         VALUES ($1, $2, $3, $4, CASE WHEN $4 THEN NOW() END, $5) RETURNING *`,
        [org(req), name, code, consent, actorOf(req)],
      )
      res.status(201).json(r.rows[0])
    } catch (e) {
      if (e?.code === "23505") return res.status(409).json({ error: "An operator with this name is already registered" })
      fail(res, "Failed to register operator", e)
    }
  })

  router.patch("/operators/:id", async (req, res) => {
    try {
      const op = await loadOperator(pool, req, res)
      if (!op) return
      const name = req.body?.display_name === undefined ? op.display_name : String(req.body.display_name).trim()
      if (!name || name.length > 100) return res.status(400).json({ error: "display_name must be 1-100 characters" })
      const code = req.body?.employee_code === undefined ? op.employee_code : req.body.employee_code ? String(req.body.employee_code).slice(0, 50) : null
      const consent = req.body?.biometric_consent === undefined ? op.biometric_consent : req.body.biometric_consent === true
      // Sign-in account of the operator (self-service breaks): an account of this organization, or null.
      let userId = op.user_id ?? null
      if (req.body?.user_id !== undefined) {
        userId = req.body.user_id === null ? null : req.body.user_id
        if (userId !== null) {
          if (!isId(userId)) return res.status(400).json({ error: "user_id must be an account id or null" })
          const u = await pool.query("SELECT id FROM users WHERE id = $1 AND organization_id = $2 AND is_active", [userId, org(req)])
          if (!u.rows[0]) return res.status(400).json({ error: "No such active account in your organization" })
        }
      }
      const r = await pool.query(
        `UPDATE operators SET display_name = $1, employee_code = $2, biometric_consent = $3,
                consent_recorded_at = CASE WHEN $3 AND NOT biometric_consent THEN NOW() WHEN NOT $3 THEN NULL ELSE consent_recorded_at END,
                user_id = $5
          WHERE id = $4 RETURNING *`,
        [name, code, consent, op.id, userId],
      )
      // Withdrawn consent: biometric data is deleted at once.
      if (!consent) await pool.query("DELETE FROM operator_identity_profiles WHERE operator_id = $1", [op.id])
      res.json(r.rows[0])
    } catch (e) {
      if (e?.code === "23505") {
        return res.status(409).json({
          error: /user_id/.test(`${e.constraint ?? ""} ${e.detail ?? ""}`) ? "This account is already linked to another operator" : "An operator with this name is already registered",
        })
      }
      fail(res, "Failed to update operator", e)
    }
  })

  // Archive (history stays, biometric data is deleted). ?erase=1 deletes everything.
  router.delete("/operators/:id", async (req, res) => {
    try {
      const op = await loadOperator(pool, req, res)
      if (!op) return
      if (req.query.erase === "1") {
        await pool.query("DELETE FROM operators WHERE id = $1", [op.id])
        return res.json({ ok: true, erased: true })
      }
      await inTx(pool, async (db) => {
        await db.query("DELETE FROM operator_identity_profiles WHERE operator_id = $1", [op.id])
        await db.query("UPDATE operators SET active = FALSE, archived_at = NOW() WHERE id = $1", [op.id])
        await db.query(
          `UPDATE operator_state_intervals SET end_ts = GREATEST(start_ts + INTERVAL '1 millisecond', LEAST(NOW(), COALESCE(last_evidence_ts, NOW())))
            WHERE operator_id = $1 AND end_ts IS NULL AND superseded_at IS NULL`,
          [op.id],
        )
      })
      res.json({ ok: true, archived: true })
    } catch (e) {
      fail(res, "Failed to archive operator", e)
    }
  })

  router.get("/operators/:id/summary", async (req, res) => {
    try {
      const op = await loadOperator(pool, req, res)
      if (!op) return
      const settings = await loadSettings(pool, org(req))
      const date = req.query.date ?? dateIn(settings.timezone)
      if (!isISODate(date)) return res.status(400).json({ error: "date must be YYYY-MM-DD" })
      const day = await operatorDay(pool, org(req), op, date, settings)
      const open = await openInterval(pool, op.id)
      const live = liveStatus(open, new Date(), Number(settings.max_prediction_age_s))
      const [breaks, alerts, lastWork] = await Promise.all([
        pool.query(
          `SELECT * FROM break_sessions WHERE operator_id = $1 AND start_ts < $3 AND (end_ts IS NULL OR end_ts > $2)
            ORDER BY start_ts`,
          [op.id, day.window.start, day.window.end],
        ),
        pool.query(
          `SELECT * FROM alerts WHERE operator_id = $1 AND (resolved_at IS NULL OR created_at >= $2) ORDER BY created_at DESC LIMIT 100`,
          [op.id, day.window.start],
        ),
        pool.query(
          `SELECT status, action, confidence, COALESCE(end_ts, last_evidence_ts) AS ts FROM operator_state_intervals
            WHERE operator_id = $1 AND status = 'WORKING' AND superseded_at IS NULL
            ORDER BY COALESCE(end_ts, last_evidence_ts) DESC LIMIT 1`,
          [op.id],
        ),
      ])
      const confirmed = breaks.rows.filter((b) => b.confirmation_status === "confirmed")
      res.json({
        operator: { id: op.id, display_name: op.display_name, employee_code: op.employee_code, active: op.active },
        date,
        timezone: settings.timezone,
        window: day.window,
        shifts: day.shifts,
        totals: day.totals,
        elapsed_s: day.elapsed_s,
        scheduled_s: day.scheduled_s,
        shift_ended_s: day.shift_ended_s,
        breaks_count: confirmed.length,
        breaks: breaks.rows,
        current: {
          ...live,
          action: open?.action ?? null,
          confidence: open?.confidence ?? null,
          camera_ai_id: open?.camera_ai_id ?? null,
          station_id: open?.station_id ?? null,
          last_evidence_ts: open?.last_evidence_ts ?? null,
          duration_s: open ? Math.max(0, (Date.now() - new Date(open.start_ts).getTime()) / 1000) : null,
        },
        last_work: lastWork.rows[0] ?? null,
        alerts: alerts.rows,
        open_alerts: alerts.rows.filter((a) => !a.resolved_at).length,
      })
    } catch (e) {
      fail(res, "Failed to compute summary", e)
    }
  })

  router.get("/operators/:id/timeline", async (req, res) => {
    try {
      const op = await loadOperator(pool, req, res)
      if (!op) return
      const settings = await loadSettings(pool, org(req))
      const date = req.query.date ?? dateIn(settings.timezone)
      if (!isISODate(date)) return res.status(400).json({ error: "date must be YYYY-MM-DD" })
      const day = await operatorDay(pool, org(req), op, date, settings)
      res.json({ date, window: day.window, segments: day.segments, totals: day.totals, elapsed_s: day.elapsed_s })
    } catch (e) {
      fail(res, "Failed to build timeline", e)
    }
  })

  router.get("/operators/:id/transitions", async (req, res) => {
    try {
      const op = await loadOperator(pool, req, res)
      if (!op) return
      const settings = await loadSettings(pool, org(req))
      const date = req.query.date ?? dateIn(settings.timezone)
      if (!isISODate(date)) return res.status(400).json({ error: "date must be YYYY-MM-DD" })
      const w = await dayWindow(pool, date, settings.timezone)
      const r = await pool.query(
        `SELECT * FROM operator_state_transitions WHERE operator_id = $1 AND ts >= $2 AND ts < $3 ORDER BY ts, id`,
        [op.id, w.start, w.end],
      )
      res.json(r.rows)
    } catch (e) {
      fail(res, "Failed to fetch transitions", e)
    }
  })

  router.get("/operators/:id/actions", async (req, res) => {
    try {
      const op = await loadOperator(pool, req, res)
      if (!op) return
      const settings = await loadSettings(pool, org(req))
      const date = req.query.date ?? dateIn(settings.timezone)
      if (!isISODate(date)) return res.status(400).json({ error: "date must be YYYY-MM-DD" })
      const w = await dayWindow(pool, date, settings.timezone)
      const r = await pool.query(
        `SELECT * FROM recognized_actions WHERE operator_id = $1 AND start_ts >= $2 AND start_ts < $3 ORDER BY start_ts LIMIT 2000`,
        [op.id, w.start, w.end],
      )
      res.json(r.rows)
    } catch (e) {
      fail(res, "Failed to fetch actions", e)
    }
  })

  // ---- breaks, check-in / check-out --------------------------------------------------
  // Break start/end, shared by the supervisor routes and the operator's own (/me) routes.
  async function startBreak(db, req, op, type, who) {
    if (!op.active) throw new HttpError(409, "Operator is archived")
    const open = await db.query(
      "SELECT id FROM break_sessions WHERE operator_id = $1 AND confirmation_status = 'confirmed' AND end_ts IS NULL",
      [op.id],
    )
    if (open.rows[0]) throw new HttpError(409, "A break is already running")
    const settings = await loadSettings(db, org(req))
    const shifts = await plannedShifts(db, org(req), op.display_name, dateIn(settings.timezone), settings.timezone)
    const now = Date.now()
    const shift = shifts.find((s) => new Date(s.start_ts).getTime() <= now && now <= new Date(s.end_ts).getTime())
    const b = await db.query(
      `INSERT INTO break_sessions (organization_id, operator_id, shift_id, plan_date, break_type, origin,
          confirmation_status, start_ts, created_by, notes)
       VALUES ($1, $2, $3, $4::date, $5, $6, 'confirmed', NOW(), $7, $8) RETURNING *`,
      [org(req), op.id, shift?.shift_id ?? null, dateIn(settings.timezone), type, type === "scheduled" ? "scheduled" : "manual", actorOf(req), req.body?.notes ? String(req.body.notes).slice(0, 500) : null],
    )
    const state = await transition(db, op.id, "ON_BREAK", "manual", `${type} break started${who}`, actorOf(req))
    await db.query(
      `UPDATE alerts SET status = 'Resolved', resolved_at = NOW(), resolved_by = 'break started', updated_at = NOW()
        WHERE dedupe_key = $1 AND resolved_at IS NULL`,
      [`inactivity:${op.id}`],
    )
    return { break: b.rows[0], state }
  }

  async function endBreak(db, req, op, who) {
    const b = await db.query(
      `UPDATE break_sessions SET end_ts = NOW(), updated_at = NOW()
        WHERE operator_id = $1 AND confirmation_status = 'confirmed' AND end_ts IS NULL RETURNING *`,
      [op.id],
    )
    if (!b.rows[0]) throw new HttpError(409, "No break is running")
    const state = await transition(db, op.id, "UNKNOWN", "manual", `break ended${who}; waiting for AI evidence`, actorOf(req))
    return { break: b.rows[0], state }
  }

  const validBreakType = (req, res) => {
    if (["scheduled", "unscheduled"].includes(breakTypeOf(req))) return true
    res.status(400).json({ error: "break_type must be scheduled or unscheduled" })
    return false
  }

  router.post("/operators/:id/breaks/start", async (req, res) => {
    if (!validBreakType(req, res)) return
    try {
      const out = await inTx(pool, async (db) => {
        const op = await loadOperator(db, req, res, { lock: true })
        return op ? startBreak(db, req, op, breakTypeOf(req), "") : null
      })
      if (out) res.status(201).json(out)
    } catch (e) {
      fail(res, "Failed to start break", e)
    }
  })

  router.post("/operators/:id/breaks/end", async (req, res) => {
    try {
      const out = await inTx(pool, async (db) => {
        const op = await loadOperator(db, req, res, { lock: true })
        return op ? endBreak(db, req, op, "") : null
      })
      if (out) res.json(out)
    } catch (e) {
      fail(res, "Failed to end break", e)
    }
  })

  // ---- the signed-in operator's own record (self-service breaks) -------------------
  // Only the operator linked to the caller's account (set by the administrator);
  // nobody can reach another operator's record through these routes.
  async function myOperator(db, req, { lock = false } = {}) {
    const r = await db.query(
      `SELECT * FROM operators WHERE user_id = $1 AND organization_id = $2 AND archived_at IS NULL${lock ? " FOR UPDATE" : ""}`,
      [req.user.id, org(req)],
    )
    return r.rows[0] ?? null
  }

  router.get("/me/operator", async (req, res) => {
    try {
      const op = await myOperator(pool, req)
      if (!op) return res.json({ operator: null })
      const settings = await loadSettings(pool, org(req))
      const live = liveStatus(await openInterval(pool, op.id), new Date(), Number(settings.max_prediction_age_s))
      const br = await pool.query(
        "SELECT * FROM break_sessions WHERE operator_id = $1 AND confirmation_status = 'confirmed' AND end_ts IS NULL",
        [op.id],
      )
      res.json({ operator: { id: op.id, display_name: op.display_name }, status: live.status, since: live.since, break: br.rows[0] ?? null })
    } catch (e) {
      fail(res, "Failed to fetch your operator record", e)
    }
  })

  router.post("/me/breaks/start", async (req, res) => {
    if (!validBreakType(req, res)) return
    try {
      const out = await inTx(pool, async (db) => {
        const op = await myOperator(db, req, { lock: true })
        if (!op) throw new HttpError(404, "Your account is not linked to an operator")
        return startBreak(db, req, op, breakTypeOf(req), " by the operator")
      })
      res.status(201).json(out)
    } catch (e) {
      fail(res, "Failed to start break", e)
    }
  })

  router.post("/me/breaks/end", async (req, res) => {
    try {
      const out = await inTx(pool, async (db) => {
        const op = await myOperator(db, req, { lock: true })
        if (!op) throw new HttpError(404, "Your account is not linked to an operator")
        return endBreak(db, req, op, " by the operator")
      })
      res.json(out)
    } catch (e) {
      fail(res, "Failed to end break", e)
    }
  })

  router.get("/operators/:id/breaks", async (req, res) => {
    try {
      const op = await loadOperator(pool, req, res)
      if (!op) return
      const r = await pool.query("SELECT * FROM break_sessions WHERE operator_id = $1 ORDER BY start_ts DESC LIMIT 200", [op.id])
      res.json(r.rows)
    } catch (e) {
      fail(res, "Failed to fetch breaks", e)
    }
  })

  for (const [path, status, reason] of [
    ["check-out", "SHIFT_ENDED", "checked out"],
    ["check-in", "UNKNOWN", "checked in; waiting for AI evidence"],
  ]) {
    router.post(`/operators/:id/${path}`, async (req, res) => {
      try {
        const out = await inTx(pool, async (db) => {
          const op = await loadOperator(db, req, res, { lock: true })
          if (!op) return null
          if (status === "SHIFT_ENDED") {
            await db.query(
              "UPDATE break_sessions SET end_ts = NOW(), updated_at = NOW() WHERE operator_id = $1 AND confirmation_status = 'confirmed' AND end_ts IS NULL",
              [op.id],
            )
          }
          return { state: await transition(db, op.id, status, "manual", reason, actorOf(req)) }
        })
        if (out) res.json(out)
      } catch (e) {
        fail(res, `Failed to ${path}`, e)
      }
    })
  }

  // Confirm or reject an AI-suggested break. Confirming rewrites that period as a
  // break through an audited correction; it never happens automatically.
  router.put("/breaks/:id", async (req, res) => {
    const action = req.body?.action
    if (!["confirm", "reject"].includes(action)) return res.status(400).json({ error: "action must be confirm or reject" })
    try {
      const out = await inTx(pool, async (db) => {
        const r = await db.query("SELECT * FROM break_sessions WHERE id = $1 AND organization_id = $2 FOR UPDATE", [req.params.id, org(req)])
        const b = r.rows[0]
        if (!b) throw new HttpError(404, "Break not found")
        if (b.confirmation_status !== "suggested") throw new HttpError(409, "Only suggested breaks can be confirmed or rejected")
        if (action === "reject") {
          return (await db.query("UPDATE break_sessions SET confirmation_status = 'rejected', updated_at = NOW() WHERE id = $1 RETURNING *", [b.id])).rows[0]
        }
        if (!b.end_ts) throw new HttpError(409, "The operator has not returned yet; start a break instead")
        await applyCorrection(db, org(req), b.operator_id, b.start_ts, b.end_ts, "ON_BREAK", `confirmed AI-suggested break #${b.id}`, actorOf(req))
        return (await db.query("UPDATE break_sessions SET confirmation_status = 'confirmed', updated_at = NOW() WHERE id = $1 RETURNING *", [b.id])).rows[0]
      })
      res.json(out)
    } catch (e) {
      fail(res, "Failed to update break", e)
    }
  })

  // Correct a period of an operator's history (administrator). The original
  // intervals are kept, marked superseded, for audit.
  router.post("/operators/:id/corrections", async (req, res) => {
    const { start_ts, end_ts, status, reason } = req.body ?? {}
    const s = Date.parse(start_ts)
    const e = Date.parse(end_ts)
    if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return res.status(400).json({ error: "start_ts and end_ts must be timestamps with start before end" })
    if (e > Date.now() + 1000) return res.status(400).json({ error: "Corrections cannot reach into the future" })
    if (!STATUSES.includes(status)) return res.status(400).json({ error: `status must be one of ${STATUSES.join(", ")}` })
    if (typeof reason !== "string" || reason.trim().length < 3) return res.status(400).json({ error: "A reason is required" })
    try {
      const out = await inTx(pool, async (db) => {
        const op = await loadOperator(db, req, res, { lock: true })
        if (!op) return null
        return applyCorrection(db, org(req), op.id, new Date(s), new Date(e), status, reason.trim().slice(0, 500), actorOf(req))
      })
      if (out) res.status(201).json(out)
    } catch (err) {
      fail(res, "Failed to apply correction", err)
    }
  })

  router.get("/system/health", async (req, res) => {
    try {
      const [cams, incidents] = await Promise.all([
        pool.query("SELECT * FROM camera_heartbeats WHERE organization_id = $1 ORDER BY camera_ai_id", [org(req)]),
        pool.query("SELECT * FROM technical_incidents WHERE organization_id = $1 AND (end_ts IS NULL OR start_ts > NOW() - INTERVAL '1 day') ORDER BY start_ts DESC LIMIT 100", [org(req)]),
      ])
      res.json({ cameras: cams.rows, incidents: incidents.rows })
    } catch (e) {
      fail(res, "Failed to fetch system health", e)
    }
  })

  return router
}

/** Replace [start, end) of an operator's history with one status (inside a transaction). */
export async function applyCorrection(db, org, operatorId, start, end, status, reason, actor) {
  const c = await db.query(
    `INSERT INTO state_corrections (organization_id, operator_id, start_ts, end_ts, new_status, reason, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [org, operatorId, start, end, status, reason, actor],
  )
  const correction = c.rows[0]
  const hit = await db.query(
    `SELECT * FROM operator_state_intervals
      WHERE operator_id = $1 AND superseded_at IS NULL AND start_ts < $3 AND (end_ts IS NULL OR end_ts > $2)
      ORDER BY start_ts FOR UPDATE`,
    [operatorId, start, end],
  )
  const ids = hit.rows.map((r) => r.id)
  if (ids.length) {
    await db.query("UPDATE operator_state_intervals SET superseded_at = NOW(), correction_id = $2 WHERE id = ANY($1::bigint[])", [ids, correction.id])
  }
  const copy = (r, from, to) =>
    db.query(
      `INSERT INTO operator_state_intervals (organization_id, operator_id, status, start_ts, end_ts, last_evidence_ts,
          source, reason, confidence, action, camera_ai_id, station_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [r.organization_id, r.operator_id, r.status, from, to, r.last_evidence_ts, r.source, r.reason, r.confidence, r.action, r.camera_ai_id, r.station_id],
    )
  for (const r of hit.rows) {
    if (r.start_ts < start) await copy(r, r.start_ts, start)
    if (r.end_ts == null || r.end_ts > end) await copy(r, end, r.end_ts)
  }
  await db.query(
    `INSERT INTO operator_state_intervals (organization_id, operator_id, status, start_ts, end_ts, last_evidence_ts, source, reason, correction_id)
     VALUES ($1, $2, $3, $4, $5, $5, 'correction', $6, $7)`,
    [org, operatorId, status, start, end, reason, correction.id],
  )
  await db.query(
    `INSERT INTO operator_state_transitions (organization_id, operator_id, prev_status, new_status, ts, reason, source, actor)
     VALUES ($1, $2, NULL, $3, $4, $5, 'correction', $6)`,
    [org, operatorId, status, start, `correction #${correction.id}: ${reason}`, actor],
  )
  return { correction, superseded: ids.length }
}

/**
 * Watchdog: if the AI server stops sending camera heartbeats, raise one technical
 * alert per camera (operator time is already capped by the interval evidence).
 * Also applies the data retention period once an hour.
 */
export function startMonitoringWatchdog(pool, logDbError, everyMs = 15000) {
  let lastPurge = 0
  const run = async () => {
    try {
      await pool.query(`
        INSERT INTO alerts (plan_date, alert_type, severity, message, status, organization_id, category,
                            camera_ai_id, detected_at, inactivity_start_ts, dedupe_key)
        SELECT CURRENT_DATE, 'AIOffline', COALESCE(ms.settings->>'technical_alert_severity', 'Medium'),
               'The AI server has stopped reporting for camera ' || h.camera_ai_id || '. Operator time is not being counted.',
               'Open', h.organization_id, 'technical', h.camera_ai_id, NOW(), h.updated_at, 'tech:' || h.camera_ai_id || ':ai_offline'
          FROM camera_heartbeats h
          LEFT JOIN monitoring_settings ms ON ms.organization_id = h.organization_id
         WHERE h.organization_id IS NOT NULL
           AND h.updated_at < NOW() - make_interval(secs => 3 * COALESCE((ms.settings->>'camera_timeout_s')::float, ${Number(DEFAULTS.camera_timeout_s)}))
        ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL AND resolved_at IS NULL DO NOTHING`)
      await pool.query(`
        UPDATE alerts a SET status = 'Resolved', resolved_at = NOW(), resolved_by = 'ai back online', updated_at = NOW()
          FROM camera_heartbeats h
         WHERE a.dedupe_key = 'tech:' || h.camera_ai_id || ':ai_offline' AND a.resolved_at IS NULL
           AND h.updated_at >= NOW() - INTERVAL '30 seconds'`)
      if (Date.now() - lastPurge > 3600_000) {
        lastPurge = Date.now()
        for (const table of ["operator_state_transitions:ts", "recognized_actions:start_ts", "tracking_identities:last_seen", "operator_state_intervals:start_ts"]) {
          const [t, col] = table.split(":")
          await pool.query(
            `DELETE FROM ${t} x
              WHERE x.${col} < NOW() - make_interval(days => COALESCE(
                      (SELECT (ms.settings->>'data_retention_days')::int FROM monitoring_settings ms
                        WHERE ms.organization_id = x.organization_id),
                      ${Number(DEFAULTS.data_retention_days)}))
                ${t === "operator_state_intervals" ? "AND x.end_ts IS NOT NULL" : ""}`,
          )
        }
      }
    } catch (e) {
      logDbError("[Watchdog] check failed", e)
    }
  }
  const timer = setInterval(run, everyMs)
  timer.unref?.()
  return { run, stop: () => clearInterval(timer) }
}
