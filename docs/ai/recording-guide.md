# Recording training video at the plant

The action models need **≥ 20 separate recordings per action**, from the camera
positions used in production. Free stock footage cannot fill this gap legally (see
[phase2-plan.md](phase2-plan.md#3-training-videos--20-distinct-recordings-per-action)),
so own recordings are the way to get there. About two hours of filming covers it.

## Before filming

* Written consent from every person filmed: training an action model, stored on the
  company's machines, deletable on request. Faces are not used; the models see only
  skeletons, but the raw video still shows people.
* Same cameras, mounting height and angle as the live station cameras. If a station
  camera is not installed yet, a phone on a tripod at the planned position is fine.
* 1080p or 720p, 25–30 fps, landscape. Good, steady lighting.

## What to film

| Action (folder) | What one recording is | Count needed (have) |
|---|---|---|
| `cutting` | One cut with the station's saw / cutter, start to finish | 20 (1) |
| `measure` | Measuring a part with tape or calliper and noting the value | 20 (2) |
| `milling` | Loading, running and unloading one part at the mill | 20 (0) |
| `place_part` | Taking a part from the bin and placing it in the fixture | 20 (2) |
| `screwing` | Driving the screws of one assembly step (hand or cordless) | 8 more (≈12) |
| `idle` *(recommended)* | Standing at the station, talking, waiting – no task | 20 |

* **Vary it:** at least 3–4 different operators, left- and right-handed, different
  clothing, both shifts' lighting if possible. Variety matters more than length.
* **Length:** 10–60 s each, one action per clip, the whole body (at least head to
  hips and both hands) in frame for most of it.
* **Separate recordings:** stop and restart between clips. Ten cuts in one long
  video count as one recording, because the evaluation splits by recording.

## Adding them

1. Copy each clip into `actions_dataset/<action>/` (video files are git-ignored).
2. Run `.venv\Scripts\python.exe AI\training\manifest.py`: it adds a row per new
   clip (size, fps, checksum) and lists actions still short of 20 recordings.
   Then complete each new row in `AI/training/manifest.csv` (columns `video, action,
   recording_id, operator_id, source_url, licence, camera_angle, lighting,
   environment, …, verified, status`): one `recording_id` per clip, a pseudonym in
   `operator_id` (never a real name), `licence` = `own-recording, consent on file`,
   `verified` = `yes` once someone has watched it and confirmed the label.
3. Re-extract and retrain:

```powershell
.venv\Scripts\python.exe AI\training\temporal_model.py extract --wholebody --cache AI\runs\temporal\skeleton_cache_wholebody.npz
.venv\Scripts\python.exe AI\training\temporal_model.py train --cache AI\runs\temporal\skeleton_cache_wholebody.npz --augment 4 --save-dir AI\runs\temporal --report AI\runs\temporal\report.json
```
