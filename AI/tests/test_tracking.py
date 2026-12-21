import json

import numpy as np
import pytest

from brothereye import tracking as tr
from fakes import Boxes, FakeYOLO, Keypoints, Probs, Result, person


def test_oscillation_counter():
    c = tr.OscillationCycleCounter(reversals_per_cycle=2, min_delta_px=1.0)
    assert c.update(0, 0, 0.0) == 0
    total = 0
    for i in range(1, 12):
        total += c.update(10 if i % 2 else 0, 10 if i % 2 else 0, float(i))
    assert total == c.cycles > 0
    assert len(c.pop_new_timestamps()) == total
    assert c.pop_new_timestamps() == []
    c.reset()
    assert c.cycles == 0


def test_action_duration_tracker():
    t = tr.ActionDurationTracker(min_duration_s=3.0, end_gap_s=1.0)
    assert t.update("screwing", 0.0)["type"] == "action_start"
    assert t.update("screwing", 4.0) is None
    assert t.update("idle", 4.5) is None          # within the end gap
    ev = t.update("idle", 6.0)
    assert ev["type"] == "action_complete" and ev["action"] == "screwing" and ev["cycle_count"] == 1
    assert t.update("screwing", 8.0) is None        # idle lasted < 3s: no event
    assert t.counts == {"screwing": 1}


def test_workflow_tracker_full_cycle_and_reset():
    with pytest.raises(ValueError):
        tr.WorkflowTracker([])
    w = tr.WorkflowTracker(["pick", "screw"], min_step_s=1.0)
    assert w.update("other", 0.0) is None
    assert w.update("pick", 1.0) is None
    assert w.update("pick", 2.5)["type"] == "step_complete"
    assert w.update("screw", 3.0) is None
    ev = w.update("screw", 4.5)
    assert ev["type"] == "workflow_complete" and ev["steps"] == ["pick", "screw"] and ev["cycle_count"] == 1
    assert w.cycle_count == 1 and w.steps == ["pick", "screw"] and len(w.history()) == 1
    st = w.status()
    assert st["current_step"] == "pick" and st["wf_start"] is None
    w.update("pick", 10.0)
    assert w.status()["wf_start"] is not None
    assert w.update("idle", 10.0 + tr.WorkflowTracker.IDLE_RESET_S + 1)["type"] == "workflow_reset"
    w._idx = 2
    assert w.status()["current_step"] == "complete"


def test_save_and_load_workflow(tmp_path):
    assert tr.load_workflow("cam", tmp_path) is None
    tr.save_workflow("cam", ["a", "b"], tmp_path / "wf")
    assert tr.load_workflow("cam", tmp_path / "wf") == ["a", "b"]
    (tmp_path / "bad.json").write_text("{not json", encoding="utf-8")
    assert tr.load_workflow("bad", tmp_path) is None


def _video(path, frames=24, size=(64, 48)):
    import cv2
    vw = cv2.VideoWriter(str(path), cv2.VideoWriter_fourcc(*"MJPG"), 12, size)
    for i in range(frames):
        vw.write(np.full((size[1], size[0], 3), i * 8 % 255, np.uint8))
    vw.release()


def test_workflow_learner(tmp_path):
    vid = tmp_path / "ref.avi"
    _video(vid, frames=48)
    pose, tool = FakeYOLO(), FakeYOLO()
    tool.names = {0: "pick", 1: "screw", 2: "unknown"}
    calls = {"n": 0}

    def tool_pred(frame):
        calls["n"] += 1
        return [Result(probs=Probs(0 if calls["n"] <= 4 else 1, 0.9), names=tool.names)]

    pts, conf = person(5, 5, 60, 45)
    pose.predict_results = lambda f: [Result(boxes=Boxes([[5, 5, 60, 45]]), keypoints=Keypoints([pts], [conf]))]
    tool.predict_results = tool_pred
    learner = tr.WorkflowLearner(tool, pose, sample_every=6, min_segment_s=0.5)
    steps, timings = learner.learn(str(vid))
    assert steps == ["pick", "screw"]
    assert timings[0]["step"] == "pick"

    assert tr.WorkflowLearner(tool, pose).learn(str(tmp_path / "missing.avi")) == ([], [])


def test_learner_label_frame_fallbacks():
    frame = np.zeros((48, 64, 3), np.uint8)
    pose, tool = FakeYOLO(), FakeYOLO()
    l = tr.WorkflowLearner(tool, pose)
    pts, conf = person(5, 5, 60, 45, conf=0.1)       # wrists too faint: body-box crop
    pose.predict_results = lambda f: [Result(boxes=Boxes([[5, 5, 60, 45]]), keypoints=Keypoints([pts], [conf]))]
    assert l._label_frame(frame) == "screwing"
    pose.predict_results = lambda f: (_ for _ in ()).throw(RuntimeError("pose"))
    tool.predict_results = lambda f: (_ for _ in ()).throw(RuntimeError("tool"))
    assert l._label_frame(frame) == "unknown"
    tool.predict_results = lambda f: [Result(probs=None)]
    assert l._label_frame(frame) == "unknown"


def test_consolidate_merges_and_drops_short_segments():
    l = tr.WorkflowLearner(None, None, min_segment_s=1.0)
    raw = [(0, "a"), (1, "a"), (2, "a"), (2.5, "b"), (3, "a"), (4, "a"), (5, "a"), (6, "unknown"), (8, "unknown")]
    steps, timings = l._consolidate(raw)
    assert steps == ["a"]
    assert len(timings) == 1 and json.dumps(timings)
