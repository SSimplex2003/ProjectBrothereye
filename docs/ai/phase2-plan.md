# Phase 2 plan: what needs downloads or approval

Phase 2 code that needs nothing new is on branch `ai-overhaul-phase2` (see
[phase2-progress.md](phase2-progress.md)). Everything below needs **your approval**
before anything is downloaded, because it brings third-party code, model weights or
footage into the project. Licences and sizes are as known on 2026-12-21 and must be
re-checked on the download page before use; "research only" licences do not allow
use in a commercial product.

## 1. Whole-body pose with hands (133 keypoints, 21 per hand)

| Candidate | What | Licence (verify) | Size (approx.) | Why / trade-off |
|---|---|---|---|---|
| **RTMPose / RTMW whole-body** via `rtmlib` (ONNX Runtime, no MMCV needed) | COCO-WholeBody 133 points incl. 2×21 hand points | Code Apache-2.0 (MMPose, rtmlib). Weights trained on COCO-WholeBody (annotations CC BY 4.0) – check each checkpoint's notes | tens to a few hundred MB per model (m / l / x) | First choice: highest whole-body accuracy of the open options, runs on the RTX 2060 through ONNX Runtime GPU, plugs into `pose_features.COCO_WHOLEBODY` directly |
| **MediaPipe Holistic / Holistic Landmarker** | 33 body + 2×21 hand + face mesh | Apache-2.0 | small (tens of MB) | Lighter, CPU-friendly; single person per instance, weaker with distance and occlusion; a fallback / comparison |
| Keep **YOLOv8n-pose** (current) | 17 body points, no hands | AGPL-3.0 (Ultralytics) | 6 MB | Baseline for the comparison |

**Status 2026-12-21:** `rtmlib` + `onnxruntime-gpu` installed (approved) and RTMW
benchmarked against YOLOv8n-pose on the dataset videos – results in
[phase2-progress.md](phase2-progress.md#measured-whole-body-pose-rtmw-against-yolov8n-pose).
MediaPipe was not installed. Open: weight licence for production, GPU budget, and a
test on real plant footage.

## 2. Identity (face + body re-identification) – only with consent

| Candidate | Licence (verify) | Note |
|---|---|---|
| InsightFace / ArcFace | Code MIT; **the published pretrained models (e.g. buffalo_l) are for non-commercial research only** | Needs a commercially licensed face model, or a licence from InsightFace, before production use |
| OSNet (`torchreid`) | Code MIT; pretrained weights come from re-ID datasets (Market-1501, MSMT17) whose terms are research-only | Same issue: train/fine-tune on your own consented operators, or license weights |
| BoT-SORT | Included in Ultralytics (AGPL-3.0), no new download | Better re-association after occlusion than ByteTrack; can be tried now through config |

Requirements before any biometric processing: written consent per operator (the
`biometric_consent` flag exists), encrypted embeddings at rest, deletion on consent
withdrawal (implemented), a DPIA under GDPR (biometric data is special-category data).

## 3. Training videos (≥ 20 distinct recordings per action)

Current count (manifest): cutting 1, measure 2, milling 0, place_part 2, screwing ~12.

| Source | Licence (verify) | Suitability |
|---|---|---|
| **Own plant recordings** with operator consent | Yours | Best: same cameras, tools, lighting. ~20 short sessions per action, several operators, varied angles |
| Stock footage (the existing `*-utc.mov/mp4` clips look like stock-library downloads) | Per-licence; training use must be allowed | Check the licence of the clips already in `actions_dataset/` and record it in `manifest.csv` |
| Academic assembly datasets (e.g. Assembly101, IKEA ASM, HA-ViD) | Typically non-commercial (CC BY-NC variants) | Research/benchmark only unless licensed |
| Kinetics / YouTube-derived sets | YouTube terms, not redistributable | Not suitable |

## 4. Note on an existing licence

The project already uses **Ultralytics YOLOv8 (AGPL-3.0)**. Running it in a network
service obliges you to publish the service's source under AGPL, unless you buy an
Ultralytics Enterprise licence. Worth checking before a commercial rollout.

## Decision needed

1. ~~Approve `rtmlib` + `onnxruntime-gpu` and the RTMW model~~ – done, benchmarked.
   Next: decide whether to pursue RTMW for live use (weight licence, GPU budget).
2. Decide the video source: plant recordings (recommended) and/or licensed stock.
3. Decide whether to pursue biometric identity at all (consent, DPIA, model licence).
