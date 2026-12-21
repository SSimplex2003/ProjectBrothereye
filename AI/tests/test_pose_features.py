import math

import numpy as np

from brothereye.pose_features import (
    COCO17,
    COCO_WHOLEBODY,
    OneEuroFilter,
    PoseFrame,
    SkeletonFeatureExtractor,
    from_kpts,
    joint_angle,
    normalise,
)


def _body(scale=1.0, dx=0.0, wrist=(60.0, 40.0)):
    """Upright person: shoulders y=0, hips y=100*scale; right arm bent."""
    k = [None] * 17
    s = scale
    k[5], k[6] = (dx - 20 * s, 0.0), (dx + 20 * s, 0.0)
    k[7], k[8] = (dx - 20 * s, 50 * s), (dx + 20 * s, 50 * s)
    k[9], k[10] = (dx - 20 * s, 100 * s), (dx + wrist[0] * s, wrist[1] * s)
    k[11], k[12] = (dx - 15 * s, 100 * s), (dx + 15 * s, 100 * s)
    return k


def test_from_kpts_keeps_missing_as_nan():
    f = from_kpts(1.0, _body(), conf=[0.9] * 17)
    assert np.isnan(f.xy[0]).all() and f.conf[0] == 0 and f.conf[5] == 0.9
    assert from_kpts(0.0, None).xy.shape == (17, 2)
    assert COCO_WHOLEBODY.num_keypoints == 133 and len(COCO_WHOLEBODY.left_hand) == 21


def test_normalisation_is_size_and_position_invariant():
    a = normalise(from_kpts(0, _body()).xy, COCO17)
    b = normalise(from_kpts(0, _body(scale=2.5, dx=300)).xy, COCO17)
    assert a is not None and b is not None
    assert np.allclose(a[0], b[0], equal_nan=True) and math.isclose(b[1], 2.5 * a[1])
    # hips missing: centre on shoulders, scale from shoulder width
    k = _body()
    k[11] = k[12] = None
    c = normalise(from_kpts(0, k).xy, COCO17)
    assert c is not None and math.isclose(c[1], 40 * 1.6)
    k[5] = None
    one = normalise(from_kpts(0, k).xy, COCO17)                   # one shoulder: forearm scale
    assert one is not None and math.isclose(one[1], 100.0)
    # close-up: no shoulders or hips, only an elbow and a wrist -> forearm scale, wrist centre
    hand = [None] * 17
    hand[8], hand[10] = (100.0, 100.0), (100.0, 150.0)
    n = normalise(from_kpts(0, hand).xy, COCO17)
    assert n is not None and math.isclose(n[1], 100.0) and np.allclose(n[0][10], 0.0)
    hand[8] = None
    assert normalise(from_kpts(0, hand).xy, COCO17) is None       # wrist alone: no scale
    assert normalise(from_kpts(0, [None] * 17).xy, COCO17) is None


def test_joint_angle():
    assert math.isclose(joint_angle(np.array([1.0, 0]), np.zeros(2), np.array([0, 1.0])), math.pi / 2)
    assert math.isnan(joint_angle(np.array([np.nan, 0]), np.zeros(2), np.ones(2)))
    assert math.isnan(joint_angle(np.zeros(2), np.zeros(2), np.ones(2)))


def test_one_euro_smooths_jitter_follows_motion_and_resets_on_reappearance():
    f = OneEuroFilter(min_cutoff=1.0, beta=0.0)
    rng = np.random.default_rng(0)
    raw = 10 + rng.normal(0, 1, 60)
    out = [f(i / 30, np.array([v]))[0] for i, v in enumerate(raw)]
    assert np.std(out[10:]) < 0.5 * np.std(raw[10:])            # jitter reduced
    fast = OneEuroFilter(min_cutoff=1.0, beta=1.0)
    for i in range(10):
        y = fast(i / 30, np.array([i * 10.0]))[0]
    assert y > 60                                                 # beta lets fast motion through
    g = OneEuroFilter()
    g(0.0, np.array([0.0]))
    assert np.isnan(g(0.1, np.array([np.nan]))[0])                # missing stays missing
    assert g(0.2, np.array([50.0]))[0] == 50.0                    # restart, no drag from old value
    assert g(0.2, np.array([7.0]))[0] == 7.0                      # non-increasing time restarts


def test_extractor_features_mask_velocity_and_tool():
    ex = SkeletonFeatureExtractor()
    names = ex.feature_names
    assert ex.size == len(names) == 17 * 2 + 9 + 4
    f0, m0 = ex.update(from_kpts(0.0, _body()), "screwing", 0.8)
    i = names.index
    assert m0[i("kp0_x")] == 0 and np.isnan(f0[i("kp0_x")])      # nose missing -> masked
    assert math.isclose(f0[i("angle_l_elbow")], math.pi, abs_tol=1e-6)    # straight left arm
    assert np.isnan(f0[i("vel_r_wrist")])                        # no previous frame yet
    assert f0[i("tool_screwing")] == 1 and f0[i("tool_cutting")] == 0 and f0[i("tool_conf")] == 0.8
    assert np.isnan(f0[i("dist_tool")])                          # no tool box today
    f1, _ = ex.update(from_kpts(0.1, _body(wrist=(80.0, 40.0))), None, 0.0, tool_box=(0, 0, 500, 500))
    assert f1[i("vel_r_wrist")] > 0 and f1[i("vel_l_wrist")] == 0
    assert f1[i("dist_tool")] == 0.0 and f1[i("tool_conf")] == 0
    f2, m2 = ex.update(from_kpts(0.2, [None] * 17))
    assert m2[:34].sum() == 0 and np.isnan(f2[i("angle_r_elbow")])
    f3, _ = ex.update(from_kpts(0.3, _body()), tool_box=(1000, 1000, 1100, 1100))
    assert np.isnan(f3[i("vel_r_wrist")])                        # track lost in between
    assert f3[i("dist_tool")] > 0


def test_pose_frame_dataclass():
    p = PoseFrame(1.0, np.zeros((17, 2)), np.ones(17))
    assert p.ts == 1.0


def test_wholebody_backend_masks_low_scores_and_orders_people_by_size():
    from brothereye.pose_features import COCO_WHOLEBODY, WholeBodyBackend, hand_visible

    small = np.zeros((133, 2)) + np.linspace(0, 10, 133)[:, None]
    big = np.zeros((133, 2)) + np.linspace(0, 100, 133)[:, None]
    s_small = np.full(133, 0.9)
    s_big = np.full(133, 0.9)
    s_big[112:133] = 0.1                       # right hand not found
    s_big[95:100] = 0.1                        # 5 of 21 left-hand points missing
    nobody = np.full(133, 0.05)
    model = lambda frame: (np.stack([small, big, small]), np.stack([s_small, s_big, nobody]))
    people = WholeBodyBackend(model).people(np.zeros((4, 4, 3)), 1.5)
    assert [i for i, _ in people] == [0, 1]   # the person with no confident point is dropped
    first = people[0][1]
    assert first.ts == 1.5 and np.nanmax(first.xy) > 50          # the large person comes first
    assert np.isnan(first.xy[120]).all() and first.conf[120] == 0.0
    assert hand_visible(first, COCO_WHOLEBODY, "left") and not hand_visible(first, COCO_WHOLEBODY, "right")
    assert hand_visible(people[1][1], COCO_WHOLEBODY, "right")
    assert not hand_visible(first, COCO17, "left")             # COCO-17 has no hand points
    assert WholeBodyBackend(lambda f: (np.zeros((0, 133, 2)), np.zeros((0, 133)))).people(None, 0) == []
