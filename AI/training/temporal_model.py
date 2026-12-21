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


def follow_main_person(frames: list[list[tuple]], field: int = 1) -> list:
    """Per frame, item ``field`` of the entry (track id, keypoints[, hands]) of the
    track id seen most often (None where absent or not recorded)."""
    counts = Counter(e[0] for people in frames for e in people)
    if not counts:
        return [None] * len(frames)
    main = counts.most_common(1)[0][0]
    pick = lambda e: e[field] if len(e) > field else None
    return [next((pick(e) for e in people if e[0] == main), None) for people in frames]


def video_features(kpts_per_frame: list[list | None], fps: float,
                   hands_per_frame: list[dict | None] | None = None) -> tuple[np.ndarray, np.ndarray]:
    """Features per frame; with ``hands_per_frame`` (whole-body pose) hand features are added."""
    ex = SkeletonFeatureExtractor(COCO17, hands=hands_per_frame is not None)
    fs, ms = [], []
    for i, k in enumerate(kpts_per_frame):
        f, m = ex.update(from_kpts(i / fps, k), hands=hands_per_frame[i] if hands_per_frame else None)
        fs.append(f)
        ms.append(m)
    return np.array(fs), np.array(ms)


def feature_names(hands: bool) -> list[str]:
    return SkeletonFeatureExtractor(COCO17, hands=hands).feature_names


# -- augmentation (training windows only) ------------------------------------------
# Real recordings are too few, so extra training sequences are *derived* from them:
# mirrored (left-handed version), slower/faster, slightly rescaled, with keypoint
# jitter. They never enter the test split and are not new data - they only make the
# model less sensitive to handedness, speed and size.
_COCO_LR = [(1, 2), (3, 4), (5, 6), (7, 8), (9, 10), (11, 12), (13, 14), (15, 16)]


def mirror_permutation(names: list[str]) -> tuple[np.ndarray, np.ndarray]:
    """(column permutation, x-sign flips) that turn a feature row into its mirror image."""
    pos = {n: i for i, n in enumerate(names)}
    perm = np.arange(len(names))

    def swap(a: str, b: str) -> None:
        if a in pos and b in pos:
            perm[pos[a]], perm[pos[b]] = pos[b], pos[a]

    for a, b in _COCO_LR:
        for ax in ("x", "y"):
            swap(f"kp{a}_{ax}", f"kp{b}_{ax}")
    for f in ("elbow", "shoulder"):
        swap(f"angle_l_{f}", f"angle_r_{f}")
    swap("vel_l_wrist", "vel_r_wrist")
    for f in ("dx", "dy", "spread", "seen"):
        swap(f"hand_l_{f}", f"hand_r_{f}")
    flip = np.array([n.endswith("_x") and n.startswith("kp") or n.endswith("_dx") for n in names])
    return perm, flip


def augment_windows(X: np.ndarray, names: list[str], copies: int, rng: np.random.Generator) -> np.ndarray:
    """``copies`` derived variants of every (length, 2F) window [features | mask]."""
    if copies <= 0 or len(X) == 0:
        return X[:0]
    F = len(names)
    perm, flip = mirror_permutation(names)
    kp = np.array([n.startswith("kp") for n in names])
    out = []
    for w in X:
        for c in range(copies):
            f, m = w[:, :F].copy(), w[:, F:].copy()
            if c % 2 == 0:                                   # mirror every other copy
                f, m = f[:, perm], m[:, perm]
                f[:, flip] *= -1
            T = len(f)
            rate = rng.uniform(0.8, 1.25)                    # speed change, same length
            idx = np.clip(np.round((np.arange(T) - T / 2) * rate + T / 2), 0, T - 1).astype(int)
            f, m = f[idx], m[idx]
            f[:, kp] *= rng.uniform(0.9, 1.1)
            f[:, kp] += rng.normal(0, 0.02, size=(T, int(kp.sum())))
            f *= m                                            # unknown stays 0
            out.append(np.concatenate([f, m], axis=1))
    return np.array(out, dtype=np.float32)


# -- extraction (real video + pose model) ---------------------------------------------
def _read_people(video: Path, pose_model, fps_target: float,
                 refiner=None) -> tuple[list, float]:  # pragma: no cover - needs GPU/video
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
            people = extract_people(r[0])
            if refiner is not None:                  # same as live: RTMW on the tracked people
                refiner.refine(frame, people, (0, 0, frame.shape[1], frame.shape[0]))
            frames.append([(p["id"], p["kpts"], p.get("hands")) for p in people if p["kpts"]])
        i += 1
    cap.release()
    return frames, src_fps / step


def extract(args) -> None:  # pragma: no cover - needs GPU/video
    from ultralytics import YOLO
    rows = [r for r in read_manifest(Path(args.manifest)) if r["status"] == "present"]
    refiner = None
    if args.wholebody:
        from brothereye.wholebody import WholeBodyRefiner
        refiner = WholeBodyRefiner.load()
        if refiner is None:
            raise SystemExit("--wholebody needs rtmlib and onnxruntime-gpu")
    X, y, vids = [], [], []
    length, stride = round(args.window * args.fps), max(1, round(args.stride * args.fps))
    for r in rows:
        model = YOLO(args.pose_model)                      # fresh tracker per video
        t0 = time.perf_counter()
        frames, fps = _read_people(Path(args.data) / r["video"], model, args.fps, refiner)
        hands = follow_main_person(frames, field=2) if refiner is not None else None
        feats, masks = video_features(follow_main_person(frames), fps, hands)
        wins = make_windows(feats, masks, length, stride)
        print(f"{r['video']:<90} {len(frames):5d} frames -> {len(wins):4d} windows "
              f"({time.perf_counter() - t0:.0f}s)", flush=True)
        X += wins
        y += [r["action"]] * len(wins)
        vids += [r["video"]] * len(wins)
    np.savez_compressed(args.cache, X=np.array(X), y=np.array(y), video=np.array(vids),
                        fps=args.fps, window=args.window,
                        feature_names=np.array(feature_names(refiner is not None)),
                        pose="yolov8n-pose+rtmw-m" if refiner is not None else "yolov8n-pose")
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


def load_model(path: str | Path):  # pragma: no cover - needs torch
    """Rebuild a model saved by ``train --save-dir``; returns (model in eval mode, metadata)."""
    import torch
    meta = torch.load(path, map_location="cpu", weights_only=False)
    model = build_model(meta["kind"], meta["n_in"], len(meta["classes"]))
    model.load_state_dict(meta["state_dict"])
    model.eval()
    return model, {k: v for k, v in meta.items() if k != "state_dict"}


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
    names = [str(n) for n in d["feature_names"]] if "feature_names" in d else feature_names(False)
    pose = str(d["pose"]) if "pose" in d else "yolov8n-pose"
    rows = [r for r in read_manifest(Path(args.manifest)) if r["status"] == "present"]
    split = split_by_group(rows, args.test_fraction, seed=args.seed)
    tr, te = split_windows(vids, split)
    if args.final:                    # deployable model: every recording, nothing held out
        tr, te = np.ones(len(vids), bool), np.zeros(len(vids), bool)
    classes = sorted(str(c) for c in set(y))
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
              "window_s": float(d["window"]), "fps": float(d["fps"]), "pose": pose,
              "augment_copies": args.augment, "models": {}}
    rng = np.random.default_rng(args.seed)
    Xa = augment_windows(X[tr], names, args.augment, rng)
    X_train = torch.tensor(np.concatenate([X[tr], Xa]), device=dev)
    y_train = np.concatenate([yi[tr], np.repeat(yi[tr], args.augment)])
    report["train_windows_with_augmentation"] = len(y_train)
    Xt = torch.tensor(X, device=dev)
    for kind in ("gru", "tcn"):
        model = build_model(kind, X.shape[2], len(classes)).to(dev)
        opt = torch.optim.Adam(model.parameters(), lr=1e-3, weight_decay=1e-4)
        lossf = nn.CrossEntropyLoss(weight=weight)
        tr_idx = np.arange(len(y_train))
        for _ in range(args.epochs):
            model.train()
            rng.shuffle(tr_idx)
            for b in range(0, len(tr_idx), 64):
                j = tr_idx[b:b + 64]
                if len(j) < 2:                       # BatchNorm needs 2+ samples
                    continue
                opt.zero_grad()
                loss = lossf(model(X_train[j]), torch.tensor(y_train[j], device=dev))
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
        if args.save_dir:
            out = Path(args.save_dir)
            out.mkdir(parents=True, exist_ok=True)
            torch.save({"kind": kind, "state_dict": {k: v.cpu() for k, v in model.state_dict().items()},
                        "classes": classes, "n_in": int(X.shape[2]), "feature_names": names,
                        "window_s": float(d["window"]), "fps": float(d["fps"]), "pose": pose,
                        "trained_on": "all recordings (--final); see report for held-out results"
                        if args.final else f"train split, seed {args.seed}, test_fraction {args.test_fraction}",
                        "augment_copies": args.augment,
                        "test_metrics": {k: m[k] for k in ("accuracy", "balanced_accuracy", "macro_f1")}},
                       out / f"{kind}.pt")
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
    ap.add_argument("--wholebody", action="store_true", help="extract: add RTMW hand keypoints (rtmlib)")
    ap.add_argument("--augment", type=int, default=0, help="train: derived copies per training window")
    ap.add_argument("--save-dir", default="", help="train: save gru.pt / tcn.pt here")
    ap.add_argument("--final", action="store_true",
                    help="train: use every recording (no test split) - evaluate with seeds first")
    args = ap.parse_args(argv)
    (extract if args.cmd == "extract" else train)(args)


if __name__ == "__main__":  # pragma: no cover
    main()
