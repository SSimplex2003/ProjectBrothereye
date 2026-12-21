# Phase 2 progress (2026-12-21)

Branch `ai-overhaul-phase2`. Nothing here was downloaded or installed; all numbers
below were measured on this PC (RTX 2060) and are reproducible with the commands shown.

## Done

| Item | Where | Status |
|---|---|---|
| Alert recompute moved off `activity_logs` | `frontend/backend/alerts-recompute.js` | Reads status intervals and `cycle_logs`; "not present" only when known AWAY/checked out, never when merely unobserved |
| Skeleton features | `AI/brothereye/pose_features.py` | One-Euro smoothing, masked missing landmarks, normalisation (hips → shoulders → wrists/forearm for close-ups), joint angles, wrist speed, tool features; layout-agnostic (COCO-17 now, COCO-WholeBody 133 defined) |
| Temporal models GRU + TCN | `AI/training/temporal_model.py` | Leave-recordings-out evaluation; **not** used by live inference |
| Operator self-service breaks | `operators.js` `/api/me/*`, migration 010 | Admin links an account to an operator; that account (even a viewer) starts/ends only its own break |

## Measured: temporal skeleton models

Data: `actions_dataset` via the manifest, YOLOv8n-pose (17 keypoints), 10 fps,
2 s windows, 0.5 s stride, windows with < 50 % body visibility dropped.
425 windows from 15 of 19 videos (4 videos give no usable skeleton: the person is
out of frame or only hands are visible). Test split: 30 % of **recordings**,
never seen in training. Three split seeds:

| Seed | Test windows (classes) | GRU acc / bal. acc / macro F1 | TCN acc / bal. acc / macro F1 |
|---|---|---|---|
| 0 | 234 (measure, screwing) | 61.1 / 38.6 / 38.4 % | 62.0 / 39.2 / 43.4 % |
| 1 | 144 (measure, place_part, screwing) | 33.3 / 33.3 / 22.4 % | 32.6 / 32.6 / 19.2 % |
| 2 | 171 (measure, place_part, screwing) | 43.9 / 33.3 / 26.9 % | 34.5 / 26.2 / 20.2 % |

Latency: GRU ≈ 0.5–0.7 ms per window alone, TCN ≈ 1.2–1.6 ms (≈ 0.03–0.06 ms batched).
Both are far inside a real-time budget.

**What these numbers mean:** not much yet, and that is the finding. `cutting` and
`place_part` each have **one** usable recording, so every split either never tests a
class or tests it without having trained on it (seeds 1 and 2: `place_part` has 0
training windows). The spread between seeds (33–62 %) is larger than any GRU/TCN
difference. No model choice should be made from this; it shows the pipeline works
end to end and that **data is the bottleneck** (≥ 20 recordings per action, see
[phase2-plan.md](phase2-plan.md)).

The deployed per-frame action classifier cannot be compared fairly: it was trained on
all of these videos. Its earlier held-out figure (2026-11-19) was 29 % action
accuracy on unseen videos.

Reproduce:

```powershell
.venv\Scripts\python.exe AI\training\temporal_model.py extract --data actions_dataset --pose-model yolov8n-pose.pt --cache skeleton_cache.npz
.venv\Scripts\python.exe AI\training\temporal_model.py train --cache skeleton_cache.npz --report temporal_report.json --seed 0
```

## Blocked (needs your approval) – see [phase2-plan.md](phase2-plan.md)

* Whole-body 133-point pose with hands (RTMW via `rtmlib` + `onnxruntime-gpu`).
* More training video per action.
* Biometric identity (consent, DPIA, commercially usable model licence).
