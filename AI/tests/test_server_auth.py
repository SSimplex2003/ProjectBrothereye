"""AI server access control: every route needs X-BrotherEye-Token.

Run from the repo root:  .venv\\Scripts\\python.exe AI\\tests\\test_server_auth.py
Builds the Flask app without loading any model or camera; the ML libraries
are stubbed when they are not installed, so only Flask is needed.
"""
import importlib.util
import os
import sys
from pathlib import Path
from unittest import mock

for _mod in ("ultralytics", "cv2", "numpy", "torch", "psycopg2", "requests"):
    if importlib.util.find_spec(_mod) is None:
        sys.modules[_mod] = mock.MagicMock()
        if _mod == "psycopg2":
            sys.modules["psycopg2.extras"] = sys.modules[_mod].extras

TOKEN = "t" * 48
os.environ["AI_SERVER_TOKEN"] = TOKEN
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from brothereye.streaming import StreamingServer  # noqa: E402


class _Stub(StreamingServer):
    def __init__(self):  # no models, no cameras
        self.cameras = {}

    def list_cameras(self):
        return []

    def get_camera(self, camera_id):
        raise KeyError(camera_id)


def main() -> int:
    app = _Stub()._build_app()
    client = app.test_client()
    failures = 0

    def check(name, cond):
        nonlocal failures
        print(("PASS " if cond else "FAIL ") + name)
        failures += 0 if cond else 1

    for path in ["/", "/stream/cam1", "/snapshot/cam1", "/api/health", "/api/cameras",
                 "/api/events", "/api/docs", "/api/stream-sources"]:
        check(f"no token -> 401 {path}", client.get(path).status_code == 401)
        check(f"wrong token -> 401 {path}",
              client.get(path, headers={"X-BrotherEye-Token": "x" * 48}).status_code == 401)
    r = client.post("/api/cameras", json={"id": "x", "source": "rtsp://1.2.3.4/"})
    check("no token -> 401 POST /api/cameras", r.status_code == 401)
    r = client.delete("/api/cameras/x")
    check("no token -> 401 DELETE /api/cameras/x", r.status_code == 401)

    ok = {"X-BrotherEye-Token": TOKEN}
    check("right token -> /api/cameras 200", client.get("/api/cameras", headers=ok).status_code == 200)
    check("HTML dashboard removed (404)", client.get("/", headers=ok).status_code == 404)
    r = client.get("/api/cameras", headers=ok)
    check("hardening headers", r.headers.get("X-Content-Type-Options") == "nosniff"
          and r.headers.get("Cache-Control") == "no-store")
    r = client.get("/api/cameras", headers={**ok, "Origin": "https://evil.example"})
    check("no CORS by default", "Access-Control-Allow-Origin" not in r.headers)

    print(f"\n{'all passed' if not failures else f'{failures} failed'}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
