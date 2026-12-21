# Training Guide

There are two AI models that need to be trained on your specific dataset before
they reach full accuracy.  The wrist-motion heuristic requires no training and
works out of the box as a fallback.

---

## Model overview

| Model | Purpose | Training time (CPU) | Input |
|---|---|---|---|
| **Tool Classifier** (YOLOv8n-cls) | Identifies which tool is in the worker's hand | ~15 min | Single frame crop of the hand region |
| **Action Classifier** (YOLOv8n-cls) | Classifies the action from the full-body crop | ~15 min | Single frame crop of the whole person |

Train the **Tool Classifier first** — the server can also use it to learn a
workflow from a reference video (`/api/workflow/<id>/learn`).

---

## Dataset layout

Videos go in `actions_dataset/` with one sub-folder per action class.
Any video format supported by OpenCV works (`.mp4`, `.mov`, `.avi`, `.mkv`).

```
actions_dataset/
    screwing/
        clip1.mp4
        clip2.mov
        ...
    cutting/
        cut_demo.mp4
    measure/
        measure1.mp4
        measure2.mp4
    place_part/
        assembly1.mp4
        assembly2.mov
```

**Minimum:** 1 video per class.  **Recommended:** 5+ videos per class,
especially for classes you want to detect reliably.  The `screwing` class
currently has the most data and will be the most accurate.

> Raw videos are **not** committed (see `.gitignore`, GitHub's 100 MB file
> limit). The extracted crops in `actions_dataset/tool_crops/` and
> `actions_dataset/action_crops/` are committed, so you can retrain without
> the videos by skipping the collect steps. 10-bit ProRes clips can't be read
> by OpenCV — convert them first, e.g.
> `ffmpeg -i in.mov -c:v libx264 -crf 18 -pix_fmt yuv420p -an out.mp4`.

### How the dataset is built

* **Same crops as live inference.** Both the collect scripts and the camera
  loop crop through `AI/brothereye/crops.py`, so the models see identical
  input in training and production.
* **Temporal train/val split.** The last 20 % of every clip is the val set,
  with a 1 s gap before it. Random frame splits leak near-identical
  neighbouring frames into val and report a meaningless ~100 % accuracy.
  Val is still the same scene as train, so the live camera is the real test.
* **Balanced classes.** Each class gets its own frame stride (aiming for
  ~700 frames per class), and the train split is oversampled (`*_dup*.jpg`
  copies) up to the largest class.
* After training, a per-class confusion table on the val split is printed.

### Dataset manifest (sources, licences, recordings)

`AI/training/manifest.csv` lists every training video: action, `recording_id`,
`operator_id`, `source_url`, `licence`, recording conditions, duration, fps,
SHA-256, `verified` and notes. It is committed; the videos are not.

```powershell
.venv\Scripts\python.exe -I AI\training\manifest.py          # add new videos, print the report
.venv\Scripts\python.exe -I AI\training\manifest.py --check  # report only; exit 1 if an action is short
```

* Re-running keeps every column you filled in by hand and marks deleted videos `missing`.
* `recording_id` groups clips cut from **one recording**: they count as one training
  video. The script suggests it from the file name (stock clips that differ only in their
  trailing timestamp get the same id); check it and set `verified` to `yes`.
* The report counts **distinct recordings** per action against the target of 20 and lists
  videos without a licence and identical files.
* `manifest.split_by_group()` makes a train/test split that never puts the same recording
  or the same operator on both sides. Use it for every evaluation that is reported.

Report on 2026-12-21 (not yet hand-verified):

| Action | Videos | Distinct recordings (suggested) | Target |
|---|---|---|---|
| cutting | 1 | 1 | 20 |
| measure | 2 | 2 | 20 |
| milling | 0 | 0 | 20 |
| place_part | 2 | 2 | 20 |
| screwing | 14 | 12 | 20 |

No action meets the 20-recordings target, and no licence is recorded yet.

### Adding videos or a new action

1. Put the video in `actions_dataset/<action>/` (a new folder = a new action).
2. Run `manifest.py`, then fill in source, licence, recording, operator and conditions,
   and set `verified` to `yes` once someone has watched the clip and confirmed the label.
   Only use footage whose licence allows training; record consent for plant footage.
3. To fix a wrong label, move the file to the right folder and run `manifest.py` again.
4. Add the action to `work_actions` or `nonwork_actions` in Settings → Monitoring,
   otherwise it is treated as uncertain.
5. Retrain (below), run `evaluate_holdout.py`, and deploy only if the hold-out metrics
   did not get worse. Keep `holdout_report.json` next to the weights as the record of that
   model version.

Never add AI predictions as training labels without a person checking them.

### Honest accuracy: hold out whole videos

The val score above is the same scene as train, so it says little about a new
camera. `evaluate_holdout.py` holds out ~30 % of each class's *videos*, trains
a throw-away model on the rest and scores it on the unseen clips (nothing in
`AI/runs` is touched):

```powershell
.venv\Scripts\python.exe AI\training\evaluate_holdout.py tool
.venv\Scripts\python.exe AI\training\evaluate_holdout.py action
```

Result with the current dataset (2026-11-19) — tail-split val is 100 %
for both models, but on unseen videos:

| Class | Videos | Tool model | Action model |
|---|---|---|---|
| cutting | 1 | 100 %* | 100 %* |
| measure | 2 | 0 % (→ screwing) | 0 % (→ screwing) |
| place_part | 2 | 49 % | 0 % (→ screwing) |
| screwing | 14 | 93 % | 100 % |
| **overall** | | **44 %** | **29 %** |

\* only one video, so it can't be held out; this is the optimistic tail split.

Since 2026-12-21 the evaluation also prints, and saves to
`actions_dataset/_holdout_<kind>/holdout_report.json`: balanced accuracy, per-class
precision / recall / F1, false-positive and false-negative rates, macro F1, the
confusion matrix and ms per image. The project target is ≥ 90 % accuracy and macro F1
on unseen recordings, which needs the dataset above first.

With 1–2 clips per class the models learn the *scene* of each clip rather
than the action, and unfamiliar footage falls back to the class with the most
variety (screwing). **More varied videos for cutting, measure and place_part
(5–10 each, different people/angles/lighting) are what will fix this** — not
more epochs. Re-run this script after adding them to measure progress.

---

## Step 1 — Extract hand crops

This script uses YOLO pose to locate the worker's wrists in each video frame,
crops a square region around the hands (where the tool is visible), and saves
them into a labelled image dataset.

```powershell
.venv\Scripts\python.exe AI\training\collect_crops.py
```

Output in `actions_dataset/tool_crops/train/{class}/` and `…/val/{class}/`.

You should see something like:

```
── screwing  (14 videos)
  clip1.mp4
    → 280 train  +  49 val
  ...
── cutting  (1 video)
  cut_demo.mp4
    → 34 train  +  6 val
```

If a class shows fewer than 30 crops, add more videos before training.

---

## Step 2 — Train the tool classifier

Fine-tunes `yolov8n-cls.pt` on the crops extracted above.

```powershell
.venv\Scripts\python.exe AI\training\train_classifier.py
```

Training runs for up to 60 epochs with early stopping (patience = 15).
On CPU this takes about 10–20 minutes.

The best weights are saved to:
```
AI/runs/tool_classifier/weights/best.pt
```

At the end the script prints a per-class prediction check:
```
  screwing              → ['screwing', 'screwing', 'screwing']
  cutting               → ['cutting', 'cutting', 'measure']
  measure               → ['measure', 'measure', 'measure']
  place_part            → ['place_part', 'place_part', 'place_part']
```

If a class is frequently misclassified, add more videos for it and re-run
both steps.

---

## Step 3 — Train the action classifier (optional but recommended)

The action classifier looks at the full-body crop and can catch actions that
are ambiguous from the hand crop alone.

```powershell
.venv\Scripts\python.exe AI\training\collect_action_frames.py
.venv\Scripts\python.exe AI\training\train_action_classifier.py
```

Training runs for up to 60 epochs with early stopping (patience = 15).  Best
weights saved to:
```
AI/runs/action_classifier/weights/best.pt
```

The action classifier is optional.  If the checkpoint is not present the
server runs with the tool classifier and wrist heuristic only.

---

## Step 4 — Start the server

```powershell
.\start-all.ps1
```

(or `.\start-prod.ps1` in production). The server automatically loads both trained models on startup and logs which
models were found.

---

## Learning a workflow from a reference video

Once the tool classifier is trained you can teach the server a production
workflow by showing it a reference video instead of configuring steps manually.

Run this on the server itself; the AI server only listens on 127.0.0.1 and needs its token
(load it with `. .\ops\common.ps1; Import-BrotherEyeSecrets`):

```powershell
curl.exe -X POST http://127.0.0.1:5000/api/workflow/cam1/learn `
     -H "X-BrotherEye-Token: $env:AI_SERVER_TOKEN" `
     -H "Content-Type: application/json" `
     -d '{"video_path": "C:/Videos/reference_cycle.mp4"}'
```

The server will:
1. Watch the reference video frame by frame
2. Run the tool classifier on each frame's hand region
3. Group the frame labels into sustained segments
4. Return the detected step sequence and configure the workflow tracker

The learned steps are saved automatically and restored when the server restarts.

---

## Retraining after adding new videos

Just re-run all four steps.  The scripts overwrite the previous output.

```powershell
.venv\Scripts\python.exe AI\training\collect_crops.py
.venv\Scripts\python.exe AI\training\train_classifier.py
.venv\Scripts\python.exe AI\training\collect_action_frames.py
.venv\Scripts\python.exe AI\training\train_action_classifier.py
```

Then restart BrotherEye (Ctrl+C, then `.\start-all.ps1` or `.\start-prod.ps1` again).

---

## Tips for better accuracy

- **More screwing videos are always better** — screwing is the primary detection
  target so 10+ varied clips is ideal.
- **Vary lighting and angle** — clip from above, side, and close-up all help.
- **Keep clips to 5–30 seconds** — very long clips just get sampled more; they
  don't add more variety.
- **Class balance matters** — if `screwing` has 14 videos and `cutting` has 1,
  the classifier will lean towards screwing.  The training script oversamples
  minority classes automatically, but adding more real videos is always better.
- **Close-up hand videos work well** — the tool is clearly visible even if YOLO
  pose cannot find the full body.

## Temporal skeleton models (Phase 2, experimental)

`AI/training/temporal_model.py` extracts 2 s skeleton windows from the manifest
videos with the pose model and trains a GRU and a TCN on them, evaluated on held-out
recordings. `extract --data … --pose-model … --cache file.npz`, then
`train --cache file.npz --report report.json [--seed N --epochs 30]`. Results and their
limits: [phase2-progress.md](phase2-progress.md). Not used by live inference.

Whole-body (hands) extraction: add `--wholebody` (needs rtmlib + onnxruntime-gpu).
`train --augment N` adds N derived copies (mirror, speed, scale, jitter) of each
training window; `--save-dir DIR` saves `gru.pt` / `tcn.pt`; `--final` trains on every
recording (evaluate with several `--seed` runs first). The current models and their
skeleton cache are in `AI/runs/temporal/`; load with `temporal_model.load_model`.

