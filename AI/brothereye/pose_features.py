"""Skeleton features for temporal action recognition.

Turns per-frame keypoints of one tracked person into a fixed-length feature
vector that a sequence model (GRU / TCN, see AI/training/temporal_model.py) can
consume:

* One-Euro smoothing per keypoint: removes jitter with little added latency
  (fast movements raise the cut-off frequency).
* Missing landmarks stay missing: they are NaN in the values and 0 in a mask,
  never silently zero-filled. The model sees the mask.
* Position / size normalisation: centred on the hips (shoulders as fallback),
  scaled by torso length (shoulder width as fallback), so operator height and
  camera distance do not change the features.
* Joint angles (elbows, shoulders), wrist velocities in torso-lengths per
  second, wrist-to-wrist distance, and wrist-to-tool distance when a tool box is
  known. The current tool classifier labels a hand crop and gives no box, so
  today the tool enters as label + confidence; ``tool_box`` is there for an
  object detector later.

The keypoint layout is a parameter (``KeypointLayout``): today COCO-17 from
YOLOv8-pose, later a 133-point whole-body layout (COCO-WholeBody: body 0-16,
feet 17-22, face 23-90, left hand 91-111, right hand 112-132) can be plugged in
through ``PoseBackend`` without changing the feature code.
"""
from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Protocol

import numpy as np


@dataclass(frozen=True)
class KeypointLayout:
    name: str
    num_keypoints: int
    left_shoulder: int
    right_shoulder: int
    left_elbow: int
    right_elbow: int
    left_wrist: int
    right_wrist: int
    left_hip: int
    right_hip: int
    # Finger keypoints per hand (21 each in COCO-WholeBody); empty for body-only layouts.
    left_hand: tuple[int, ...] = ()
    right_hand: tuple[int, ...] = ()


COCO17 = KeypointLayout("coco17", 17, 5, 6, 7, 8, 9, 10, 11, 12)
COCO_WHOLEBODY = KeypointLayout("coco_wholebody133", 133, 5, 6, 7, 8, 9, 10, 11, 12,
                                tuple(range(91, 112)), tuple(range(112, 133)))


@dataclass
class PoseFrame:
    """One person in one frame: xy is (K, 2) with NaN where a landmark is missing."""
    ts: float
    xy: np.ndarray
    conf: np.ndarray


class PoseBackend(Protocol):
    """What a pose model must provide to feed these features (YOLOv8-pose today)."""
    layout: KeypointLayout

    def people(self, frame: np.ndarray, ts: float) -> list[tuple[int, PoseFrame]]:
        """(track id, pose) for every person in the frame."""
        ...


def from_kpts(ts: float, kpts: Sequence | None, layout: KeypointLayout = COCO17,
              conf: Sequence[float] | None = None) -> PoseFrame:
    """Build a PoseFrame from ``detection.extract_people`` keypoints ((x, y) or None)."""
    k = layout.num_keypoints
    xy = np.full((k, 2), np.nan)
    c = np.zeros(k)
    for i, p in enumerate((kpts or [])[:k]):
        if p is not None:
            xy[i] = (float(p[0]), float(p[1]))
            c[i] = float(conf[i]) if conf is not None else 1.0
    return PoseFrame(ts, xy, c)


class WholeBodyBackend:
    """133-keypoint whole-body pose (body, feet, face, 2 x 21 hand points).

    ``model`` is any callable frame -> (keypoints (N, 133, 2), scores (N, 133)),
    e.g. ``rtmlib.Wholebody`` (RTMW, ONNX Runtime). Points scoring below
    ``min_conf`` are treated as missing. There is no tracker: people are returned
    largest first, numbered by that order, so id 0 is the most prominent person.
    """

    layout = COCO_WHOLEBODY

    def __init__(self, model, min_conf: float = 0.3):
        self.model, self.min_conf = model, min_conf

    def people(self, frame: np.ndarray, ts: float) -> list[tuple[int, PoseFrame]]:
        kpts, scores = self.model(frame)
        kpts, scores = np.asarray(kpts, float), np.asarray(scores, float)
        if kpts.size == 0:
            return []
        out = []
        for xy, sc in zip(kpts.reshape(-1, 133, 2), scores.reshape(-1, 133)):
            seen = sc >= self.min_conf
            if not seen.any():
                continue
            pts = xy[seen]
            area = float(np.ptp(pts[:, 0]) * np.ptp(pts[:, 1]))
            out.append((area, PoseFrame(ts, np.where(seen[:, None], xy, np.nan), np.where(seen, sc, 0.0))))
        out.sort(key=lambda t: -t[0])
        return [(i, pose) for i, (_, pose) in enumerate(out)]


def hand_visible(pose: PoseFrame, layout: KeypointLayout, side: str, min_points: int = 11) -> bool:
    """True when at least ``min_points`` of the hand's points were found (half of 21 by default)."""
    idx = layout.left_hand if side == "left" else layout.right_hand
    return bool(idx) and int(np.sum(~np.isnan(pose.xy[list(idx), 0]))) >= min_points


class OneEuroFilter:
    """Vectorised One-Euro filter (Casiez et al. 2012) with missing-value resets.

    A value that disappears restarts its filter when it comes back, so a hand that
    was hidden is not dragged in from where it was seen last.
    """

    def __init__(self, min_cutoff: float = 1.0, beta: float = 0.05, d_cutoff: float = 1.0):
        self.min_cutoff, self.beta, self.d_cutoff = min_cutoff, beta, d_cutoff
        self._x: np.ndarray | None = None
        self._dx: np.ndarray | None = None
        self._t: float | None = None

    @staticmethod
    def _alpha(cutoff: np.ndarray | float, dt: float) -> np.ndarray:
        tau = 1.0 / (2 * math.pi * np.asarray(cutoff, dtype=float))
        return 1.0 / (1.0 + tau / dt)

    def __call__(self, t: float, x: np.ndarray) -> np.ndarray:
        x = np.asarray(x, dtype=float)
        if self._x is None or self._t is None or t <= self._t:
            self._x, self._dx, self._t = x.copy(), np.zeros_like(x), t
            return x.copy()
        assert self._dx is not None
        dt = t - self._t
        fresh = np.isnan(self._x) & ~np.isnan(x)            # reappeared: restart
        dx = np.where(np.isnan(x) | np.isnan(self._x), 0.0, (x - self._x) / dt)
        a_d = self._alpha(self.d_cutoff, dt)
        dx_hat = a_d * dx + (1 - a_d) * self._dx
        a = self._alpha(self.min_cutoff + self.beta * np.abs(dx_hat), dt)
        x_hat = a * x + (1 - a) * self._x
        x_hat = np.where(fresh, x, x_hat)
        x_hat = np.where(np.isnan(x), np.nan, x_hat)         # missing stays missing
        self._x, self._dx, self._t = x_hat, np.where(fresh, 0.0, dx_hat), t
        return x_hat.copy()


def _mid(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    if np.isnan(a).any():
        return b
    if np.isnan(b).any():
        return a
    return (a + b) / 2


def normalise(xy: np.ndarray, layout: KeypointLayout) -> tuple[np.ndarray, float] | None:
    """Centre and scale the skeleton so body size and camera distance drop out.

    Centre: hips, else shoulders, else the wrists (close-up hand footage).
    Scale: torso length, else shoulder width x 1.6, else forearm length x 2
    (approximate adult proportions). Returns (normalised xy, scale in pixels) or
    None if no part of the body gives a usable reference.
    """
    sh = _mid(xy[layout.left_shoulder], xy[layout.right_shoulder])
    hp = _mid(xy[layout.left_hip], xy[layout.right_hip])
    wr = _mid(xy[layout.left_wrist], xy[layout.right_wrist])
    centre = hp if not np.isnan(hp).any() else sh if not np.isnan(sh).any() else wr
    if np.isnan(centre).any():
        return None
    scale = float(np.linalg.norm(sh - hp)) if not (np.isnan(sh).any() or np.isnan(hp).any()) else 0.0
    if scale < 1e-6:
        width = xy[layout.left_shoulder] - xy[layout.right_shoulder]
        scale = float(np.linalg.norm(width)) * 1.6 if not np.isnan(width).any() else 0.0
    if scale < 1e-6:
        arms = [np.linalg.norm(xy[e] - xy[w]) for e, w in ((layout.left_elbow, layout.left_wrist),
                                                           (layout.right_elbow, layout.right_wrist))
                if not (np.isnan(xy[e]).any() or np.isnan(xy[w]).any())]
        scale = float(max(arms)) * 2.0 if arms else 0.0
    if scale < 1e-6:
        return None
    return (xy - centre) / scale, scale


def joint_angle(a: np.ndarray, b: np.ndarray, c: np.ndarray) -> float:
    """Angle at b (radians) between b->a and b->c; NaN if any point is missing."""
    if np.isnan(a).any() or np.isnan(b).any() or np.isnan(c).any():
        return float("nan")
    v1, v2 = a - b, c - b
    n = float(np.linalg.norm(v1) * np.linalg.norm(v2))
    if n < 1e-9:
        return float("nan")
    return float(math.acos(max(-1.0, min(1.0, float(np.dot(v1, v2)) / n))))


def _box_distance(p: np.ndarray, box: tuple[float, float, float, float]) -> float:
    """Distance from a point to a box (0 inside)."""
    x1, y1, x2, y2 = box
    dx = max(x1 - p[0], 0.0, p[0] - x2)
    dy = max(y1 - p[1], 0.0, p[1] - y2)
    return float(math.hypot(dx, dy))


@dataclass
class SkeletonFeatureExtractor:
    """Per-track feature state. Call ``update`` once per frame for one person."""
    layout: KeypointLayout = COCO17
    # classes of the existing tool classifier (AI/runs tool_classifier)
    tool_labels: tuple[str, ...] = ("cutting", "measure", "place_part", "screwing")
    min_cutoff: float = 1.0
    beta: float = 0.05
    # Hand features from whole-body pose (21 points per hand): per hand its centre
    # relative to the wrist, finger spread (fingertips to hand root) and whether seen.
    hands: bool = False
    _filter: OneEuroFilter = field(init=False)
    _prev_wrists: tuple[float, np.ndarray] | None = field(init=False, default=None)

    def __post_init__(self) -> None:
        self._filter = OneEuroFilter(self.min_cutoff, self.beta)

    @property
    def feature_names(self) -> list[str]:
        k = self.layout.num_keypoints
        names = [f"kp{i}_{a}" for i in range(k) for a in ("x", "y")]
        names += ["angle_l_elbow", "angle_r_elbow", "angle_l_shoulder", "angle_r_shoulder",
                  "vel_l_wrist", "vel_r_wrist", "dist_wrists", "dist_tool", "tool_conf"]
        names += [f"tool_{t}" for t in self.tool_labels]
        if self.hands:
            names += [f"hand_{s}_{f}" for s in ("l", "r") for f in ("dx", "dy", "spread", "seen")]
        return names

    @property
    def size(self) -> int:
        return len(self.feature_names)

    def update(self, pose: PoseFrame, tool_label: str | None = None, tool_conf: float = 0.0,
               tool_box: tuple[float, float, float, float] | None = None,
               hands: dict | None = None) -> tuple[np.ndarray, np.ndarray]:
        """Returns (features, mask): features have NaN where unknown, mask is 1 where known.

        ``hands``: {"left": 21 points, "right": 21 points} ((x, y) or None), as added
        by ``brothereye.wholebody``; only used when the extractor has ``hands=True``.
        """
        L = self.layout
        smooth = self._filter(pose.ts, pose.xy.reshape(-1)).reshape(-1, 2)
        feats = np.full(self.size, np.nan)
        norm = normalise(smooth, L)
        k2 = L.num_keypoints * 2
        if norm is not None:
            nxy, scale = norm
            feats[:k2] = nxy.reshape(-1)
            feats[k2 + 0] = joint_angle(smooth[L.left_shoulder], smooth[L.left_elbow], smooth[L.left_wrist])
            feats[k2 + 1] = joint_angle(smooth[L.right_shoulder], smooth[L.right_elbow], smooth[L.right_wrist])
            feats[k2 + 2] = joint_angle(smooth[L.left_hip], smooth[L.left_shoulder], smooth[L.left_elbow])
            feats[k2 + 3] = joint_angle(smooth[L.right_hip], smooth[L.right_shoulder], smooth[L.right_elbow])
            wrists = np.stack([nxy[L.left_wrist], nxy[L.right_wrist]])
            if self._prev_wrists is not None and pose.ts > self._prev_wrists[0]:
                dt = pose.ts - self._prev_wrists[0]
                feats[k2 + 4:k2 + 6] = np.linalg.norm(wrists - self._prev_wrists[1], axis=1) / dt
            self._prev_wrists = (pose.ts, wrists)
            feats[k2 + 6] = float(np.linalg.norm(wrists[0] - wrists[1]))
            if tool_box is not None:
                d = [_box_distance(smooth[i], tool_box) / scale
                     for i in (L.left_wrist, L.right_wrist) if not np.isnan(smooth[i]).any()]
                if d:
                    feats[k2 + 7] = min(d)
        else:
            self._prev_wrists = None
        feats[k2 + 8] = float(tool_conf) if tool_label else 0.0
        n_tools = len(self.tool_labels)
        onehot = feats[k2 + 9:k2 + 9 + n_tools]
        onehot[:] = 0.0
        if tool_label in self.tool_labels:
            onehot[self.tool_labels.index(tool_label)] = 1.0
        if self.hands:
            self._hand_features(feats[k2 + 9 + n_tools:], smooth, norm, hands or {})
        mask = (~np.isnan(feats)).astype(np.float32)
        return feats, mask

    def _hand_features(self, out: np.ndarray, smooth: np.ndarray,
                       norm: tuple[np.ndarray, float] | None, hands: dict) -> None:
        L = self.layout
        for j, (side, wrist) in enumerate((("left", L.left_wrist), ("right", L.right_wrist))):
            o = out[4 * j:4 * j + 4]
            pts = hands.get(side) or []
            xy = np.array([p if p is not None else (np.nan, np.nan) for p in pts], float).reshape(-1, 2)
            seen = int(np.sum(~np.isnan(xy[:, 0]))) if len(xy) else 0
            o[3] = 1.0 if seen >= 11 else 0.0
            if seen < 11 or norm is None or np.isnan(smooth[wrist]).any():
                continue                                   # dx, dy, spread stay unknown
            scale = norm[1]
            centre = np.nanmean(xy, axis=0)
            o[0], o[1] = (centre - smooth[wrist]) / scale
            if len(xy) == 21 and not np.isnan(xy[0]).any():
                tips = xy[[4, 8, 12, 16, 20]]
                d = np.linalg.norm(tips - xy[0], axis=1)
                if not np.isnan(d).all():
                    o[2] = float(np.nanmean(d)) / scale
