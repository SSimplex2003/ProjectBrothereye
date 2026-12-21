"""Temporal action recognition on skeleton sequences: GRU vs TCN, honestly evaluated.

    python AI/training/temporal_model.py extract   # videos -> skeleton windows (cache)
    python AI/training/temporal_model.py train     # train GRU + TCN, evaluate, write the report

Pipeline:
1. ``extract``: every *present* video in AI/training/manifest.csv is run through the
   existing YOLOv8-pose model (person tracking) at ~``--fps`` frames per second. The
   person seen most often is followed; ``pose_features.SkeletonFeatureExtractor``
   turns each frame into features + mask. Windows of ``--window`` seconds (stride
   ``--stride``) become training samples. Saved to ``actions_dataset/_skeleton_cache.npz``.
2. ``train``: ``manifest.split_by_group`` puts whole recordings (and operators) on the
   test side, so test windows come from recordings never seen in training. A GRU and
   a TCN are trained with class-balanced loss; ``train_common.metrics`` gives accuracy,
   balanced accuracy, per-class P/R/F1, FPR/FNR and macro F1, plus ms per window.
   Report: ``actions_dataset/_temporal_report.json``.

Tool features are not used yet (the tool classifier is not run during extraction),
so this measures what the skeleton alone can tell. Nothing here is wired into live
inference: only a model whose held-out macro F1 beats the current classifier,
measured the same way, should be.
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from collections import Counter
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from manifest import MANIFEST, read_manifest, split_by_group
from train_common import metrics

from brothereye.pose_features import COCO17, SkeletonFeatureExtractor, from_kpts

ROOT = Path(__file__).resolve().parents[2]


# -- windows -------------------------------------------------------------------------
def make_windows(feats: np.ndarray, masks: np.ndarray, length: int, stride: int,
                 min_visible: float = 0.5, kp_cols: int = COCO17.num_keypoints * 2) -> list[np.ndarray]:
    """Cut (T, F) features + masks into (length, 2F) windows: NaN -> 0, mask appended.

    Windows where fewer than ``min_visible`` of the frames show the body are dropped,
    so an empty scene is not learned as an action.
    """
    out = []
    if len(feats) < length:
        return out
    for s in range(0, len(feats) - length + 1, stride):
        f, m = feats[s:s + length], masks[s:s + length]
        body_seen = m[:, :kp_cols].max(axis=1).mean() if m.shape[1] else 0.0
        if body_seen < min_visible:
            continue
        out.append(np.concatenate([np.nan_to_num(f, nan=0.0), m], axis=1).astype(np.float32))
    return out


def follow_main_person(frames: list[list[tuple[int, list]]]) -> list[list | None]:
    """Per frame, keypoints of the track id seen most often (None where absent)."""
    counts = Counter(tid for people in frames for tid, _ in people)
    if not counts:
        return [None] * len(frames)
    main = counts.most_common(1)[0][0]
    return [next((k for tid, k in people if tid == main), None) for people in frames]


def video_features(kpts_per_frame: list[list | None], fps: float) -> tuple[np.ndarray, np.ndarray]:
    ex = SkeletonFeatureExtractor(COCO17)
    fs, ms = [], []
    for i, k in enumerate(kpts_per_frame):
        f, m = ex.update(from_kpts(i / fps, k))
        fs.append(f)
        ms.append(m)
    return np.array(fs), np.array(ms)


# -- extraction (real video + pose model) ---------------------------------------------
def _read_people(video: Path, pose_model, fps_target: float) -> tuple[list, float]:  # pragma: no cover - needs GPU/video
    import cv2

    from brothereye.detection import extract_people
    cap = cv2.VideoCapture(str(video))
    src_fps = float(cap.get(cv2.CAP_PROP_FPS) or 25.0)
    step = max(1, round(src_fps / fps_target))
    frames, i = [], 0
    while True:
        ok, frame = cap.read()
        if not ok:
            break
        if i % step == 0:
            if frame.shape[1] > 960:
                s = 960 / frame.shape[1]
                frame = cv2.resize(frame, (960, int(frame.shape[0] * s)))
            r = pose_model.track(frame, persist=True, verbose=False, conf=0.35)
            frames.append([(p["id"], p["kpts"]) for p in extract_people(r[0]) if p["kpts"]])
        i += 1
    cap.release()
    return frames, src_fps / step


def extract(args) -> None:  # pragma: no cover - needs GPU/video
    from ultralytics import YOLO
    rows = [r for r in read_manifest(Path(args.manifest)) if r["status"] == "present"]
    X, y, vids = [], [], []
    length, stride = round(args.window * args.fps), max(1, round(args.stride * args.fps))
    for r in rows:
        model = YOLO(args.pose_model)                      # fresh tracker per video
        t0 = time.perf_counter()
        frames, fps = _read_people(Path(args.data) / r["video"], model, args.fps)
        feats, masks = video_features(follow_main_person(frames), fps)
        wins = make_windows(feats, masks, length, stride)
        print(f"{r['video']:<90} {len(frames):5d} frames -> {len(wins):4d} windows "
              f"({time.perf_counter() - t0:.0f}s)", flush=True)
        X += wins
        y += [r["action"]] * len(wins)
        vids += [r["video"]] * len(wins)
    np.savez_compressed(args.cache, X=np.array(X), y=np.array(y), video=np.array(vids),
                        fps=args.fps, window=args.window)
    print(f"saved {len(X)} windows -> {args.cache}")


# -- models -------------------------------------------------------------------------
def build_model(kind: str, n_in: int, n_classes: int):  # pragma: no cover - needs torch
    from torch import nn

    class GRU(nn.Module):
        def __init__(self):
            super().__init__()
            self.rnn = nn.GRU(n_in, 64, batch_first=True, num_layers=1)
            self.head = nn.Sequential(nn.Dropout(0.3), nn.Linear(64, n_classes))

        def forward(self, x):
            _, h = self.rnn(x)
            return self.head(h[-1])

    class TCN(nn.Module):
        def __init__(self):
            super().__init__()
            layers, c = [], n_in
            for d in (1, 2, 4):
                layers += [nn.Conv1d(c, 64, 3, padding=d, dilation=d), nn.BatchNorm1d(64), nn.ReLU(), nn.Dropout(0.2)]
                c = 64
            self.net = nn.Sequential(*layers)
            self.head = nn.Linear(64, n_classes)

        def forward(self, x):
            return self.head(self.net(x.transpose(1, 2)).mean(dim=2))

    return {"gru": GRU, "tcn": TCN}[kind]()


def confusion(y_true: list[str], y_pred: list[str], classes: list[str]) -> dict:
    conf = {c: {p: 0 for p in classes} for c in classes}
    for t, p in zip(y_true, y_pred):
        conf[t][p] += 1
    return conf


def split_windows(videos: np.ndarray, split: dict[str, str]) -> tuple[np.ndarray, np.ndarray]:
    test = np.array([split.get(v) == "test" for v in videos])
    return ~test, test


def train(args) -> None:  # pragma: no cover - needs torch
    import torch
    from torch import nn
    torch.manual_seed(args.seed)
    d = np.load(args.cache)
    X, y, vids = d["X"], d["y"], d["video"]
    rows = [r for r in read_manifest(Path(args.manifest)) if r["status"] == "present"]
    split = split_by_group(rows, args.test_fraction, seed=args.seed)
    tr, te = split_windows(vids, split)
    classes = sorted(set(y))
    idx = {c: i for i, c in enumerate(classes)}
    yi = np.array([idx[c] for c in y])
    dev = "cuda" if torch.cuda.is_available() else "cpu"
    counts = np.bincount(yi[tr], minlength=len(classes)).astype(float)
    weight = torch.tensor(np.where(counts > 0, counts.sum() / np.maximum(counts, 1) / len(classes), 0.0),
                          dtype=torch.float32, device=dev)
    report = {"date": time.strftime("%Y-%m-%d"), "windows_total": len(X), "classes": classes,
              "train_windows": {c: int(((yi == idx[c]) & tr).sum()) for c in classes},
              "test_windows": {c: int(((yi == idx[c]) & te).sum()) for c in classes},
              "test_videos": sorted(v for v, s in split.items() if s == "test"),
              "window_s": float(d["window"]), "fps": float(d["fps"]), "models": {}}
    Xt = torch.tensor(X, device=dev)
    for kind in ("gru", "tcn"):
        model = build_model(kind, X.shape[2], len(classes)).to(dev)
        opt = torch.optim.Adam(model.parameters(), lr=1e-3, weight_decay=1e-4)
        lossf = nn.CrossEntropyLoss(weight=weight)
        tr_idx = np.where(tr)[0]
        for _ in range(args.epochs):
            model.train()
            np.random.shuffle(tr_idx)
            for b in range(0, len(tr_idx), 64):
                j = tr_idx[b:b + 64]
                opt.zero_grad()
                loss = lossf(model(Xt[j]), torch.tensor(yi[j], device=dev))
                loss.backward()
                opt.step()
        model.eval()
        with torch.no_grad():
            te_idx = np.where(te)[0]
            t0 = time.perf_counter()
            pred = model(Xt[te_idx]).argmax(1).cpu().numpy() if len(te_idx) else np.array([], int)
            ms_per = (time.perf_counter() - t0) * 1000 / max(1, len(te_idx))
            one = Xt[te_idx[:1]] if len(te_idx) else Xt[:1]
            t1 = time.perf_counter()
            for _ in range(20):
                model(one)
            ms_single = (time.perf_counter() - t1) * 1000 / 20
        m = metrics(confusion([classes[i] for i in yi[te_idx]], [classes[i] for i in pred], classes), classes)
        m.update(ms_per_window_batched=round(ms_per, 3), ms_per_window_single=round(ms_single, 3),
                 confusion=confusion([classes[i] for i in yi[te_idx]], [classes[i] for i in pred], classes))
        report["models"][kind] = m
        acc = "n/a" if m["accuracy"] is None else f"{m['accuracy']:.1%}"
        f1 = "n/a" if m["macro_f1"] is None else f"{m['macro_f1']:.1%}"
        print(f"{kind}: accuracy {acc}, macro F1 {f1}, {ms_single:.2f} ms/window")
    Path(args.report).write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(f"report -> {args.report}")


def main(argv: list[str] | None = None) -> None:  # pragma: no cover - CLI
    ap = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    ap.add_argument("cmd", choices=["extract", "train"])
    ap.add_argument("--data", default=str(ROOT / "actions_dataset"))
    ap.add_argument("--manifest", default=str(MANIFEST))
    ap.add_argument("--pose-model", default=str(ROOT / "yolov8n-pose.pt"))
    ap.add_argument("--cache", default=str(ROOT / "actions_dataset" / "_skeleton_cache.npz"))
    ap.add_argument("--report", default=str(ROOT / "actions_dataset" / "_temporal_report.json"))
    ap.add_argument("--fps", type=float, default=10.0)
    ap.add_argument("--window", type=float, default=2.0)
    ap.add_argument("--stride", type=float, default=0.5)
    ap.add_argument("--epochs", type=int, default=30)
    ap.add_argument("--test-fraction", type=float, default=0.3)
    ap.add_argument("--seed", type=int, default=0)
    args = ap.parse_args(argv)
    (extract if args.cmd == "extract" else train)(args)


if __name__ == "__main__":  # pragma: no cover
    main()
