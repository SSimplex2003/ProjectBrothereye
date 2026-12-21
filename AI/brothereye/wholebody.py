"""Whole-body pose (RTMW, 133 keypoints incl. 2 x 21 hand points) for live inference.

YOLOv8-pose still finds and tracks people: its track ids drive operator attribution
and RTMW has no tracker. For the people inside the workstation zone (the largest
first, at most ``cfg.WHOLEBODY_MAX_PEOPLE``) RTMW is run on their box only, without
its own detector, and

* replaces each body keypoint (COCO-WholeBody points 0-16 are the COCO-17 body) that
  it finds with score >= ``cfg.POSE_CONF``; YOLO's point is kept where RTMW misses;
* adds ``person["hands"] = {"left": [...21], "right": [...21]}`` ((x, y) or None).

Measured on the RTX 2060: ~21 ms per person. If rtmlib / onnxruntime are missing or
the model cannot load, live inference runs on YOLO keypoints only (logged once).
Licence: rtmlib and RTMPose code are Apache-2.0; the RTMW weights were trained partly
on research-only datasets - see docs/ai/phase2-progress.md before commercial use.
"""

from __future__ import annotations

import logging
import os
from collections.abc import Callable

import numpy as np

from . import config as cfg

log = logging.getLogger(__name__)

LEFT_HAND = range(91, 112)
RIGHT_HAND = range(112, 133)

# model(frame, bboxes) -> (keypoints (N, 133, 2), scores (N, 133))
PoseModel = Callable[[np.ndarray, list], tuple]


def _in_zone(bbox, zone) -> bool:
    x1, y1, x2, y2 = bbox
    zx, zy, zw, zh = zone
    cx, cy = (x1 + x2) / 2.0, (y1 + y2) / 2.0
    return zx < cx < zx + zw and zy < cy < zy + zh


def _points(xy: np.ndarray, sc: np.ndarray, idx, min_conf: float) -> list:
    return [(float(xy[i][0]), float(xy[i][1])) if float(sc[i]) >= min_conf else None for i in idx]


class WholeBodyRefiner:
    def __init__(self, model: PoseModel, max_people: int = 2, min_conf: float = 0.35,
                 name: str = "rtmw"):
        self.model, self.max_people, self.min_conf, self.name = model, max_people, min_conf, name
        self._failed_once = False

    @classmethod
    def load(cls) -> WholeBodyRefiner | None:  # pragma: no cover - needs rtmlib/GPU
        try:
            import onnxruntime as ort
            try:  # CUDA 12 / cuDNN 9 DLLs ship with the torch wheel
                import torch
                ort.preload_dlls(directory=os.path.join(os.path.dirname(str(torch.__file__)), "lib"))
            except Exception as e:  # noqa: BLE001 - optional; onnxruntime may find CUDA itself
                log.debug("CUDA DLLs not preloaded from torch: %s", e)
            from rtmlib import RTMPose
            device = "cuda" if cfg.DEVICE == "cuda" and "CUDAExecutionProvider" in ort.get_available_providers() else "cpu"
            model = RTMPose(onnx_model=cfg.WHOLEBODY_MODEL, model_input_size=(192, 256),
                            backend="onnxruntime", device=device)
            log.info("Whole-body pose: %s on %s", os.path.basename(cfg.WHOLEBODY_MODEL), device)
            return cls(lambda frame, boxes: model(frame, bboxes=boxes),
                       cfg.WHOLEBODY_MAX_PEOPLE, cfg.POSE_CONF, "rtmw-m")
        except Exception as e:  # noqa: BLE001 - any failure falls back to YOLO keypoints
            log.warning("Whole-body pose unavailable (%s); using YOLO keypoints only", e)
            return None

    def refine(self, frame: np.ndarray, people: list[dict], zone: tuple) -> int:
        """Add RTMW keypoints to the people in ``zone``; returns how many were refined."""
        chosen = [p for p in people if p["id"] >= 0 and _in_zone(p["bbox"], zone)]
        chosen.sort(key=lambda p: -(p["bbox"][2] - p["bbox"][0]) * (p["bbox"][3] - p["bbox"][1]))
        chosen = chosen[: self.max_people]
        if not chosen:
            return 0
        try:
            kpts, scores = self.model(frame, [list(p["bbox"]) for p in chosen])
        except Exception as e:  # noqa: BLE001 - live inference must never stop on it
            if not self._failed_once:
                log.warning("Whole-body pose failed (%s); keeping YOLO keypoints", e)
                self._failed_once = True
            return 0
        kpts, scores = np.asarray(kpts, float), np.asarray(scores, float)
        for person, xy, sc in zip(chosen, kpts, scores):
            body = _points(xy, sc, range(17), self.min_conf)
            old = person.get("kpts") or [None] * 17
            person["kpts"] = [b if b is not None else o for b, o in zip(body, old)]
            person["hands"] = {"left": _points(xy, sc, LEFT_HAND, self.min_conf),
                               "right": _points(xy, sc, RIGHT_HAND, self.min_conf)}
        return len(chosen)


# Finger chains from the wrist-side hand root (index 0 of the 21 points).
HAND_EDGES = [(0, 1), (1, 2), (2, 3), (3, 4), (0, 5), (5, 6), (6, 7), (7, 8), (0, 9), (9, 10),
              (10, 11), (11, 12), (0, 13), (13, 14), (14, 15), (15, 16), (0, 17), (17, 18),
              (18, 19), (19, 20)]


def draw_hands(img, hands: dict | None) -> None:
    import cv2
    for pts in (hands or {}).values():
        for a, b in HAND_EDGES:
            pa, pb = pts[a], pts[b]
            if pa and pb:
                cv2.line(img, (int(pa[0]), int(pa[1])), (int(pb[0]), int(pb[1])), (0, 200, 255), 1)
