import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "training"))

from pose_benchmark import frame_stats, summarise

from brothereye.pose_features import COCO17, COCO_WHOLEBODY, PoseFrame


def _pose(k, seen):
    xy = np.full((k, 2), np.nan)
    for i in seen:
        xy[i] = (10.0 * i, 5.0 * i)
    return PoseFrame(0.0, xy, np.where(np.isnan(xy[:, 0]), 0.0, 0.9))


def test_frame_stats():
    assert frame_stats([], COCO17) == {"person": False, "body": False, "wrist": False, "hand": False}
    body = _pose(17, [5, 6, 9, 11, 12])
    assert frame_stats([(0, body)], COCO17) == {"person": True, "body": True, "wrist": True, "hand": False}
    head = _pose(17, [0, 1, 2])
    assert frame_stats([(0, head)], COCO17) == {"person": True, "body": False, "wrist": False, "hand": False}
    hands = _pose(133, [7, 9, *range(91, 112)])
    assert frame_stats([(0, hands)], COCO_WHOLEBODY) == {"person": True, "body": True, "wrist": True, "hand": True}


def test_summarise_drops_warmup_frame():
    s = [{"person": True, "body": True, "wrist": False, "hand": False}, {"person": False, "body": False, "wrist": False, "hand": False}]
    out = summarise(s, [500.0, 10.0, 20.0])
    assert out["frames"] == 2 and out["person_found"] == 0.5 and out["wrist_found"] == 0.0
    assert out["ms_per_frame_mean"] == 15.0
    assert summarise([], []) == {"frames": 0, "person_found": None, "body_found": None, "wrist_found": None,
                                 "hand_found": None, "ms_per_frame_mean": None, "ms_per_frame_p95": None}
