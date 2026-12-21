from unittest import mock

import numpy as np

from brothereye import wholebody as wb
from brothereye.wholebody import WholeBodyRefiner, draw_hands


def _model(calls):
    def run(frame, boxes):
        calls.append(boxes)
        n = len(boxes)
        xy = np.tile(np.arange(133, dtype=float)[:, None], (n, 1, 2)).reshape(n, 133, 2)
        sc = np.full((n, 133), 0.9)
        sc[:, 9] = 0.1                       # left wrist missed by RTMW
        sc[:, 112:133] = 0.1                 # right hand not found
        return xy, sc
    return run


def _person(pid, box, kpts=None):
    return {"id": pid, "bbox": box, "kpts": kpts}


def test_refines_largest_people_in_zone_and_keeps_yolo_points_it_misses():
    calls = []
    yolo = [None] * 17
    yolo[9] = (5.0, 6.0)
    people = [_person(1, (10, 10, 30, 30), yolo), _person(2, (0, 0, 80, 80)),
              _person(3, (10, 10, 20, 20)), _person(-1, (0, 0, 90, 90)), _person(4, (500, 500, 600, 600))]
    n = WholeBodyRefiner(_model(calls), max_people=2).refine(np.zeros((10, 10, 3)), people, (0, 0, 200, 200))
    assert n == 2
    assert calls == [[[0, 0, 80, 80], [10, 10, 30, 30]]]      # largest first; untracked / outside skipped
    p1 = people[0]
    assert p1["kpts"][0] == (0.0, 0.0) and p1["kpts"][9] == (5.0, 6.0)
    assert p1["hands"]["left"][0] == (91.0, 91.0) and p1["hands"]["right"] == [None] * 21
    assert people[1]["kpts"][9] is None                        # no YOLO point to fall back on
    assert "hands" not in people[2] and "hands" not in people[4]


def test_nobody_in_zone_and_model_failure_leave_people_unchanged(caplog):
    calls = []
    r = WholeBodyRefiner(_model(calls))
    assert r.refine(None, [_person(1, (500, 500, 510, 510))], (0, 0, 100, 100)) == 0 and calls == []
    bad = WholeBodyRefiner(mock.Mock(side_effect=RuntimeError("onnx")))
    people = [_person(1, (10, 10, 20, 20), [(1.0, 1.0)] * 17)]
    assert bad.refine(None, people, (0, 0, 100, 100)) == 0
    assert bad.refine(None, people, (0, 0, 100, 100)) == 0
    assert people[0]["kpts"] == [(1.0, 1.0)] * 17 and "hands" not in people[0]
    assert sum("Whole-body pose failed" in m for m in caplog.messages) == 1   # logged once


def test_load_without_rtmlib_returns_none(monkeypatch):
    monkeypatch.setitem(__import__("sys").modules, "onnxruntime", None)
    assert WholeBodyRefiner.load() is None


def test_draw_hands():
    img = np.zeros((50, 50, 3), np.uint8)
    pts = [(float(i), float(i)) for i in range(21)]
    draw_hands(img, {"left": pts, "right": [None] * 21})
    draw_hands(img, None)
    assert img.any()
    assert len(wb.HAND_EDGES) == 20
