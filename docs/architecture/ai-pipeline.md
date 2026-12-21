# AI Pipeline

How the Python AI server (`AI/server.py`) turns camera frames into actions,
cycles and workflow events. For where it sits in the whole system see
[System overview](overview.md); for training the models see
[Training guide](../ai/training.md).

## What it does

BrotherEye monitors factory workers via IP / USB cameras, recognises what action
each worker is performing in real time, counts production cycles, and tracks
whether a defined workflow sequence is being followed.

---

## How the AI pipeline works

Each camera frame goes through three detection layers in sequence.
The highest-confidence result wins.

```
Camera frame
    │
    ├─ YOLO Pose          → finds people, skeleton keypoints
    ├─ YOLO Segmentation  → finds person masks for privacy blur
    │
    └─ Per-person:
        │
        ├─ Layer 1  Tool Classifier (YOLOv8-cls)
        │           Crops the hand region and asks:
        │           "what tool is in this worker's hand?"
        │           screwdriver → screwing
        │           measuring tape → measure
        │           cutter → cutting
        │           component → place_part
        │           Requires training first (see [training](../ai/training.md))
        │
        ├─ Layer 2  Wrist-Motion Heuristic  (instant, no training needed)
        │           Tracks the dominant wrist over 32 frames.
        │           Oscillating + localised motion → screwing
        │           High speed → moving
        │           Near-zero speed → idle
        │
        └─ Layer 3  Action Classifier (YOLOv8-cls, every 8 frames)
                    Full-person crop classified directly into an action.
                    Requires training first (see [training](../ai/training.md))
```

**Fusion rule:** Tool classifier wins when confidence ≥ TOOL_CONF_MIN.
Otherwise the wrist heuristic result is fused with the action classifier
result (action classifier weighted at 60 %).

Tool and action models run every `tool_infer_every` / `action_infer_every`
frames (per organization, Settings → Monitoring). Each camera has its own pose
tracker, so track ids never mix between cameras. The reader always hands the
newest frame to the AI and drops the rest, so no queue builds up; per-camera
end-to-end latency (capture → result) is reported on `GET /api/health`.

---

## From detections to operator status

The detections above are *evidence*, not statuses. Since the 2026 overhaul
(see [overhaul.md](../ai/overhaul.md)) the path is:

```
camera reader ─► CameraHealth: fresh / frozen (identical thumbnails) / offline / AI stale
      │
person track (temporary id, per camera) ─► IdentityResolver ─► registered operator
      │                                    (only when verified; otherwise "T<id>", never stored as a person)
evidence (action, confidence, time) ─► OperatorRegistry: one state machine per operator,
                                       shared by all cameras, ticked twice a second
      │
      ▼
Postgres be_operator_transition(): atomic, audited, no overlapping intervals
```

* A track counts as an operator only if it is attributed (Phase 1: the one
  person in the workstation zone + the one operator planned there).
* Only confident work actions (≥ `min_action_confidence`) make an operator
  WORKING, after `work_confirm_n` hits within `work_confirm_window_s`.
  The heuristic "working" fallback is never work evidence.
* Leaving WORKING is back-dated to the last work evidence. Missing evidence
  leads to TRACKING_LOST, then AWAY; a camera problem leads to CAMERA_OFFLINE,
  which counts as *unobservable*, never as idle.
* Statuses, thresholds and alerts: [monitoring settings](../ai/monitoring-settings.md).

---

## Cycle and workflow tracking

**Action cycles** — each time a worker sustains an action for ≥ 3 seconds
without interruption that counts as one completed cycle for that action.
Screwing additionally tracks wrist oscillation cycles (each full rotation).

**Workflow cycles** — an ordered sequence of steps (e.g. cutting → screwing →
place_part) is tracked per camera.  When every step is completed in order
the system fires a `workflow_complete` event and increments the cycle counter.

The workflow steps can be:
- Set manually via the API (`POST /api/workflow/<id>/setup`)
- Learned automatically from a reference video (`POST /api/workflow/<id>/learn`)

Workflow definitions are saved to `AI/runs/workflows/<camera_id>.json` and
reloaded automatically when the server restarts.

---

## Where the results go

- **Postgres** (when `PG_DSN` is set): operator status intervals and
  transitions, recognized actions, temporary track ids, camera heartbeats,
  technical incidents, alerts and AI-suggested breaks (schema:
  `frontend/scripts/009_operator_monitoring.sql`), plus `cycle_logs` and
  `workflow_cycles`. The AI no longer writes `activity_state` /
  `activity_logs`; old rows stay for history only.
  See [AI server API](../api/ai-server.md#postgres-tables).
- **In memory**: the last 200 events per camera, served by `GET /api/events`.
- **n8n** (optional, `N8N_ENABLED=1`): events are also posted to a webhook.
  See [n8n](../integrations/n8n.md).
- **MJPEG stream**: annotated, privacy-blurred frames at `/stream/<id>`.
