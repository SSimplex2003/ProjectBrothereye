"""Test setup: torch, ultralytics and psycopg2 are always faked, so the tests
need no GPU, no model weights and no database (and behave the same everywhere)."""
import os
import sys
import types
from pathlib import Path
from unittest import mock

import pytest

AI = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(AI))
sys.path.insert(0, str(AI / "training"))
sys.path.insert(0, str(AI / "tests"))

from fakes import FakeYOLO  # noqa: E402

TOKEN = "t" * 48
os.environ["AI_SERVER_TOKEN"] = TOKEN
os.environ.pop("DEVICE", None)
os.environ.pop("CORS_ORIGINS", None)

torch = types.ModuleType("torch")
torch.cuda = mock.MagicMock()
torch.cuda.is_available.return_value = False
sys.modules["torch"] = torch

ultralytics = types.ModuleType("ultralytics")
ultralytics.YOLO = FakeYOLO
sys.modules["ultralytics"] = ultralytics

psycopg2 = types.ModuleType("psycopg2")
psycopg2.connect = mock.MagicMock()
sys.modules["psycopg2"] = psycopg2


@pytest.fixture(autouse=True)
def _reset_fakes():
    FakeYOLO.instances.clear()
    psycopg2.connect.reset_mock(side_effect=True, return_value=True)
    yield


@pytest.fixture
def token_headers():
    return {"X-BrotherEye-Token": TOKEN}
