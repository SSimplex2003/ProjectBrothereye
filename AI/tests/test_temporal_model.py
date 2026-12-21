import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "training"))
import temporal_model as tm


def _kp(x=0.0):
    k = [None] * 17
    for i, p in {5: (-20, 0), 6: (20, 0), 7: (-20, 50), 8: (20, 50), 9: (-20, 100),
                 10: (20 + x, 100), 11: (-15, 100), 12: (15, 100)}.items():
        k[i] = (p[0] + 200.0, p[1] + 50.0)
    return k


def test_follow_main_person_picks_most_seen_track():
    frames = [[(1, "a"), (2, "x")], [(2, "y")], [(2, "z")], []]
    assert tm.follow_main_person(frames) == ["x", "y", "z", None]
    assert tm.follow_main_person([[], []]) == [None, None]


def test_features_and_windows_mask_and_drop_empty():
    kpts = [_kp(i) for i in range(30)] + [None] * 30
    feats, masks = tm.video_features(kpts, fps=10.0)
    assert feats.shape == masks.shape and feats.shape[0] == 60
    wins = tm.make_windows(feats, masks, length=20, stride=10)
    # windows starting at 0, 10 are mostly visible; 20 half; 30, 40 empty -> dropped
    assert len(wins) == 3 and wins[0].shape == (20, feats.shape[1] * 2)
    assert not np.isnan(wins[0]).any()
    assert tm.make_windows(feats[:5], masks[:5], 20, 10) == []
    assert tm.make_windows(np.zeros((20, 0)), np.zeros((20, 0)), 20, 10) == []


def test_confusion_and_split():
    conf = tm.confusion(["a", "a", "b"], ["a", "b", "b"], ["a", "b"])
    assert conf == {"a": {"a": 1, "b": 1}, "b": {"a": 0, "b": 1}}
    tr, te = tm.split_windows(np.array(["v1", "v2", "v1"]), {"v1": "test", "v2": "train"})
    assert te.tolist() == [True, False, True] and tr.tolist() == [False, True, False]
