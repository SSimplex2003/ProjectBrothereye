# AI system overhaul: findings, design and status

This document tracks the overhaul requested on 2026-12-21: root causes found in the existing
system, the redesign, what is implemented and measured, and what is still open. Nothing here
claims an accuracy figure that was not measured; open items are listed as open.

## 1. Root causes (measured on the live database, 2026-12-21)

| Symptom | Root cause | Evidence |
|---|---|---|
| One person registered as six operators | `camera.py` turned every new ByteTrack track id into a permanent operator name (`camera-1_Op<n>`). Any occlusion, exit/re-entry or AI restart starts a new track id, so a new "operator". The counter also restarts at 1 after every restart, so names get reused for *different* people. | `activity_state` holds `camera-1_Op1`…`Op6` and `o2_camera-1_Op1`…`Op9` for the same test sessions. |
| Operators look active after they stopped | `detection.fallback_label` returns `"working"` for every case it cannot classify, and the wrist heuristic returns `"working"` (0.50–0.58) when unsure. Being visible = working. | No `idle` row exists in 20 148 `activity_logs` rows; 7 728 rows are the fallback label `working`. |
| Working hours do not match activity | 1. Every activity change was written twice (by `ActionSegmenter` *and* by `_pg_track`), producing overlapping rows. 2. The Operators page added `now - session_start_time` for the current activity, so time kept growing after the AI, camera or operator stopped. 3. Totals were summed in the browser from those overlapping rows. | 4 328 overlapping same-worker interval pairs in `activity_logs`. |
| Stale predictions keep counting | `activity_state` keeps the last label forever; nothing records whether evidence is fresh; the dashboard trusted it. | `last_seen_time` days old while `last_activity = working`. |
| Camera outage looks like inactivity | No frame-freshness or frozen-frame check; the reader just reconnects, and nothing records observation gaps. | — |

## 2. Redesign (Phase 1, implemented in this branch)

```
camera reader ─► CameraHealth (fresh / frozen / offline) ───────────────┐
      │                                                                  │
      ▼                                                                  ▼
person detect + track (YOLO pose, ByteTrack: temporary track ids) ─► IdentityResolver
      │                                         (track → permanent operator only when verified)
      ▼                                                                  │
tool / action / wrist evidence ─► Evidence(ts, action, confidence) ─────►│
                                                                         ▼
                                       OperatorRegistry (one state machine per *operator*,
                                       shared by all cameras) ─► transitions, alerts
                                                                         │
                                                                         ▼
                Postgres: be_operator_transition() – atomic, no overlaps (exclusion constraint)
                                                                         │
                                                                         ▼
          API: time accounting from validated intervals ─► Operators dashboard
```

Principles:

* **Time comes from intervals, never counters.** Each operator has non-overlapping status
  intervals (`operator_state_intervals`, enforced by a Postgres exclusion constraint). Totals are
  sums of interval lengths clipped to the shift window.
* **Freshness.** Every open interval carries `last_evidence_ts`. An open interval never counts
  past `last_evidence_ts + max_prediction_age_s`, so a crashed AI, a frozen camera or a dead
  process can never add working time. The remainder is *unobservable*.
* **Back-dated transitions.** When work evidence stops, WORKING ends at the timestamp of the last
  confident work evidence, not at the time the timeout was noticed.
* **Temporary vs permanent identity.** Track ids are temporary (`tracking_identities`). A
  permanent operator is never created by the AI. A track is attributed to a registered operator
  only by a verified method (Phase 1: station assignment from the shift plan when exactly one
  person is in the workstation zone; Phase 2: face/ReID).
* **Technical vs operator problems.** Camera offline/frozen and stale AI produce
  `CAMERA_OFFLINE` intervals and *technical* alerts, never inactivity.
* **Uncertain is UNKNOWN.** Low-confidence or heuristic-only predictions are not work evidence.

Statuses: `WORKING, IDLE, ON_BREAK, AWAY, SHIFT_ENDED, UNKNOWN, TRACKING_LOST, CAMERA_OFFLINE`.

Time categories (mutually exclusive, sum to the shift window):
`active = WORKING`, `idle = IDLE`, `break = ON_BREAK`, `away = AWAY + SHIFT_ENDED`,
`unknown = UNKNOWN + TRACKING_LOST + CAMERA_OFFLINE + time with no interval`.

## 3. Checklist against the request (sections 1–16)

✅ done and tested · 🟡 partly done · ❌ open (needs data, footage or hardware work)

**1. Training data and model improvement**
* ✅ Dataset reviewed: not enough recordings for any action (manifest report in [training.md](training.md#dataset-manifest-sources-licences-recordings)).
* ✅ Dataset manifest (source, licence, recording, operator, conditions, hash, verified) – `AI/training/manifest.py`.
* ✅ Clips of one recording count once; split by recording/operator (`split_by_group`).
* ✅ Evaluation reports accuracy, balanced accuracy, per-class precision/recall/F1, FPR/FNR, macro F1, confusion matrix, ms/image (`train_common.metrics`, `evaluate_holdout.py`).
* ✅ Class balancing and per-video temporal split were already in place (`dataset_common.py`).
* ❌ ≥ 20 licensed, distinct recordings per action: not collected. Needs downloads with licence checks and/or plant footage with consent – not done automatically.
* ❌ Augmentation beyond YOLO's defaults, transfer-learning comparison, transition accuracy, 90 % target: not measured (depends on the dataset).

**2. Pose and hand tracking**
* ✅ Existing tool recognition preserved unchanged.
* 🟡 Skeleton features (`brothereye/pose_features.py`): One-Euro smoothing, masked missing landmarks, size/position normalisation, joint angles, wrist speeds, hand-to-tool distance, behind a `PoseBackend`/`KeypointLayout` interface that already knows the 133-point COCO-WholeBody layout (Phase 2).
* 🟡 Whole-body 133-keypoint model with 21 points per hand: RTMW (rtmlib/ONNX) integrated as `WholeBodyBackend` and benchmarked against YOLOv8n-pose on the dataset ([phase2-progress.md](phase2-progress.md)); not in live inference (weight licence, GPU budget), not yet tested on plant footage.

**3. Real-time action recognition**
* ✅ Confidence recorded per action segment (`recognized_actions`) and shown on the dashboard.
* ✅ Uncertain → UNKNOWN; start of WORKING needs `work_confirm_n` hits within `work_confirm_window_s` (≤ 1 s by default); end back-dated to the last evidence.
* ✅ Multiple operators/cameras: one state machine per registered operator, per-camera trackers.
* 🟡 Temporal skeleton models (GRU and TCN, `training/temporal_model.py`) with leave-recordings-out evaluation – first measured results in [phase2-progress.md](phase2-progress.md); not wired into live inference. ST-GCN / PoseC3D need the whole-body data first.

**4. Activity and inactivity detection** – ✅ all items. Interval-based time, presence vs work vs idle vs break vs away vs unknown, configurable thresholds, freshness (`max_prediction_age_s`), heartbeats, camera downtime recorded as unobservable, no time from stale predictions, overlap-proof storage. 🟡 "Stationary work vs inactivity using fingers" needs the Phase 2 hand model; today a confident work action from the existing models is required.

**5. Persistent identity**
* ✅ AI never creates operators (0 in the live check); temporary track ids separate (`tracking_identities`); operators registered by a person with recorded consent; uncertainty handled (ambiguous → not attributed); sticky binding while a track lives; moving between stations follows the plan.
* ✅ Consent withdrawal and archiving delete identity profiles; `?erase=1` deletes everything.
* ❌ Face (ArcFace/InsightFace) + body ReID (OSNet) enrolment, encrypted embeddings, duplicate detection and reviewed merges, BoT-SORT, 99 % consistency benchmark: Phase 2. The `Matcher` interface in `identity.py` is where it plugs in.

**6. Architecture and performance**
* ✅ Frame validation (offline/frozen/AI stale), newest-frame-only processing (no queues), per-org inference cadence, graceful degradation (missing models, DB down, settings unreadable → defaults).
* ✅ CPU, GPU memory, FPS and capture-to-result latency per camera on `GET /api/health` (memory/GPU utilisation need optional `psutil`/`pynvml`).
* ❌ Whole-body pose, face, ReID, temporal model in the pipeline: Phase 2.

**7. Status management** – ✅ all 8 statuses, state machine, every transition stores operator, previous/new status, time, reason, confidence, action, camera, workstation and source (`ai`, `manual`, `schedule`, `correction`, `recovery`). No overlapping intervals (database constraint).

**8. Inactivity and technical alerts** – ✅ low priority by default, one alert per inactivity episode (deduplicated, updated, auto-resolved), last work action and time, inactivity start vs detection time, duration, status, confidence, acknowledge/resolve with who and when, suppressed during breaks (manual or scheduled) and outside shifts, never escalated. Technical alerts are separate (CameraOffline, CameraFrozen, AIStale, AIOffline).

**9. Break management** – ✅ manual start/end (scheduled or unscheduled), scheduled break windows in settings, AI *suggestions* that need confirmation, confirm/reject, corrections, record with id, operator, shift, type, origin, times, confirmation status; no overlapping confirmed breaks; persisted; disappearing never means break by itself. ✅ Operators can start and end their own break once the administrator links their sign-in account (Phase 2; `/api/me/breaks/*`, "My break" on the Operators page).

**10. Operators dashboard** – ✅ id, name, live status (with "no fresh data"), action + confidence, station, camera, last work, shift times, totals for the 5 categories that add up to the elapsed time, break count, current duration, open/historical alerts, recognized actions, second-level timeline, audit trail, date filter; list filters by name, status, workstation/camera. Totals come from the same intervals as the API (one source of truth).

**11. Settings** – ✅ every listed setting is configurable (Settings → Monitoring) with documented effect: [monitoring-settings.md](monitoring-settings.md). Shift schedules stay on the Shifts/Planning pages.

**12. Database and backend** – ✅ separate tables for each listed record type, atomic transition function, exclusion constraints, crash recovery at last evidence, UTC storage with org time zone for days/shifts, auditable corrections (originals superseded, not deleted), automated tests (AI 100, backend 89, dashboard 97).

**13. Training pipeline** – 🟡 manifest, verification flag, recording-aware split, full metrics, JSON report per model, documented add/relabel/retrain/deploy steps, active-learning rule (no unreviewed predictions as labels). ❌ Landmark extraction for the new pose model, hyper-parameter search, regression suite on plant footage: Phase 2.

**14/15. Real-world testing and acceptance** – 🟡 automated scenario tests cover the activity/break/technical scenarios; one live run on the GPU with a demo video (section 4). ❌ Plant-footage acceptance runs and the accuracy/identity targets: not done, so **not claimed**.

**16. Process** – ✅ root causes identified (section 1), architecture changed, measured before/after numbers below, limitations listed (section 4b). Privacy: monitoring is for operations, uncertain predictions are shown as unknown, records are correctable and erasable.

## 4. Honest current numbers

* Action recognition accuracy on unseen footage: **not established**. The existing leave-videos-out
  evaluation (`training/evaluate_holdout.py`) is the only valid method in the repo; with 0–2
  videos for four of five classes no meaningful per-class figure exists. The 90 % target is not met.
* Identity consistency: not measured with biometrics (not implemented yet). With Phase 1 the AI
  creates **zero** permanent operators by construction (unit tested).

* Automated tests (2026-12-21): AI server 100 passed, 97.9 % coverage; backend 89 passed,
  96.5 % lines / 88.6 % branches; dashboard 97 passed, 93.6 % lines. These test the logic with
  scripted scenarios, not recognition accuracy.

### Live end-to-end check (2026-12-21, dev database, RTX 2060, 1080p25 demo video)

A temporary camera, station, shift, plan and one registered operator were created, the real
models were run on a demo video for ~2 min, then all fixtures were deleted again.

| What | Result |
|---|---|
| Throughput | AI 15–21 fps, camera decode 75–91 fps |
| Attribution | Track bound to the planned operator only while exactly one person was in the zone; dropped (→ TRACKING_LOST) as soon as a second person appeared |
| Operators created by the AI | 0 (by construction) |
| Simulated camera outage (frames withheld) | Detected after ~5 s (`camera_timeout_s`), CameraOffline alert opened, status CAMERA_OFFLINE, alert auto-resolved when frames returned |
| AI restart | `be_recover_open_intervals()` closed the open interval at the last evidence time |
| Overlapping intervals for one operator | 0 (enforced by the exclusion constraint) |
| Work evidence | None confident: best "screwing" prediction was 0.55 < 0.6, so the operator was never counted as WORKING. This is the action model's weakness (section 4), shown honestly as unknown instead of as work. |

## 4b. Known limitations of Phase 1

* ~~`POST /api/alerts/recompute` still reads `activity_logs`~~ – fixed in Phase 2: it now reads
  status intervals and `cycle_logs` (see [phase2-progress.md](phase2-progress.md)).
* Attribution without biometrics depends on the station plan: an unplanned person, two people in
  one zone, or a missing plan gives *unknown* time, never someone else's time.
* Old `CamX_OpN` rows in `activity_state` / `activity_logs` were not migrated: they cannot be tied
  to a real person. They remain for history only.
* Detections that the tracker has not assigned an id yet are never attributed.
* The action model is the old one; accuracy figures will only exist after Phase 2 data collection.

See section 5 of this file for Phase 2 work items.

## 5. Phase 2 work items

1. Dataset: collect ≥20 *distinct recordings* per action (+ idle, unrelated, transitions) with
   licences in `AI/training/manifest.csv`; split by recording/operator; leave-recordings-out test.
2. Pose: benchmark RTMPose-WholeBody (rtmlib, ONNX Runtime GPU) vs MediaPipe Holistic vs current
   YOLOv8n-pose on plant footage (fps, kp confidence, hand-visible ratio).
3. Temporal model: skeleton sequences (2 s windows, 133 kp + tool one-hot) → compare GRU, TCN,
   ST-GCN++; report accuracy, macro-F1, confusion matrix, transition latency, ms/inference.
4. Identity: enrolment UI with consent, ArcFace face embeddings + OSNet body embeddings,
   encrypted at rest, conservative thresholds, reviewed merges; benchmark false match / non-match.
5. Active learning queue for low-confidence segments (reviewed labels only).
