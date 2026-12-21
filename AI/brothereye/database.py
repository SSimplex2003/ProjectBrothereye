import json
import threading
from typing import Optional
import logging

log = logging.getLogger(__name__)


class PgWriter:
    """Thread-safe Postgres writer. Reconnects automatically on failure."""

    def __init__(self, dsn: str):
        self._dsn  = dsn
        self._conn = None
        self._lock = threading.Lock()

    def upsert_state(self, worker: str, activity: str,
                     start_ts: str, seen_ts: str) -> None:
        self._run("""
            INSERT INTO activity_state
                (worker_name, last_activity, last_start_time, last_seen_time)
            VALUES (%s, %s, %s::timestamptz, %s::timestamptz)
            ON CONFLICT (worker_name) DO UPDATE SET
                last_activity   = EXCLUDED.last_activity,
                last_start_time = EXCLUDED.last_start_time,
                last_seen_time  = EXCLUDED.last_seen_time;
        """, (worker, activity, start_ts, seen_ts))

    def insert_activity(self, worker: str, activity: str,
                        duration_min: float, start_ts: str, end_ts: str) -> None:
        self._run("""
            INSERT INTO activity_logs
                (worker_name, activity_type, duration_minutes, start_time, end_time)
            VALUES (%s, %s, %s, %s::timestamptz, %s::timestamptz);
        """, (worker, activity, duration_min, start_ts, end_ts))

    def insert_cycle(self, camera_id: str, worker: str, action: str,
                     count: int, duration_s: float, ts: str) -> None:
        self._run("""
            INSERT INTO cycle_logs
                (camera_id, worker_name, action_type, cycle_count, duration_s, ts)
            VALUES (%s, %s, %s, %s, %s, %s::timestamptz);
        """, (camera_id, worker, action, count, round(duration_s, 2), ts))

    def insert_workflow(self, camera_id: str, steps_json: str, duration_s: float,
                        start_ts: str, end_ts: str, count: int) -> None:
        self._run("""
            INSERT INTO workflow_cycles
                (camera_id, steps, duration_s, start_time, end_time, cycle_count)
            VALUES (%s, %s, %s, %s::timestamptz, %s::timestamptz, %s);
        """, (camera_id, steps_json, round(duration_s, 2), start_ts, end_ts, count))

    def _connect(self):
        import psycopg2
        if self._conn is None or self._conn.closed:
            self._conn = psycopg2.connect(self._dsn)
            self._conn.autocommit = True
            log.info("Postgres connected.")
        return self._conn

    def _run(self, sql: str, params: tuple) -> None:
        with self._lock:
            try:
                cur = self._connect().cursor()
                cur.execute(sql, params)
                cur.close()
            except Exception as exc:
                log.warning("Postgres write failed: %s", exc)
                try:
                    self._conn.close()
                except Exception:
                    pass
                self._conn = None


# ---------------------------------------------------------------------------
# Operator monitoring (009_operator_monitoring.sql). Every timestamp is passed as
# epoch seconds and converted with to_timestamp(), so the database stores UTC.
# ---------------------------------------------------------------------------

INCIDENT_ALERT_TYPES = {
    "camera_offline": ("CameraOffline", "Camera offline: no frames are arriving"),
    "camera_frozen":  ("CameraFrozen", "Camera frozen: the picture has not changed"),
    "ai_stale":       ("AIStale", "AI is not processing this camera's frames"),
}


class MonitoringStore(PgWriter):
    """Database side of the operator registry (implements monitoring.Sink)."""

    def __init__(self, dsn: str):
        super().__init__(dsn)
        self.ok = True
        self._names: dict[int, str] = {}

    # -- generic -------------------------------------------------------------
    def _query(self, sql: str, params: tuple = ()) -> Optional[list]:
        with self._lock:
            try:
                cur = self._connect().cursor()
                cur.execute(sql, params)
                rows = cur.fetchall() if cur.description else []
                cur.close()
                self.ok = True
                return rows
            except Exception as exc:
                self.ok = False
                log.warning("Postgres query failed: %s", exc)
                try:
                    self._conn.close()
                except Exception:
                    pass
                self._conn = None
                return None

    # -- lookups ---------------------------------------------------------------
    def org_for_camera(self, camera_id: str) -> Optional[int]:
        rows = self._query("SELECT be_org_for_ai_camera(%s)", (camera_id,))
        try:
            value = rows[0][0] if rows else None
        except (TypeError, IndexError, KeyError):
            return None
        return value if isinstance(value, int) else None

    def settings_for_org(self, org_id: int) -> dict:
        rows = self._query(
            "SELECT settings FROM monitoring_settings WHERE organization_id = %s", (org_id,))
        try:
            value = rows[0][0] if rows else None
        except (TypeError, IndexError, KeyError):
            return {}
        if isinstance(value, dict):
            return value
        if isinstance(value, (str, bytes)):
            try:
                parsed = json.loads(value)
                return parsed if isinstance(parsed, dict) else {}
            except ValueError:
                return {}
        return {}

    def assignments_for_camera(self, camera_id: str, now: float) -> list:
        """Registered operators planned on the stations this camera watches, now."""
        from brothereye.identity import Assignment
        rows = self._query(_ASSIGNMENT_SQL, (camera_id, camera_id))
        out, seen = [], set()
        for op_id, name, org, station, start, end in rows or []:
            if start is not None and end is not None:
                if not (start - 900 <= now <= end + 900):
                    continue
            if op_id in seen:
                continue
            seen.add(op_id)
            self._names[op_id] = name
            out.append(Assignment(op_id, name, org, station,
                                  float(start) if start is not None else None,
                                  float(end) if end is not None else None))
        return out

    def operator_name(self, operator_id: int) -> str:
        if operator_id not in self._names:
            rows = self._query("SELECT display_name FROM operators WHERE id = %s", (operator_id,))
            self._names[operator_id] = rows[0][0] if rows else f"operator {operator_id}"
        return self._names[operator_id]

    # -- Sink: status ------------------------------------------------------------
    def transition(self, org_id: int, t) -> Optional[tuple]:
        rows = self._query(
            "SELECT status, source FROM be_operator_transition("
            "%s, %s, to_timestamp(%s), %s, %s, %s, %s, %s, %s, %s)",
            (t.operator_id, t.new.value, t.ts, t.source, t.reason,
             t.confidence, t.action, t.camera_id, t.station_id, "ai"))
        return tuple(rows[0]) if rows else None

    def heartbeat(self, operator_id: int, status, ts: float) -> Optional[tuple]:
        rows = self._query(
            "SELECT status, source FROM be_operator_transition("
            "%s, %s, to_timestamp(%s), 'ai', NULL, NULL, NULL, NULL, NULL, 'ai')",
            (operator_id, status.value, ts))
        return tuple(rows[0]) if rows else None

    def recover(self) -> Optional[int]:
        rows = self._query("SELECT be_recover_open_intervals()")
        return rows[0][0] if rows else None

    # -- Sink: alerts --------------------------------------------------------------
    def inactivity_alert(self, org_id: int, ev, severity: str) -> None:
        key = f"inactivity:{ev.operator_id}"
        name = self.operator_name(ev.operator_id)
        if ev.kind == "open":
            mins = int(ev.duration_s // 60)
            self._query("""
                INSERT INTO alerts (plan_date, station_id, worker_name, alert_type, severity, message,
                    status, organization_id, category, operator_id, camera_ai_id, operator_status,
                    last_action, last_action_ts, inactivity_start_ts, detected_at, ai_confidence,
                    duration_s, dedupe_key)
                VALUES (CURRENT_DATE, %s, %s, 'OperatorInactive', %s, %s, 'Open', %s, 'operator', %s, %s,
                    %s, %s, to_timestamp(%s), to_timestamp(%s), to_timestamp(%s), %s, %s, %s)
                ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL AND resolved_at IS NULL
                DO UPDATE SET duration_s = EXCLUDED.duration_s, operator_status = EXCLUDED.operator_status,
                    updated_at = NOW()
            """, (ev.station_id, name, severity,
                  f"{name}: no recognised work for {mins} min (may be a legitimate pause)",
                  org_id, ev.operator_id, ev.camera_id, ev.status.value, ev.last_action,
                  ev.last_action_ts, ev.inactivity_start, ev.ts, ev.confidence, ev.duration_s, key))
        elif ev.kind == "update":
            self._query("""
                UPDATE alerts SET duration_s = %s, operator_status = %s, updated_at = NOW()
                 WHERE dedupe_key = %s AND resolved_at IS NULL
            """, (ev.duration_s, ev.status.value, key))
        else:
            self._query("""
                UPDATE alerts SET status = 'Resolved', resolved_at = to_timestamp(%s),
                       resolved_by = %s, duration_s = %s, operator_status = %s, updated_at = NOW()
                 WHERE dedupe_key = %s AND resolved_at IS NULL
            """, (ev.ts, f"ai: {ev.reason}"[:200], ev.duration_s, ev.status.value, key))

    def incident(self, camera_id: str, kind: str, opened: bool, ts: float, severity: str) -> None:
        alert_type, message = INCIDENT_ALERT_TYPES.get(kind, ("TechnicalIssue", kind))
        key = f"tech:{camera_id}:{kind}"
        if opened:
            self._query("""
                INSERT INTO technical_incidents (organization_id, camera_ai_id, kind, start_ts)
                VALUES (be_org_for_ai_camera(%s), %s, %s, to_timestamp(%s))
                ON CONFLICT DO NOTHING
            """, (camera_id, camera_id, kind, ts))
            self._query("""
                INSERT INTO alerts (plan_date, alert_type, severity, message, status, organization_id,
                    category, camera_ai_id, detected_at, inactivity_start_ts, dedupe_key)
                SELECT CURRENT_DATE, %s, %s, %s, 'Open', be_org_for_ai_camera(%s), 'technical', %s,
                       NOW(), to_timestamp(%s), %s
                ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL AND resolved_at IS NULL DO NOTHING
            """, (alert_type, severity, f"{message} ({camera_id}). Operator time is recorded as "
                  "unobservable, not as inactivity.", camera_id, camera_id, ts, key))
        else:
            self._query("""
                UPDATE technical_incidents SET end_ts = to_timestamp(%s)
                 WHERE camera_ai_id = %s AND kind = %s AND end_ts IS NULL
            """, (ts, camera_id, kind))
            self._query("""
                UPDATE alerts SET status = 'Resolved', resolved_at = to_timestamp(%s), resolved_by = 'ai',
                       duration_s = EXTRACT(EPOCH FROM (to_timestamp(%s) - inactivity_start_ts)),
                       updated_at = NOW()
                 WHERE dedupe_key = %s AND resolved_at IS NULL
            """, (ts, ts, key))

    # -- Sink: breaks ----------------------------------------------------------------
    def suggest_break(self, org_id: int, operator_id: int, start_ts: float,
                      break_type: str = "unscheduled") -> None:
        if break_type not in ("scheduled", "unscheduled"):
            break_type = "unscheduled"
        self._query("""
            INSERT INTO break_sessions (organization_id, operator_id, plan_date, break_type, origin,
                confirmation_status, start_ts, created_by)
            SELECT %s, %s, CURRENT_DATE, %s, 'ai_suggested', 'suggested', to_timestamp(%s), 'ai'
             WHERE NOT EXISTS (SELECT 1 FROM break_sessions WHERE operator_id = %s
                                 AND origin = 'ai_suggested' AND end_ts IS NULL)
        """, (org_id, operator_id, break_type, start_ts, operator_id))

    def end_suggested_break(self, operator_id: int, end_ts: float) -> None:
        self._query("""
            UPDATE break_sessions SET end_ts = GREATEST(start_ts, to_timestamp(%s)), updated_at = NOW()
             WHERE operator_id = %s AND origin = 'ai_suggested' AND end_ts IS NULL
        """, (end_ts, operator_id))

    # -- cameras, tracks, actions -----------------------------------------------------
    def camera_heartbeat(self, camera_id: str, frame_ts, processed_ts, problem, fps: float) -> None:
        self._query("""
            INSERT INTO camera_heartbeats (camera_ai_id, organization_id, last_frame_ts,
                last_processed_ts, problem, fps, updated_at)
            VALUES (%s, be_org_for_ai_camera(%s), to_timestamp(%s), to_timestamp(%s), %s, %s, NOW())
            ON CONFLICT (camera_ai_id) DO UPDATE SET organization_id = EXCLUDED.organization_id,
                last_frame_ts = EXCLUDED.last_frame_ts, last_processed_ts = EXCLUDED.last_processed_ts,
                problem = EXCLUDED.problem, fps = EXCLUDED.fps, updated_at = NOW()
        """, (camera_id, camera_id, frame_ts, processed_ts, problem, fps))

    def track_seen(self, camera_id: str, track_key: str, first: float, last: float,
                   operator_id: Optional[int], method: Optional[str], conf: Optional[float]) -> None:
        self._query("""
            INSERT INTO tracking_identities (organization_id, camera_ai_id, track_key, first_seen,
                last_seen, operator_id, identity_method, identity_confidence)
            VALUES (be_org_for_ai_camera(%s), %s, %s, to_timestamp(%s), to_timestamp(%s), %s, %s, %s)
            ON CONFLICT (camera_ai_id, track_key) DO UPDATE SET last_seen = EXCLUDED.last_seen,
                operator_id = COALESCE(EXCLUDED.operator_id, tracking_identities.operator_id),
                identity_method = COALESCE(EXCLUDED.identity_method, tracking_identities.identity_method),
                identity_confidence = COALESCE(EXCLUDED.identity_confidence,
                                               tracking_identities.identity_confidence)
        """, (camera_id, camera_id, track_key, first, last, operator_id, method, conf))

    def recognized_action(self, camera_id: str, operator_id: Optional[int], track_key: str,
                          action: str, start_ts: float, end_ts: float,
                          mean_conf: Optional[float], model_version: str) -> None:
        self._query("""
            INSERT INTO recognized_actions (organization_id, operator_id, track_key, camera_ai_id,
                action, start_ts, end_ts, mean_confidence, model_version)
            VALUES (be_org_for_ai_camera(%s), %s, %s, %s, %s, to_timestamp(%s), to_timestamp(%s), %s, %s)
        """, (camera_id, operator_id, track_key, camera_id, action, start_ts,
              max(start_ts, end_ts), mean_conf, model_version))


# Stations watched by the camera, today's (and yesterday's, for night shifts) plan,
# joined to *registered* operators by name; the station's expected operator is the
# fallback when nothing is planned. Shift start/end come back as epoch seconds in
# the organization's configured time zone.
_ASSIGNMENT_SQL = """
WITH cam AS (
  SELECT c.id, c.organization_id,
         COALESCE(ms.settings->>'timezone', 'UTC') AS tz
    FROM cameras c
    LEFT JOIN monitoring_settings ms ON ms.organization_id = c.organization_id
   WHERE c.ai_id = %s
), planned_all AS (
  SELECT o.id, o.display_name, o.organization_id, s.id AS station_id,
         EXTRACT(EPOCH FROM ((sp.plan_date + sh.start_time) AT TIME ZONE cam.tz)) AS s_ts,
         EXTRACT(EPOCH FROM ((sp.plan_date + sh.end_time
             + CASE WHEN sh.end_time <= sh.start_time THEN INTERVAL '1 day' ELSE INTERVAL '0' END)
             AT TIME ZONE cam.tz)) AS e_ts
    FROM cam
    JOIN stations s      ON s.camera_id = cam.id AND s.organization_id = cam.organization_id
    JOIN station_plan sp ON sp.station_id = s.id
    JOIN shifts sh       ON sh.id = sp.shift_id
    JOIN operators o     ON o.organization_id = cam.organization_id AND o.active
                        AND lower(o.display_name) = lower(btrim(sp.worker_name))
   WHERE sp.plan_date BETWEEN CURRENT_DATE - 1 AND CURRENT_DATE + 1
), planned AS (
  SELECT * FROM planned_all
   WHERE EXTRACT(EPOCH FROM NOW()) BETWEEN s_ts - 900 AND e_ts + 900
), expected AS (
  SELECT o.id, o.display_name, o.organization_id, s.id AS station_id,
         NULL::numeric AS s_ts, NULL::numeric AS e_ts
    FROM cameras c
    JOIN stations s  ON s.camera_id = c.id AND s.organization_id = c.organization_id
    JOIN operators o ON o.organization_id = c.organization_id AND o.active
                    AND lower(o.display_name) = lower(btrim(s.expected_operator_name))
   WHERE c.ai_id = %s
)
SELECT * FROM planned
UNION ALL
SELECT * FROM expected WHERE NOT EXISTS (SELECT 1 FROM planned)
"""
