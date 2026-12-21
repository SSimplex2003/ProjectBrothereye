import runpy
from pathlib import Path
from unittest import mock

import pytest

from brothereye import config as cfg
from brothereye import streaming


class FakeWorker:
    def __init__(self, camera_id, source, label, zone, workflow_steps=None, **kw):
        self.camera_id, self.source, self.label, self.zone = camera_id, source, label, zone
        self.workflow_steps = workflow_steps
        self._cycle_counts = {"op": {"screwing": 2}}
        self.latest_jpeg = None
        self.stopped = False
        self.seq = 0

    def start(self):
        pass

    def stop(self):
        self.stopped = True

    def status(self):
        return {"id": self.camera_id, "source": str(self.source), "connected": True, "label": self.label}

    def wait_jpeg(self, last, timeout=2.0):
        self.seq += 1
        return self.seq, b"\xff\xd8jpeg"

    def set_workflow(self, steps, min_s=3.0):
        self.workflow_steps = steps

    def cycle_status(self):
        return {"camera_id": self.camera_id, "workflow": {"steps": self.workflow_steps}}


@pytest.fixture
def srv(monkeypatch, tmp_path):
    monkeypatch.setattr(streaming, "CameraWorker", FakeWorker)
    monkeypatch.setattr(cfg, "WORKFLOW_DIR", tmp_path / "wf")
    action = tmp_path / "action.pt"; action.write_bytes(b"")
    tool = tmp_path / "tool.pt"; tool.write_bytes(b"")
    monkeypatch.setattr(cfg, "ACTION_MODEL", str(action))
    monkeypatch.setattr(cfg, "TOOL_MODEL", str(tool))
    monkeypatch.setattr(cfg, "N8N_ENABLED", True)
    return streaming.StreamingServer()


@pytest.fixture
def client(srv, token_headers):
    app = srv._build_app()
    c = app.test_client()

    class Authed:
        def __getattr__(self, method):
            return lambda path, **kw: getattr(c, method)(path, headers={**token_headers, **kw.pop("headers", {})}, **kw)
    a = Authed()
    a.raw = c
    return a


def test_models_loaded(srv):
    assert srv.action_classifier is not None and srv.tool_classifier is not None
    assert srv.pg is not None and srv.n8n_session is not None


def test_model_loading_fallbacks(monkeypatch, tmp_path):
    monkeypatch.setattr(cfg, "ACTION_MODEL", str(tmp_path / "none.pt"))
    monkeypatch.setattr(cfg, "TOOL_MODEL", str(tmp_path / "none.pt"))
    monkeypatch.setattr(cfg, "PG_ENABLED", False)
    s = streaming.StreamingServer()
    assert s.action_classifier is None and s.tool_classifier is None and s.pg is None
    bad = tmp_path / "bad.pt"; bad.write_bytes(b"")
    monkeypatch.setattr(cfg, "ACTION_MODEL", str(bad))
    with mock.patch.object(streaming, "ActionFrameClassifier", side_effect=RuntimeError("corrupt")):
        assert streaming.StreamingServer().action_classifier is None


def test_every_route_requires_the_token(client):
    for path in ["/", "/stream/c", "/snapshot/c", "/api/health", "/api/cameras", "/api/events", "/api/docs"]:
        assert client.raw.get(path).status_code == 401
        assert client.raw.get(path, headers={"X-BrotherEye-Token": "x" * 48}).status_code == 401
    assert client.raw.post("/api/cameras", json={"id": "x", "source": "rtsp://1.2.3.4/"}).status_code == 401
    assert client.raw.delete("/api/cameras/x").status_code == 401


def test_hardening_and_no_cors(client):
    r = client.get("/api/cameras", headers={"Origin": "https://evil.example"})
    assert r.status_code == 200
    assert r.headers["X-Content-Type-Options"] == "nosniff" and r.headers["Cache-Control"] == "no-store"
    assert r.headers["X-Frame-Options"] == "DENY" and "default-src 'none'" in r.headers["Content-Security-Policy"]
    assert "Access-Control-Allow-Origin" not in r.headers
    assert client.get("/").status_code == 404


def test_cors_when_configured(srv, monkeypatch, token_headers):
    monkeypatch.setattr(cfg, "CORS_ORIGINS", ["https://ok.example"])
    r = srv._build_app().test_client().get("/api/cameras", headers={**token_headers, "Origin": "https://ok.example"})
    assert r.headers.get("Access-Control-Allow-Origin") == "https://ok.example"


def test_camera_lifecycle(client, srv):
    assert client.post("/api/cameras", json={}).status_code == 400
    assert client.post("/api/cameras", json={"id": "c1"}).status_code == 400
    r = client.post("/api/cameras", json={"id": "c1", "source": "2", "zone": [0, 0, 5, 5]})
    assert r.status_code == 201 and srv.get_camera("c1").source == 2 and srv.get_camera("c1").zone == (0, 0, 5, 5)
    assert client.post("/api/cameras", json={"id": "c1", "source": 0}).status_code == 409
    client.post("/api/cameras", json={"id": "rtsp1", "source": "rtsp://u:p@10.0.0.5/a"})
    client.post("/api/cameras", json={"id": "http1", "source": "http://10.0.0.6/a"})
    client.post("/api/cameras", json={"id": "dev1", "source": "/dev/video0"})
    assert len(client.get("/api/cameras").json["cameras"]) == 4
    assert client.get("/api/cameras/c1").json["camera"]["id"] == "c1"
    assert client.get("/api/cameras/nope").status_code == 404
    kinds = {s["id"]: s["source_type"] for s in client.get("/api/stream-sources").json["sources"]}
    assert kinds == {"c1": "usb", "rtsp1": "rtsp", "http1": "http", "dev1": "device"}
    src = client.get("/api/stream-sources?base=https://gw.example/").json["sources"][0]
    assert src["stream_url"].startswith("https://gw.example/stream/")
    h = client.get("/api/health").json
    assert h["cameras_total"] == 4 and h["cameras_connected"] == 4 and h["tool_classifier"] is True
    assert "cpu_percent" in h["resources"] and len(h["cameras"]) == 4 and "latency_ms" in h["cameras"][0]
    assert client.delete("/api/cameras/c1").json == {"removed": "c1"}
    assert client.delete("/api/cameras/c1").status_code == 404


def test_saved_workflow_is_restored(srv, tmp_path):
    from brothereye.tracking import save_workflow
    save_workflow("wfcam", ["a", "b"], cfg.WORKFLOW_DIR)
    srv.add_camera("wfcam", 0)
    assert srv.get_camera("wfcam").workflow_steps == ["a", "b"]


def test_stream_and_snapshot(client, srv):
    assert client.get("/stream/none").status_code == 404
    assert client.get("/snapshot/none").status_code == 404
    srv.add_camera("c1", 0)
    assert client.get("/snapshot/c1").status_code == 503
    srv.get_camera("c1").latest_jpeg = b"\xff\xd8x"
    r = client.get("/snapshot/c1")
    assert r.status_code == 200 and r.mimetype == "image/jpeg"
    r = client.get("/stream/c1")
    assert r.status_code == 200 and r.mimetype == "multipart/x-mixed-replace"
    r.close()
    gen = srv._mjpeg_gen("c1")
    assert next(gen).startswith(b"--frame")
    srv.remove_camera("c1")
    with pytest.raises(StopIteration):
        next(gen)
    with pytest.raises(KeyError):
        srv.remove_camera("c1")


def test_events_screwing_cycles(client, srv):
    srv._events.extend([
        {"camera_id": "c1", "worker_name": "op1", "activity_type": "screwing", "n": 1},
        {"camera_id": "c1", "worker_name": "op1", "activity_type": "screwing", "n": 2},
        {"camera_id": "c2", "worker_name": "op2", "activity_type": "idle"},
    ])
    assert len(client.get("/api/events").json["events"]) == 3
    assert len(client.get("/api/events/c1").json["events"]) == 2
    det = client.get("/api/screwing").json["screwing_detections"]
    assert det == [{"camera_id": "c1", "worker_name": "op1", "activity_type": "screwing", "n": 2}]
    srv.add_camera("c1", 0)
    assert client.get("/api/cycles").json["cameras"][0]["cycle_counts"] == {"op": {"screwing": 2}}
    assert len(client.get("/api/docs").json["endpoints"]) == 16


def test_workflow_setup_and_status(client, srv):
    assert client.get("/api/workflow/none").status_code == 404
    assert client.post("/api/workflow/none/setup", json={"steps": ["a"]}).status_code == 404
    srv.add_camera("c1", 0)
    assert client.post("/api/workflow/c1/setup", json={"steps": []}).status_code == 400
    r = client.post("/api/workflow/c1/setup", json={"steps": ["pick", "screw"], "min_step_duration_s": 2})
    assert r.status_code == 200 and r.json["workflow"]["workflow"]["steps"] == ["pick", "screw"]
    assert (cfg.WORKFLOW_DIR / "c1.json").exists()
    assert client.get("/api/workflow/c1").json["camera_id"] == "c1"


def test_workflow_learn(client, srv, monkeypatch, tmp_path):
    assert client.post("/api/workflow/none/learn", json={}).status_code == 404
    srv.add_camera("c1", 0)
    assert client.post("/api/workflow/c1/learn", json={}).status_code == 400
    assert client.post("/api/workflow/c1/learn", json={"video_path": str(tmp_path / "x.mp4")}).status_code == 400
    vid = tmp_path / "ref.mp4"; vid.write_bytes(b"")
    learner = mock.MagicMock()
    monkeypatch.setattr(streaming, "WorkflowLearner", lambda **kw: learner)
    learner.learn.side_effect = RuntimeError("decode failed")
    assert client.post("/api/workflow/c1/learn", json={"video_path": str(vid)}).status_code == 500
    learner.learn.side_effect = None
    learner.learn.return_value = ([], [])
    assert client.post("/api/workflow/c1/learn", json={"video_path": str(vid)}).status_code == 422
    learner.learn.return_value = (["pick"], [{"step": "pick"}])
    r = client.post("/api/workflow/c1/learn", json={"video_path": str(vid)})
    assert r.status_code == 200 and r.json["learned_steps"] == ["pick"]
    srv.tool_classifier = None
    assert client.post("/api/workflow/c1/learn", json={"video_path": str(vid)}).status_code == 503


def test_run_starts_flask(srv, monkeypatch):
    calls = {}
    monkeypatch.setattr(streaming.Flask, "run", lambda self, **kw: calls.update(kw))
    srv.run(host="127.0.0.1", port=5999)
    assert calls["host"] == "127.0.0.1" and calls["port"] == 5999 and calls["use_reloader"] is False


def test_server_main(monkeypatch):
    server_py = str(Path(__file__).resolve().parents[1] / "server.py")
    fake = mock.MagicMock()
    fake.add_camera.side_effect = [None, RuntimeError("bad cam")]
    monkeypatch.setattr(streaming, "StreamingServer", lambda: fake)
    monkeypatch.setenv("INIT_CAMERAS", "usb:0, front:rtsp://10.0.0.5/a ,junk")
    runpy.run_path(server_py, run_name="__main__")
    assert fake.add_camera.call_args_list[0].args == ("usb", 0)
    assert fake.add_camera.call_args_list[1].args == ("front", "rtsp://10.0.0.5/a")
    fake.run.assert_called_once()

    monkeypatch.setattr(cfg, "AI_SERVER_TOKEN", "short")
    with pytest.raises(SystemExit) as e:
        runpy.run_path(server_py, run_name="__main__")
    assert e.value.code == 1
    runpy.run_path(server_py, run_name="not_main")   # importing does nothing
