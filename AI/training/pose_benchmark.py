"""Compare pose models on the dataset videos: speed and what each one finds.

Every *present* manifest video is sampled at ``--fps`` (frames wider than 960 px are
scaled down, as in live inference) and given to one backend:

* ``yolo``                 - YOLOv8-pose, 17 body points (needs ultralytics/torch);
* ``rtmw-lightweight``     - RTMW-m + YOLOX-tiny, 133 whole-body points (rtmlib);
* ``rtmw-balanced``        - RTMW-l + YOLOX-m, 133 whole-body points (rtmlib).

Per frame, for the most prominent person: was a person found, can the body be located
(``normalise`` succeeds), is at least one wrist found, is at least one hand found
(>= 11 of its 21 points; whole-body only). Plus model time per frame (detector and
pose together, first frame excluded as warm-up). The numbers say what a model
*detects*, not whether its points are correct: the dataset has no keypoint labels.

Run each backend in the environment that has it, e.g.::

    .venv\\Scripts\\python.exe AI\\training\\pose_benchmark.py --backend yolo --report yolo.json
    AI\\.venv-pose\\Scripts\\python.exe AI\\training\\pose_benchmark.py --backend rtmw-balanced --report rtmw.json
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from manifest import MANIFEST, read_manifest

from brothereye.pose_features import (
    COCO17,
    KeypointLayout,
    PoseFrame,
    WholeBodyBackend,
    hand_visible,
    normalise,
)

ROOT = Path(__file__).resolve().parents[2]
TORCH_LIB = ROOT / ".venv" / "Lib" / "site-packages" / "torch" / "lib"


def frame_stats(people: list[tuple[int, PoseFrame]], layout: KeypointLayout) -> dict[str, bool]:
    """What was found for the most prominent person (first in the list) in one frame."""
    if not people:
        return {"person": False, "body": False, "wrist": False, "hand": False}
    pose = people[0][1]
    wrist = not (np.isnan(pose.xy[layout.left_wrist]).all() and np.isnan(pose.xy[layout.right_wrist]).all())
    return {
        "person": True,
        "body": normalise(pose.xy, layout) is not None,
        "wrist": wrist,
        "hand": hand_visible(pose, layout, "left") or hand_visible(pose, layout, "right"),
    }


def summarise(stats: list[dict[str, bool]], times_ms: list[float]) -> dict:
    n = len(stats)
    out: dict[str, float | int | None] = {"frames": n}
    for k in ("person", "body", "wrist", "hand"):
        out[f"{k}_found"] = round(sum(s[k] for s in stats) / n, 4) if n else None
    t = times_ms[1:] if len(times_ms) > 1 else times_ms
    out["ms_per_frame_mean"] = round(float(np.mean(t)), 2) if t else None
    out["ms_per_frame_p95"] = round(float(np.percentile(t, 95)), 2) if t else None
    return out


class YoloBackend:  # pragma: no cover - needs ultralytics/GPU
    layout = COCO17

    def __init__(self, weights: str, min_conf: float = 0.3):
        from ultralytics import YOLO
        self.model, self.min_conf = YOLO(weights), min_conf

    def people(self, frame, ts):
        r = self.model(frame, verbose=False, conf=0.35)[0]
        if r.keypoints is None or r.keypoints.conf is None:
            return []
        xy, sc = r.keypoints.xy.cpu().numpy(), r.keypoints.conf.cpu().numpy()
        out = []
        for p, s in zip(xy, sc):
            seen = s >= self.min_conf
            if seen.any():
                pts = p[seen]
                area = float(np.ptp(pts[:, 0]) * np.ptp(pts[:, 1]))
                out.append((area, PoseFrame(ts, np.where(seen[:, None], p, np.nan), np.where(seen, s, 0.0))))
        out.sort(key=lambda t: -t[0])
        return [(i, f) for i, (_, f) in enumerate(out)]


def make_backend(name: str, weights: str):  # pragma: no cover - needs models/GPU
    if name == "yolo":
        return YoloBackend(weights)
    import onnxruntime as ort
    if TORCH_LIB.exists():
        ort.preload_dlls(directory=str(TORCH_LIB))      # CUDA 12 / cuDNN 9 from the torch wheel
    from rtmlib import Wholebody
    device = "cuda" if "CUDAExecutionProvider" in ort.get_available_providers() else "cpu"
    mode = name.split("-", 1)[1]
    return WholeBodyBackend(Wholebody(mode=mode, backend="onnxruntime", device=device))


def run(args) -> None:  # pragma: no cover - needs models/GPU/video
    import cv2
    backend = make_backend(args.backend, args.pose_model)
    rows = [r for r in read_manifest(Path(args.manifest)) if r["status"] == "present"]
    report = {"date": time.strftime("%Y-%m-%d"), "backend": args.backend, "fps": args.fps, "videos": {}}
    all_stats, all_times = [], []
    for r in rows:
        cap = cv2.VideoCapture(str(Path(args.data) / r["video"]))
        src_fps = float(cap.get(cv2.CAP_PROP_FPS) or 25.0)
        step = max(1, round(src_fps / args.fps))
        stats, times, i = [], [], 0
        while True:
            ok, frame = cap.read()
            if not ok:
                break
            if i % step == 0:
                if frame.shape[1] > 960:
                    s = 960 / frame.shape[1]
                    frame = cv2.resize(frame, (960, int(frame.shape[0] * s)))
                t0 = time.perf_counter()
                people = backend.people(frame, i / src_fps)
                times.append((time.perf_counter() - t0) * 1000)
                stats.append(frame_stats(people, backend.layout))
            i += 1
        cap.release()
        report["videos"][r["video"]] = summarise(stats, times)
        all_stats += stats
        all_times += times[1:]
        v = report["videos"][r["video"]]
        print(f"{r['video'][:70]:<70} {v['frames']:4d} fr  body {v['body_found']:.0%}  hand {v['hand_found']:.0%}  {v['ms_per_frame_mean']} ms", flush=True)
    report["total"] = summarise(all_stats, [0.0] + all_times)
    Path(args.report).write_text(json.dumps(report, indent=2), encoding="utf-8")
    print("total", report["total"])


def main(argv: list[str] | None = None) -> None:  # pragma: no cover - CLI
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--backend", choices=["yolo", "rtmw-lightweight", "rtmw-balanced"], required=True)
    ap.add_argument("--data", default=str(ROOT / "actions_dataset"))
    ap.add_argument("--manifest", default=str(MANIFEST))
    ap.add_argument("--pose-model", default=str(ROOT / "yolov8n-pose.pt"))
    ap.add_argument("--fps", type=float, default=10.0)
    ap.add_argument("--report", required=True)
    run(ap.parse_args(argv))


if __name__ == "__main__":  # pragma: no cover
    main()
