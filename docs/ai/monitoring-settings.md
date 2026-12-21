# Operator monitoring settings

Defaults live in `config/monitoring-defaults.json` and are read by both the AI server
(`AI/brothereye/monitoring.py`) and the backend (`frontend/backend/monitoring-settings.js`).
Each organization can override any of them on **Settings → Monitoring** (admins only), which
stores the overrides in `monitoring_settings`. The AI server reloads them every 30 s.
Invalid values are rejected by the backend (zod) and ignored by the AI (default kept).

| Setting | Default | What it does |
|---|---|---|
| `idle_after_s` | 15 | Seconds without work evidence while the operator is visible before the status becomes IDLE. The IDLE interval is back-dated to the last work evidence. |
| `work_confirm_n` | 3 | Confident work predictions needed to enter WORKING… |
| `work_confirm_window_s` | 1.0 | …within this many seconds. One spurious frame never makes someone WORKING. |
| `tracking_lost_after_s` | 3 | Seconds without seeing the operator before TRACKING_LOST. |
| `away_after_s` | 60 | Seconds without seeing the operator before AWAY. |
| `max_prediction_age_s` | 5 | An AI status older than this (no fresh evidence) is shown and counted as unknown, never as the last known status. |
| `camera_timeout_s` | 5 | No frames for this long → camera offline, operators on it → CAMERA_OFFLINE. The backend raises an AIOffline alert when a camera's heartbeat is 3× older than this. |
| `camera_frozen_s` | 10 | Identical frames for this long → camera frozen (treated as offline). |
| `min_action_confidence` | 0.6 | Below this a prediction is uncertain: it counts as neither work nor idle (UNKNOWN). |
| `min_identity_confidence` | 0.85 | Minimum match confidence for a biometric matcher (Phase 2) to attribute a track. |
| `assignment_identity_confidence` | 0.9 | Confidence given to a station-plan attribution (one person in the zone, one planned operator). Must be ≥ `min_identity_confidence` for attribution to happen. |
| `work_actions` | screwing, cutting, measure, milling, place_part | Actions that count as work evidence. |
| `nonwork_actions` | idle, moving | Actions that count as evidence of being present but not working. Anything else is uncertain. |
| `inactivity_alert_after_s` | 300 | Continuous IDLE time before a low-priority inactivity alert opens (one per episode, updated, auto-resolved). |
| `inactivity_alert_severity` | Low | Severity of inactivity alerts. |
| `technical_alert_severity` | Medium | Severity of camera/AI alerts. |
| `suppress_alerts_on_break` | true | No inactivity alerts while ON_BREAK. |
| `suppress_alerts_outside_shift` | true | No inactivity alerts outside the operator's planned shift. |
| `break_suggest_after_s` | 300 | AWAY for this long inside a shift → a *suggested* break that a supervisor confirms or rejects. Never applied automatically. |
| `shift_grace_s` | 900 | After shift end + this grace, an absent operator becomes SHIFT_ENDED. Also the window around a shift in which station-plan assignments apply. |
| `scheduled_breaks` | none | Fixed break windows, e.g. `[{"start": "12:00", "minutes": 30, "name": "Lunch"}]` (typed as `12:00 30 Lunch; 15:00 15` on the settings page). No inactivity alerts inside them (when `suppress_alerts_on_break`); an AI-suggested break that starts inside one is recorded as `scheduled`. A window may run past midnight. |
| `expected_break_minutes` | 30 | Breaks longer than this are marked "longer than expected" on the operator page, for review only. |
| `notify_inactivity` | false | Pop up a dashboard notification when an inactivity alert opens. Off by default: inactivity is informational. |
| `notify_technical` | true | Pop up a dashboard notification for camera offline / frozen / AI stale alerts. |
| `timezone` | UTC | Organization time zone used for "today", shift windows and reports. |
| `data_retention_days` | 180 | Monitoring records (intervals, transitions, actions, heartbeats, tracks) older than this are purged hourly. |
| `action_infer_every` | 8 | Run the action model every N frames per camera. Lower reacts faster to action changes and costs more GPU. Status timing is based on evidence timestamps, so it stays correct at any value. |
| `tool_infer_every` | 4 | Run the tool classifier every N frames. |

Shift schedules themselves are kept on the **Shifts** and **Planning** pages
(`shifts`, `station_plan`); the AI reads them to know who is planned where and
when a shift ends.

## How the settings affect accuracy and alerts

* Raising `min_action_confidence` gives fewer false WORKING periods and more UNKNOWN time.
  Lowering it does the opposite. With the current action model (see
  [overhaul.md](overhaul.md#4-honest-current-numbers)) most frames are below 0.6, so expect
  a large unknown share until the Phase 2 model exists.
* `idle_after_s` is the longest pause that still counts as work. Too low: short pauses become
  IDLE. Too high: real idle time is counted as work for that long (it is back-dated, but only
  once the threshold has passed).
* `work_confirm_n` × `work_confirm_window_s` sets how quickly WORKING starts (≤ the window)
  and how many single wrong frames are ignored.
* `max_prediction_age_s` bounds how much time a crashed or stalled AI can add to any status.
* `camera_timeout_s` / `camera_frozen_s` decide how quickly time becomes *unobservable*
  instead of being attributed to the operator.

## Privacy

Monitoring data is for operations (staffing, equipment problems), not discipline. Uncertain
predictions are shown as *unknown*; nothing is inferred while the camera is offline. Archiving an
operator deletes their identity profiles; `DELETE /api/operators/:id?erase=1` erases all their
records. Biometric enrolment (Phase 2) requires recorded consent, and withdrawing consent deletes
the stored profiles.
