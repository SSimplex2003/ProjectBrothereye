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

## Measured: whole-body pose (RTMW) against YOLOv8n-pose

Approved and installed on 2026-12-21: `rtmlib` 0.0.16 and `onnxruntime-gpu` 1.23.2 in a
separate environment `AI/.venv-pose` (not committed; it reuses the CUDA 12 / cuDNN 9
DLLs of the torch wheel in `.venv`). Models (≈ 480 MB, in `%USERPROFILE%\.cache\rtmlib`):
RTMW-m + YOLOX-tiny ("lightweight") and RTMW-l + YOLOX-m ("balanced"), 133 keypoints
incl. 2 × 21 hand points. Same 4,521 frames (19 videos, 10 fps, ≤ 960 px wide):

| Model | Person found | Body located | Wrist found | Hand found (≥ 11/21 pts) | ms / frame (mean, p95) |
|---|---|---|---|---|---|
| YOLOv8n-pose (current) | 90.2 % | 63.2 % | 79.7 % | – (no hand points) | 29, 41 |
| RTMW lightweight | 99.2 % | 78.8 % | 90.4 % | 93.8 % | 104, 173 |
| RTMW balanced | 99.9 % | 80.8 % | 94.0 % | 95.7 % | 412, 547 |

"Found" means the model reported the point with score ≥ 0.3, **not** that it is
correct: the dataset has no keypoint labels, so accuracy is not measured. Per video,
RTMW is much better on people seen from behind or partly occluded (e.g. 18 → 100 %
body on one screwing clip, 8 → 75 % on a place_part clip) but **worse** on two
close-up screwdriver clips (79–85 % → 40–63 % body), where only hands and forearms
are visible.

Speed: on the RTX 2060 one RTMW-m call is ≈ 24 ms on CUDA (≈ 119 ms on CPU) and is
run once per detected person, plus the detector (≈ 25 ms). At 104 ms/frame the
lightweight model allows ≈ 10 fps for one camera; balanced allows ≈ 2.4 fps. Live
inference today handles several cameras with YOLO at ≈ 29 ms/frame, so RTMW
lightweight fits only a single camera or a reduced frame rate on this GPU.

Licence: rtmlib and the RTMPose code are Apache-2.0. The RTMW weights were trained on
14 datasets ("Cocktail14"), several of them research-only (e.g. AI Challenger, Halpe,
UBody); rtmlib itself warns such weights may be subject to different terms.
**Benchmarking is fine; production use needs this cleared** (or weights trained on
commercially usable data).

Reproduce: `AI\.venv-pose\Scripts\python.exe AI\training\pose_benchmark.py --backend rtmw-lightweight --report rtmw.json`
(and `--backend yolo` with `.venv`).

## Live inference uses RTMW (2026-12-21)

Decision: use the whole-body model live. YOLOv8n-pose still detects and **tracks**
people (operator attribution depends on its track ids); RTMW-m then runs on the box of
each tracked person inside the station zone (largest first, at most
`WHOLEBODY_MAX_PEOPLE` = 2), without its own detector: ≈ 21 ms per person on the
RTX 2060 instead of 104 ms per frame. Its body points replace YOLO's where found and
both hands (21 points each) are added and drawn. `ENABLE_WHOLEBODY=0` turns it off;
if rtmlib/onnxruntime are missing the server logs a warning and runs on YOLO only.
Code: `AI/brothereye/wholebody.py`. Installed in the AI runtime `.venv`:
`onnxruntime-gpu` 1.23.2, `rtmlib` 0.0.16 (without dependencies), `tqdm`.
The licence caveat on the RTMW weights (above) still applies before commercial use.

## Temporal models with hand features, saved in git

Re-extracted with the live pipeline (YOLO tracking + RTMW): 572 windows (was 425),
8 hand features added (per hand: position relative to the wrist, finger spread, seen).
Same held-out protocol, 3 seeds, mean:

| Features | GRU acc / bal. acc / macro F1 | TCN acc / bal. acc / macro F1 |
|---|---|---|
| Body only (YOLO, above) | 46 / 35 / 29 % | 43 / 33 / 28 % |
| Body + hands (RTMW) | 54 / 31 / 32 % | 27 / 17 / 19 % |
| Body + hands + augmentation ×4 | 41 / 24 / 22 % | 19 / 17 / 12 % |

Single seeds range from 8 % to 74 %, so none of these differences is reliable; the
data gap (one usable recording for cutting and place_part) dominates. Augmentation
(mirroring, speed, scale, jitter – training windows only) **made results worse** here
and stays off by default (`--augment 0`).

Saved so nothing has to be re-extracted or retrained (`AI/runs/temporal/`, ≈ 0.7 MB):
`gru.pt`, `tcn.pt` (trained on all recordings with `--final`), the skeleton cache
`skeleton_cache_wholebody.npz`, `evaluation.json` (all held-out runs above) and
`final_report.json`. Load with `temporal_model.load_model(path)`. They are **not** used
by live inference: at this accuracy they would mislabel most work.

## Training data: what can be found, and generated

See [phase2-plan.md](phase2-plan.md#3-training-videos--20-distinct-recordings-per-action):
Pexels and Pixabay forbid machine-learning use, research datasets are non-commercial,
and nothing licensed covers cutting, measuring or milling. The way forward is filming
at the plant: [recording-guide.md](recording-guide.md).

## Blocked / needs a decision

* Licence of the RTMW weights for commercial use.
* Licence of the stock clips already in `actions_dataset/` (not recorded).
* Plant recordings (≈ 20 per action).
* More training video per action.
* Biometric identity (consent, DPIA, commercially usable model licence).
