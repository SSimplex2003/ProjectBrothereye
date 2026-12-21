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


def test_follow_main_person_field_and_hands_features():
    frames = [[(2, "k1", {"left": None})], [(2, "k2")], []]
    assert tm.follow_main_person(frames, field=2) == [{"left": None}, None, None]
    hand = [(200.0 + i, 160.0 + i) for i in range(21)]
    kpts = [_kp() for _ in range(5)]
    feats, masks = tm.video_features(kpts, 10.0, [{"left": hand, "right": None}] * 5)
    names = tm.feature_names(True)
    assert feats.shape[1] == len(names) == len(tm.feature_names(False)) + 8
    col = {n: i for i, n in enumerate(names)}
    assert feats[0, col["hand_l_seen"]] == 1.0 and feats[0, col["hand_r_seen"]] == 0.0
    assert feats[0, col["hand_l_spread"]] > 0 and np.isnan(feats[0, col["hand_r_dx"]])
    assert masks[0, col["hand_r_seen"]] == 1.0 and masks[0, col["hand_r_dx"]] == 0.0


def test_mirror_permutation_swaps_sides_and_flips_x():
    names = tm.feature_names(True)
    perm, flip = tm.mirror_permutation(names)
    col = {n: i for i, n in enumerate(names)}
    assert perm[col["kp5_x"]] == col["kp6_x"] and perm[col["angle_l_elbow"]] == col["angle_r_elbow"]
    assert perm[col["hand_l_dx"]] == col["hand_r_dx"] and perm[col["kp0_x"]] == col["kp0_x"]
    assert flip[col["kp0_x"]] and flip[col["hand_l_dx"]] and not flip[col["kp0_y"]]
    assert sorted(perm.tolist()) == list(range(len(names)))


def test_augment_windows_mirrors_keeps_masks_and_unknowns():
    names = tm.feature_names(False)
    F = len(names)
    rng = np.random.default_rng(0)
    w = np.zeros((20, 2 * F), np.float32)
    col = {n: i for i, n in enumerate(names)}
    w[:, col["kp5_x"]], w[:, F + col["kp5_x"]] = -0.5, 1.0     # left shoulder known, right unknown
    out = tm.augment_windows(w[None], names, 2, rng)
    assert out.shape == (2, 20, 2 * F)
    mirrored = out[0]
    assert mirrored[:, F + col["kp6_x"]].all() and not mirrored[:, F + col["kp5_x"]].any()
    assert (mirrored[:, col["kp6_x"]] > 0.3).all()               # x flipped to the other side
    assert not mirrored[:, col["kp5_x"]].any()                   # unknown stays 0
    assert (out[1][:, col["kp5_x"]] < -0.3).all()                # second copy not mirrored
    assert tm.augment_windows(w[None], names, 0, rng).shape[0] == 0
