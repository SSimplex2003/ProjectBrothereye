import numpy as np
import pytest

from brothereye import detection as d
from fakes import Boxes, Keypoints, Probs, Result, person


def test_clamp_and_iou():
    assert d.clamp(5, 0, 3) == 3 and d.clamp(-1, 0, 3) == 0
    assert d.bbox_iou((0, 0, 10, 10), (0, 0, 10, 10)) == 1.0
    assert d.bbox_iou((0, 0, 10, 10), (20, 20, 30, 30)) == 0.0
    assert d.bbox_iou((0, 0, 10, 10), (5, 0, 15, 10)) == pytest.approx(50 / 150)
    assert d.bbox_iou((0, 0, 0, 0), (0, 0, 0, 0)) == 0.0


def test_movement_speed():
    cache = {}
    assert d.movement_speed("a", 0, 0, 0.0, cache) == 0.0
    assert d.movement_speed("a", 3, 4, 1.0, cache) == pytest.approx(5.0)


def _kpts(pts, conf):
    return [tuple(p) if c >= 0.35 else None for p, c in zip(pts, conf)]


def test_pose_heuristics():
    pts, conf = person(100, 100, 200, 400)
    k = _kpts(pts, conf)
    assert d.head_direction(k) == "Forward"
    k2 = list(k); k2[0] = (k[0][0] + 50, k[0][1])
    assert d.head_direction(k2) == "Right"
    k2[0] = (k[0][0] - 50, k[0][1])
    assert d.head_direction(k2) == "Left"
    assert d.head_direction(None) == "Unknown"

    assert d.hands_height(k) == "HandsMid"
    up = list(k); up[9] = up[10] = (150, 50)
    assert d.hands_height(up) == "HandsUp"
    low = list(k); low[9] = low[10] = (150, 390)
    assert d.hands_height(low) == "HandsLow"
    nw = list(k); nw[9] = nw[10] = None
    assert d.hands_height(nw) == "NoWrist"
    assert d.hands_height(None) == "Unknown"

    st = list(k); st[15] = st[16] = (150, k[13][1] + 100)
    assert d.posture(st) == "Standing"
    sit = list(k); sit[13] = sit[14] = (150, k[11][1] + 10)
    assert d.posture(sit) == "SittingOrCrouch"
    lean = list(k); lean[15] = lean[16] = (150, k[13][1] + 30)
    assert d.posture(lean) == "Leaning"
    nk = list(k); nk[13] = nk[14] = None
    assert d.posture(nk) == "Unknown"
    assert d.posture(None) == "Unknown"


def test_fallback_label():
    assert d.fallback_label("Forward", "HandsMid", "Standing", 100, True) == "moving"
    assert d.fallback_label("Forward", "HandsMid", "Standing", 0, False) == "break"
    assert d.fallback_label("Forward", "HandsMid", "Leaning", 0, True) == "working"
    assert d.fallback_label("Left", "HandsUp", "Standing", 0, True) == "working"
    assert d.fallback_label("Forward", "HandsUp", "Standing", 0, True) == "working"


def test_extract_people():
    assert d.extract_people(Result(boxes=None)) == []
    assert d.extract_people(Result(boxes=Boxes([]))) == []
    pts, conf = person(0, 0, 100, 300)
    conf[3] = 0.1
    r = Result(boxes=Boxes([[0, 0, 100, 300]], ids=[7]), keypoints=Keypoints([pts], [conf]))
    [p] = d.extract_people(r)
    assert p["id"] == 7 and p["bbox"] == (0, 0, 100, 300)
    assert p["kpts"][3] is None and p["kpts"][0] is not None
    [p] = d.extract_people(Result(boxes=Boxes([[0, 0, 10, 10]])))
    assert p["id"] == -1 and p["kpts"] is None


def test_drawing_and_blur():
    img = np.full((60, 60, 3), 200, np.uint8)
    img[20:40, 20:40] = 0
    pts, conf = person(10, 10, 50, 55)
    d.draw_skeleton(img, _kpts(pts, conf))
    d.draw_skeleton(img, None)
    mask = np.zeros((60, 60), bool); mask[20:40, 20:40] = True
    fm = d.feather_mask(mask, k=8)
    assert fm.dtype == bool and fm[30, 30]
    before = img.copy()
    d.blur_by_mask(img, mask, k=10)
    assert not np.array_equal(before, img)
    before = img.copy()
    d.blur_box(img, 5, 5, 55, 55)
    assert not np.array_equal(before, img)
    same = img.copy()
    d.blur_box(img, 30, 30, 10, 10)
    assert np.array_equal(same, img)


def test_wrist_tracker_features():
    t = d.WristMotionTracker()
    assert t.update(None)["n"] == 0
    for i in range(20):
        f = t.update([None] * 9 + [(100 + (5 if i % 2 else -5), 100 + (3 if i % 2 else -3)), None])
    assert f["n"] == 20 and f["reversal"] > 0.9 and f["speed"] > 5 and f["arc"] > 1
    r = d.WristMotionTracker()
    for i in range(20):
        f = r.update([None] * 10 + [(i * 2.0, 0.0)])
    assert f["reversal"] == 0.0
    s = d.WristMotionTracker()
    assert s.update([(0, 0)] * 11)["n"] == 1   # fewer than MIN_FRAMES: base features


def test_screwing_classify_and_fuse():
    s = d.ScrewingDetector()
    base = {"n": 20, "speed": 5.0, "reversal": 0.5, "compactness": 10.0, "arc": 3.0}
    assert s.classify({**base, "n": 3}) == ("working", 0.50)
    assert s.classify({**base, "speed": 0.5})[0] == "idle"
    assert s.classify({**base, "speed": 25})[0] == "moving"
    label, conf = s.classify(base)
    assert label == "screwing" and 0.5 < conf <= 0.92
    assert s.classify({**base, "reversal": 0.2, "compactness": 45}) == ("screwing", 0.55)
    assert s.classify({**base, "reversal": 0.05}) == ("working", 0.58)

    assert s.fuse("idle", 0.7, None, None) == ("idle", 0.7)
    assert s.fuse("screwing", 0.8, "screwing", 0.9)[0] == "screwing"
    assert s.fuse("idle", 0.7, "working", 0.85) == ("working", 0.85)
    assert s.fuse("idle", 0.9, "working", 0.5) == ("idle", 0.9)
    assert s.fuse("idle", 0.5, "working", 0.7)[0] == "working"
    assert s.fuse("idle", 0.7, "working", 0.5)[0] == "idle"


@pytest.mark.parametrize("cls", [d.ToolClassifier, d.ActionFrameClassifier])
def test_classifiers(cls):
    from fakes import FakeYOLO
    m = FakeYOLO()
    c = cls(m, device="cpu")
    crop = np.zeros((50, 40, 3), np.uint8)
    assert c.predict(crop) == ("screwing", 0.9)
    m.predict_results = lambda f: [Result(probs=None)]
    assert c.predict(crop) == ("unknown", 0.0)
    m.predict_results = lambda f: []
    assert c.predict(crop) == ("unknown", 0.0)
