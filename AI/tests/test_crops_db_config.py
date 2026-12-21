import importlib
from unittest import mock

import numpy as np

from brothereye import crops
from brothereye.database import PgWriter


def test_wrists():
    kxy = np.zeros((17, 2)); kxy[9] = (1, 2); kxy[10] = (3, 4)
    kcon = np.zeros(17); kcon[9] = 0.9; kcon[10] = 0.1
    assert crops.wrists_from_keypoints(kxy, kcon) == [(1.0, 2.0)]
    assert crops.wrists_from_keypoints(None, None) == []
    k = [None] * 17; k[10] = (5, 6)
    assert crops.wrists_from_kpts(k) == [(5, 6)]
    assert crops.wrists_from_kpts(None) == []
    assert crops.wrists_from_kpts([(0, 0)] * 9) == []


def test_hand_and_person_crops():
    f = np.random.default_rng(1).integers(0, 255, (240, 320, 3), dtype=np.uint8)
    assert crops.hand_crop(f, [(100, 100)], (50, 20, 150, 220)).shape == (128, 128, 3)
    assert crops.hand_crop(f, [], (50, 20, 150, 220)).shape == (128, 128, 3)
    assert crops.hand_crop(f, [], None).shape == (128, 128, 3)
    assert crops.hand_crop(f, [(-500, -500)], (50, 20, 150, 220)).shape == (128, 128, 3)
    assert crops.person_crop(f, (50, 20, 150, 220)).shape == (192, 192, 3)
    assert crops.person_crop(f, (10, 10, 5, 5)).shape == (192, 192, 3)
    assert crops.person_crop(f, (400, 300, 500, 400)).shape == (192, 192, 3)


def test_pg_writer_writes_and_reconnects():
    import psycopg2
    conn = mock.MagicMock(closed=False)
    psycopg2.connect.return_value = conn
    pg = PgWriter("postgresql://x")
    pg.upsert_state("w", "idle", "t1", "t2")
    pg.insert_activity("w", "idle", 1.5, "t1", "t2")
    pg.insert_cycle("cam", "w", "screwing", 3, 12.345, "t")
    pg.insert_workflow("cam", "[]", 9.876, "t1", "t2", 1)
    assert psycopg2.connect.call_count == 1 and conn.cursor.return_value.execute.call_count == 4
    assert conn.cursor.return_value.execute.call_args_list[2].args[1][4] == 12.35

    conn.cursor.side_effect = RuntimeError("db gone")
    pg.upsert_state("w", "idle", "t1", "t2")
    assert pg._conn is None
    conn.close.side_effect = RuntimeError("already closed")
    pg._conn = conn
    pg.upsert_state("w", "idle", "t1", "t2")   # close() failing is swallowed too
    assert pg._conn is None


def test_device_selection(monkeypatch):
    import torch
    from brothereye import config
    assert config._select_device() == "cpu"
    torch.cuda.is_available.return_value = True
    torch.cuda.get_device_name.return_value = "RTX test"
    torch.cuda.get_device_properties.return_value.total_memory = 6 * 1024 ** 3
    try:
        assert config._select_device() == "cuda"
    finally:
        torch.cuda.is_available.return_value = False
    monkeypatch.setenv("DEVICE", "cpu")
    monkeypatch.setenv("CORS_ORIGINS", "https://a.example, ,https://b.example")
    cfg = importlib.reload(config)
    assert cfg.DEVICE == "cpu" and cfg.CORS_ORIGINS == ["https://a.example", "https://b.example"]
    monkeypatch.delenv("CORS_ORIGINS")
    importlib.reload(config)
