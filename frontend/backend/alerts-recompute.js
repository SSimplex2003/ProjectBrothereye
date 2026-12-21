// backend/alerts-recompute.js - planning-based alerts for one organization and date.
//
// Reads the same sources as the rest of the monitoring API: registered operators,
// operator_state_intervals (via time-accounting.js) and cycle_logs. It never reads
// activity_logs / activity_state, which the AI stopped writing in the overhaul.
//
// Inactivity and "AI / camera stopped" alerts are not made here: the AI raises a
// deduplicated OperatorInactive alert per idle episode and the watchdog raises
// technical alerts, so recomputing them here would duplicate them.
import { accountWindow, liveStatus } from "./time-accounting.js"

/** Statuses that mean the operator is known to be away (not merely unobserved). */
const ABSENT = new Set(["AWAY", "SHIFT_ENDED"])

async function plansFor(db, org, date, tz) {
  const r = await db.query(
    `SELECT sp.id, sp.station_id, sp.shift_id, btrim(sp.worker_name) AS worker_name,
            s.name AS station_name, sh.shift_name,
            ((sp.plan_date + sh.start_time) AT TIME ZONE $3) AS start_ts,
            ((sp.plan_date + sh.end_time
              + CASE WHEN sh.end_time <= sh.start_time THEN INTERVAL '1 day' ELSE INTERVAL '0' END)
              AT TIME ZONE $3) AS end_ts
       FROM station_plan sp
       JOIN stations s ON s.id = sp.station_id
       JOIN shifts sh ON sh.id = sp.shift_id
      WHERE sp.plan_date = $1::date AND sp.organization_id = $2`,
    [date, org, tz],
  )
  return r.rows
}

async function operatorByName(db, org, name) {
  const r = await db.query(
    `SELECT id, display_name FROM operators
      WHERE organization_id = $1 AND active AND archived_at IS NULL AND lower(display_name) = lower($2)`,
    [org, name],
  )
  return r.rows[0] ?? null
}

async function intervals(db, operatorId, start, end) {
  const r = await db.query(
    `SELECT status, start_ts, end_ts, last_evidence_ts, source FROM operator_state_intervals
      WHERE operator_id = $1 AND superseded_at IS NULL
        AND start_ts < $3 AND (end_ts IS NULL OR end_ts > $2)
      ORDER BY start_ts`,
    [operatorId, start, end],
  )
  return r.rows
}

/**
 * Creates missing alerts; returns how many were created. `db` must be a client
 * inside a transaction. `settings` are the organization's monitoring settings.
 */
export async function recomputeAlerts(db, { org, date, settings, now = new Date() }) {
  const tz = settings.timezone
  const maxAge = Number(settings.max_prediction_age_s)
  let created = 0

  const create = async ({ station_id = null, shift_id = null, worker_name = null, alert_type, severity, message }) => {
    const existing = await db.query(
      `SELECT id FROM alerts
        WHERE plan_date = $1 AND COALESCE(station_id, 0) = COALESCE($2, 0)
          AND COALESCE(shift_id, 0) = COALESCE($3, 0) AND COALESCE(worker_name, '') = COALESCE($4, '')
          AND alert_type = $5 AND status != 'Resolved' AND organization_id = $6`,
      [date, station_id, shift_id, worker_name, alert_type, org],
    )
    if (existing.rows.length) return
    await db.query(
      `INSERT INTO alerts (plan_date, station_id, shift_id, worker_name, alert_type, severity, message, status,
                           organization_id, category)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'Open', $8, 'planning')`,
      [date, station_id, shift_id, worker_name, alert_type, severity, message, org],
    )
    created++
  }

  const stations = (
    await db.query(
      `SELECT s.id, s.name, ct.tolerance_percent,
              COALESCE((SELECT SUM(cs.expected_seconds) FROM cycle_steps cs WHERE cs.template_id = s.cycle_template_id), 0)
                AS expected_cycle_seconds
         FROM stations s
         LEFT JOIN cycle_templates ct ON s.cycle_template_id = ct.id AND ct.organization_id = s.organization_id
        WHERE s.is_active = true AND s.organization_id = $1`,
      [org],
    )
  ).rows
  const shifts = (await db.query("SELECT id, shift_name FROM shifts WHERE organization_id = $1", [org])).rows
  const plans = await plansFor(db, org, date, tz)

  // 1. Stations without an operator in a shift.
  for (const station of stations) {
    for (const shift of shifts) {
      const plan = plans.find((p) => p.station_id === station.id && p.shift_id === shift.id)
      if (!plan || !plan.worker_name) {
        await create({
          station_id: station.id,
          shift_id: shift.id,
          alert_type: "MissingOperator",
          severity: "Warning",
          message: `No operator assigned to ${station.name} for ${shift.shift_name} shift`,
        })
      }
    }
  }

  for (const plan of plans) {
    if (!plan.worker_name) continue
    const op = await operatorByName(db, org, plan.worker_name)
    const inShift = now >= plan.start_ts && now <= plan.end_ts

    // 2. Planned but not registered: the AI can never attribute time to this name.
    if (!op) {
      if (inShift) {
        await create({
          station_id: plan.station_id,
          shift_id: plan.shift_id,
          worker_name: plan.worker_name,
          alert_type: "OperatorNotRegistered",
          severity: "Warning",
          message: `${plan.worker_name} is planned at ${plan.station_name} but is not a registered operator, so no time can be recorded`,
        })
      }
      continue
    }

    // 3. Known to be away during the shift. Unobserved (camera/AI down, stale) is not
    //    absence: those get technical alerts instead.
    if (inShift) {
      const open = (await intervals(db, op.id, now, new Date(now.getTime() + 1))).find((iv) => iv.end_ts == null)
      const live = liveStatus(open ?? null, now, maxAge)
      if (open && !live.stale && ABSENT.has(live.status)) {
        await create({
          station_id: plan.station_id,
          shift_id: plan.shift_id,
          worker_name: plan.worker_name,
          alert_type: "OperatorNotPresent",
          severity: "Warning",
          message: `${plan.worker_name} is planned at ${plan.station_name} but is ${live.status === "AWAY" ? "away" : "checked out"}`,
        })
      }
    }

    // 4. Work after the planned shift end (WORKING time only, fresh evidence only).
    if (now > plan.end_ts) {
      const after = accountWindow({
        windowStart: plan.end_ts,
        windowEnd: now,
        now,
        maxPredictionAgeS: maxAge,
        intervals: await intervals(db, op.id, plan.end_ts, now),
      })
      const minutes = Math.round(after.totals.active / 60)
      if (minutes >= 1) {
        await create({
          station_id: plan.station_id,
          shift_id: plan.shift_id,
          worker_name: plan.worker_name,
          alert_type: "OvertimeAlert",
          severity: "Info",
          message: `${plan.worker_name} worked ${minutes} min after the end of the shift at ${plan.station_name}`,
        })
      }
    }

    // 5. Cycle times against the station's template (cycle_logs, by operator name).
    const station = stations.find((s) => s.id === plan.station_id)
    if (!station || !Number(station.expected_cycle_seconds)) continue
    const expected = Number(station.expected_cycle_seconds)
    const tol = Number(station.tolerance_percent || 20)
    const ct = (
      await db.query(
        `SELECT AVG(duration_s)::float AS avg_cycle, MIN(duration_s)::float AS min_cycle, COUNT(*)::int AS n
           FROM cycle_logs
          WHERE organization_id = $1 AND lower(worker_name) = lower($2) AND duration_s > 0
            AND (ts AT TIME ZONE $4)::date = $3::date`,
        [org, plan.worker_name, date, tz],
      )
    ).rows[0]
    if (!ct || !ct.n) continue
    if (ct.avg_cycle > expected * (1 + tol / 100)) {
      await create({
        station_id: station.id,
        worker_name: plan.worker_name,
        alert_type: "CycleTooSlow",
        severity: "Warning",
        message: `${plan.worker_name} avg cycle time (${Math.round(ct.avg_cycle)}s) exceeds expected (${expected}s) at ${station.name}`,
      })
    }
    if (ct.min_cycle < expected * (1 - tol / 100) && ct.n >= 3) {
      const prev = (
        await db.query(
          `SELECT MIN(duration_s)::float AS m FROM cycle_logs
            WHERE organization_id = $1 AND lower(worker_name) = lower($2) AND duration_s > 0
              AND (ts AT TIME ZONE $4)::date < $3::date`,
          [org, plan.worker_name, date, tz],
        )
      ).rows[0]?.m
      if (prev == null || ct.min_cycle < prev) {
        await create({
          station_id: station.id,
          worker_name: plan.worker_name,
          alert_type: "FastCycleRecord",
          severity: "Info",
          message: `${plan.worker_name} set a new cycle time record (${Math.round(ct.min_cycle)}s) at ${station.name}`,
        })
      }
    }
  }
  return created
}
