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

- **Postgres** (when `PG_DSN` is set): `activity_state`, `activity_logs`,
  `cycle_logs`, `workflow_cycles`. See [AI server API](../api/ai-server.md#postgres-tables).
- **In memory**: the last 200 events per camera, served by `GET /api/events`.
- **n8n** (optional, `N8N_ENABLED=1`): events are also posted to a webhook.
  See [n8n](../integrations/n8n.md).
- **MJPEG stream**: annotated, privacy-blurred frames at `/stream/<id>`.
