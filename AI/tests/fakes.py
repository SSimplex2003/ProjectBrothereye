"""Stand-ins for torch / ultralytics results: just enough of their shape."""
import numpy as np


class T:
    """A tensor-like wrapper: .cpu().numpy(), .item(), indexing and len()."""

    def __init__(self, arr):
        self.arr = np.asarray(arr)

    def cpu(self):
        return self

    def numpy(self):
        return self.arr

    def item(self):
        return self.arr.item()

    def __getitem__(self, i):
        return T(self.arr[i])

    def __len__(self):
        return len(self.arr)


class Boxes:
    def __init__(self, xyxy, ids=None):
        self.xyxy = T(np.array(xyxy, dtype=float).reshape(-1, 4))
        self.id = T(np.array(ids)) if ids is not None else None

    def __len__(self):
        return len(self.xyxy)


class Keypoints:
    def __init__(self, xy, conf):
        self.xy = T(np.array(xy, dtype=float))
        self.conf = T(np.array(conf, dtype=float)) if conf is not None else None


class Masks:
    def __init__(self, data):
        self.data = T(np.array(data, dtype=float))


class Probs:
    def __init__(self, top1, conf):
        self.top1 = top1
        self.top1conf = conf


class Result:
    def __init__(self, boxes=None, keypoints=None, masks=None, probs=None, names=None):
        self.boxes = boxes
        self.keypoints = keypoints
        self.masks = masks
        self.probs = probs
        self.names = names or {}


def person(x1, y1, x2, y2, *, wrist=None, conf=0.9):
    """17 COCO keypoints for an upright person in the box; optional wrist override."""
    w, h = x2 - x1, y2 - y1
    cx = (x1 + x2) / 2
    pts = np.zeros((17, 2))
    pts[0] = (cx, y1 + 0.08 * h)                       # nose
    pts[5], pts[6] = (cx - 0.2 * w, y1 + 0.2 * h), (cx + 0.2 * w, y1 + 0.2 * h)
    pts[7], pts[8] = (cx - 0.25 * w, y1 + 0.35 * h), (cx + 0.25 * w, y1 + 0.35 * h)
    pts[9], pts[10] = (cx - 0.2 * w, y1 + 0.5 * h), (cx + 0.2 * w, y1 + 0.5 * h)
    pts[11], pts[12] = (cx - 0.15 * w, y1 + 0.55 * h), (cx + 0.15 * w, y1 + 0.55 * h)
    pts[13], pts[14] = (cx - 0.15 * w, y1 + 0.75 * h), (cx + 0.15 * w, y1 + 0.75 * h)
    pts[15], pts[16] = (cx - 0.15 * w, y1 + 0.95 * h), (cx + 0.15 * w, y1 + 0.95 * h)
    if wrist is not None:
        pts[9] = wrist
    return pts, np.full(17, conf)


class FakeYOLO:
    """ultralytics.YOLO stand-in. Behaviour is set per instance by the tests."""

    instances = []

    def __init__(self, path=""):
        self.path = str(path)
        self.device = None
        self.names = {0: "screwing", 1: "idle"}
        self.track_results = None      # callable(frame) -> list[Result]
        self.predict_results = None    # callable(frame) -> list[Result]
        self.trained = None
        FakeYOLO.instances.append(self)

    def to(self, device):
        self.device = device
        return self

    def track(self, frame, **kw):
        return self.track_results(frame) if self.track_results else [Result()]

    def predict(self, frame, **kw):
        if self.predict_results:
            return self.predict_results(frame)
        if isinstance(frame, list):
            return [Result(probs=Probs(0, 0.9), names=self.names) for _ in frame]
        return [Result(probs=Probs(0, 0.9), names=self.names)]

    def train(self, **kw):
        self.trained = kw
