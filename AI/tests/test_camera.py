import time
from collections import deque
from unittest import mock

import numpy as np
import pytest

from brothereye import camera as cam_mod
from brothereye import config as cfg
from brothereye.camera import ActionSegmenter, CameraWorker, _kpt, redact_source
from fakes import Boxes, FakeYOLO, Keypoints, Masks, Result, person


def test_redact_source():
    assert redact_source("rtsp://admin:secret@10.0.0.5:554/s") == "rtsp://***:***@10.0.0.5:554/s"
    assert redact_source(0) == "0"
    assert "secret" not in redact_source("http://u:secret@cam/x")


def test_action_segmenter():
    s = ActionSegmenter(start_n=2, end_m=2)
    assert s.update("other", 0.9, 0.0) == (None, None)
    assert s.update("screwing", 0.5, 0.1) == (None, None)
    s.update("screwing", 0.9, 1.0)
    fin, act = s.update("screwing", 0.9, 2.0)
    assert fin is None and act is None and s.active_label == "screwing"
    fin, act = s.update("screwing", 0.9, 3.0)
    assert act["elapsed_s"] == 1.0
    s.update("idle", 0.9, 4.0)
    fin, act = s.update("idle", 0.9, 5.0)
    assert fin["label"] == "screwing" and fin["duration_s"] == 3.0


def test_kpt():
    assert _kpt(None, 1) is None
    assert _kpt([(1, 2)], 3) is None
    assert _kpt([(1, 2)], 0) == (1, 2)


def _people_model(n_people=1, ids=True):
    m = FakeYOLO()
    boxes = [[40 + i * 120, 20, 140 + i * 120, 220] for i in range(n_people)]
    kp = [person(*b) for b in boxes]

    def track(frame):
        return [Result(boxes=Boxes(boxes, ids=list(range(1, n_people + 1)) if ids else None),
                       keypoints=Keypoints([p for p, _ in kp], [c for _, c in kp]))]
    m.track_results = track
    return m, boxes


def _seg_model(boxes, h=240, w=320):
    m = FakeYOLO()

    def predict(frame):
        masks = np.zeros((len(boxes), h // 2, w // 2))
        for i, (x1, y1, x2, y2) in enumerate(boxes):
            masks[i, y1 // 2:y2 // 2, x1 // 2:x2 // 2] = 1
        return [Result(boxes=Boxes(boxes), masks=Masks(masks))]
    m.predict_results = predict
    return m


def _worker(**kw):
    pose, boxes = _people_model(kw.pop("n_people", 2))
    defaults = dict(camera_id="cam1", source="rtsp://u:p@10.0.0.5/s", pose_model=pose,
                    seg_model=_seg_model(boxes[:1]), event_log=deque(maxlen=500))
    defaults.update(kw)
    return CameraWorker(**defaults)


def test_process_full_pipeline(monkeypatch):
    monkeypatch.setattr(cfg, "SEG_INFER_EVERY", 1)
    monkeypatch.setattr(cfg, "TOOL_INFER_EVERY", 1)
    monkeypatch.setattr(cfg, "ACTION_INFER_EVERY", 1)
    pg = mock.MagicMock()
    tool = mock.MagicMock()
    tool.predict.side_effect = [("screwing", 0.95)] * 40 + [("pick", 0.95)] * 40 + [RuntimeError("tool")] * 400
    action = mock.MagicMock()
    action.predict.side_effect = [("unknown", 0.9)] * 10 + [RuntimeError("action")] * 400
    w = _worker(zone=(0, 0, 400, 300), pg=pg, tool_classifier=tool, action_classifier=action,
                workflow_steps=["screwing", "pick"])
    w.workflow_tracker._min = 0.0
    frame = np.full((240, 320, 3), 120, np.uint8)
    clock = iter(np.arange(0, 1000, 0.5))
    monkeypatch.setattr(cam_mod.time, "time", lambda: next(clock))
    for _ in range(120):
        out, events = w._process(frame.copy(), scale=1.0)
    assert out.shape == frame.shape
    assert {e["worker_name"] for e in events} == {"cam1_Op1", "cam1_Op2"}
    assert pg.upsert_state.called and pg.insert_activity.called and pg.insert_cycle.called
    assert pg.insert_workflow.called, "both workflow steps completed"
    st = w.cycle_status()
    assert st["camera_id"] == "cam1" and st["workflow"]["cycle_count"] >= 1
    assert any(e.get("type") == "workflow_complete" for e in w.event_log)


def test_process_without_models_outputs_heuristics(monkeypatch):
    w = _worker(n_people=1, zone=None)
    w.seg_model.predict_results = lambda f: [Result(boxes=None)]
    frame = np.full((240, 320, 3), 50, np.uint8)
    for _ in range(4):
        _, events = w._process(frame.copy(), scale=0.5)
    assert events[0]["activity_type"] in {"working", "idle", "moving", "break"}
    assert w.cycle_status()["workflow"] == {}


def test_pg_track_state_changes():
    pg = mock.MagicMock()
    w = _worker(pg=pg)
    w._pg_track("op", "idle", "2026-12-21T10:00:00+00:00")
    w._pg_track("op", "idle", "2026-12-21T10:01:00+00:00")
    w._pg_track("op", "screwing", "2026-12-21T10:02:00+00:00")
    pg.insert_activity.assert_called_once_with("op", "idle", 2.0, "2026-12-21T10:00:00+00:00", "2026-12-21T10:02:00+00:00")
    _worker()._pg_track("op", "idle", "x")   # no database: nothing happens


def test_open_capture_kinds(monkeypatch):
    calls = []

    class Cap:
        def __init__(self, *a):
            calls.append(a)

        def set(self, *a):
            calls.append(("set",) + a)
    monkeypatch.setattr(cam_mod.cv2, "VideoCapture", Cap)
    for src in (0, "3", "rtsp://10.0.0.5/a", "http://10.0.0.5/mjpeg"):
        _worker(source=src)._open_capture()
    monkeypatch.setattr(cfg, "RTSP_FORCE_TCP", False)
    _worker(source="rtsp://10.0.0.5/b")._open_capture()
    assert calls[0] == (0,) and calls[1] == (3,)
    assert calls[2][0] == "rtsp://10.0.0.5/a" and calls[3][0] == "set"
    assert calls[4] == ("http://10.0.0.5/mjpeg",)


class FakeCap:
    def __init__(self, frames, opened=True, endless=None):
        self.endless = endless
        self.frames = list(frames)
        self.opened = opened
        self.released = 0

    def isOpened(self):
        return self.opened

    def read(self):
        if self.endless is not None:
            time.sleep(0.01)
            return True, self.endless
        if self.frames:
            return True, self.frames.pop(0)
        return False, None

    def release(self):
        self.released += 1


def test_threads_produce_jpeg_reconnect_and_stop(monkeypatch):
    monkeypatch.setattr(cfg, "PROCESS_WIDTH", 160)
    monkeypatch.setattr(cfg, "N8N_ENABLED", True)
    monkeypatch.setattr(cfg, "SEND_EVERY_SEC", 0.0)
    monkeypatch.setattr(cam_mod.time, "sleep", lambda s: None)
    big = np.full((240, 320, 3), 90, np.uint8)
    caps = [RuntimeError("no camera"), FakeCap([], opened=False), FakeCap([big] * 3), FakeCap([], endless=big)]

    def open_capture():
        c = caps.pop(0) if len(caps) > 1 else caps[0]
        if isinstance(c, Exception):
            raise c
        return c
    session = mock.MagicMock()
    session.post.side_effect = [None, RuntimeError("n8n down")] + [None] * 10000
    w = _worker(n8n_session=session)
    monkeypatch.setattr(w, "_open_capture", open_capture)
    w.start()
    try:
        seq, jpeg = 0, None
        deadline = time.time() + 10
        while (jpeg is None or seq < 3) and time.time() < deadline:
            seq, jpeg = w.wait_jpeg(seq, timeout=0.5)
        assert jpeg and jpeg[:2] == b"\xff\xd8"
        assert w.latest_jpeg is not None
        assert w.status()["connected"] is True
        assert session.post.called
    finally:
        w.stop()
    assert not w._thread.is_alive() and not w._reader.is_alive()


def test_processing_error_is_logged_not_fatal(monkeypatch):
    w = _worker()
    w._process = mock.MagicMock(side_effect=RuntimeError("boom"))
    monkeypatch.setattr(w, "_open_capture", lambda: FakeCap([np.zeros((10, 10, 3), np.uint8)] * 50))
    w.start()
    time.sleep(0.3)
    w.stop()
    assert w._process.called and w.latest_jpeg is None
