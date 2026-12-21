"""MonitoringStore: the SQL it sends and how it survives database failures.
The real SQL (functions, constraints) is exercised by the backend API tests."""
import sys
from unittest import mock

from brothereye.database import MonitoringStore
from brothereye.monitoring import AlertEvent, Status, Transition


def _store(rows=None, fail=False):
    cur = mock.MagicMock()
    cur.description = [("x",)] if rows is not None else None
    cur.fetchall.return_value = rows or []
    if fail:
        cur.execute.side_effect = RuntimeError("db down")
    conn = mock.MagicMock(closed=False)
    conn.cursor.return_value = cur
    sys.modules["psycopg2"].connect.return_value = conn
    return MonitoringStore("postgresql://x"), cur


def test_query_failure_marks_not_ok_and_returns_none():
    s, _ = _store(fail=True)
    assert s.transition(1, Transition(1, None, Status.IDLE, 5.0, "r")) is None
    assert s.ok is False
    assert s.org_for_camera("cam") is None and s.settings_for_org(1) == {}


def test_transition_and_heartbeat_call_the_atomic_function():
    s, cur = _store(rows=[("WORKING", "ai")])
    assert s.transition(3, Transition(7, Status.IDLE, Status.WORKING, 10.0, "work", confidence=0.9,
                                      action="screwing", camera_id="cam1", station_id=2)) == ("WORKING", "ai")
    sql, params = cur.execute.call_args[0]
    assert "be_operator_transition" in sql and params[:4] == (7, "WORKING", 10.0, "ai")
    assert s.heartbeat(7, Status.WORKING, 11.0) == ("WORKING", "ai")
    assert s.ok


def test_lookups_parse_types_defensively():
    s, cur = _store(rows=[(4,)])
    assert s.org_for_camera("cam") == 4
    cur.fetchall.return_value = [("nope",)]
    assert s.org_for_camera("cam") is None
    cur.fetchall.return_value = [({"idle_after_s": 5},)]
    assert s.settings_for_org(4) == {"idle_after_s": 5}
    cur.fetchall.return_value = [('{"a": 1}',)]
    assert s.settings_for_org(4) == {"a": 1}
    cur.fetchall.return_value = [("not json",)]
    assert s.settings_for_org(4) == {}
    cur.fetchall.return_value = [("[1]",)]
    assert s.settings_for_org(4) == {}
    cur.fetchall.return_value = [(None,)]
    assert s.settings_for_org(4) == {}
    cur.fetchall.return_value = [(5,)]
    assert s.recover() == 5


def test_assignments_filter_shift_window_and_duplicates():
    s, cur = _store(rows=[(7, "Ana", 3, 11, 0.0, 100.0), (7, "Ana", 3, 12, 0.0, 100.0),
                          (8, "Bob", 3, 11, 5000.0, 6000.0), (9, "Cy", 3, 13, None, None)])
    out = s.assignments_for_camera("cam1", 50.0)
    assert [a.operator_id for a in out] == [7, 9]
    assert out[1].shift_start is None
    assert s.operator_name(7) == "Ana"
    cur.fetchall.return_value = []
    assert s.operator_name(42) == "operator 42"


def _ev(kind):
    return AlertEvent(kind=kind, operator_id=7, ts=200.0, inactivity_start=50.0, last_action="screwing",
                      last_action_ts=50.0, confidence=0.8, status=Status.IDLE, camera_id="cam1",
                      station_id=2, duration_s=150.0, reason="x")


def test_inactivity_alert_open_update_resolve_use_one_dedupe_key():
    s, cur = _store(rows=[("Ana",)])
    for kind in ("open", "update", "resolve"):
        s.inactivity_alert(3, _ev(kind), "Low")
    sqls = [c[0][0] for c in cur.execute.call_args_list if "alerts" in c[0][0]]
    assert "ON CONFLICT (dedupe_key)" in sqls[0] and "INSERT INTO alerts" in sqls[0]
    assert "UPDATE alerts" in sqls[1] and "Resolved" in sqls[2]
    keys = [c[0][1][-1] for c in cur.execute.call_args_list if "alerts" in c[0][0]]
    assert set(keys) == {"inactivity:7"}


def test_incidents_breaks_heartbeats_tracks_actions():
    s, cur = _store(rows=[])
    s.incident("cam1", "camera_frozen", True, 10.0, "Medium")
    s.incident("cam1", "camera_frozen", False, 20.0, "Medium")
    s.incident("cam1", "weird", True, 10.0, "Medium")
    s.suggest_break(3, 7, 100.0)
    s.end_suggested_break(7, 200.0)
    s.camera_heartbeat("cam1", 1.0, 2.0, None, 9.5)
    s.track_seen("cam1", "b:1", 1.0, 2.0, 7, "station_assignment", 0.9)
    s.recognized_action("cam1", 7, "b:1", "screwing", 5.0, 4.0, None, "v1")
    sql = "\n".join(c[0][0] + repr(c[0][1]) for c in cur.execute.call_args_list)
    for needle in ("technical_incidents", "CameraFrozen", "TechnicalIssue", "break_sessions", "camera_heartbeats",
                   "tracking_identities", "recognized_actions"):
        assert needle in sql
    assert cur.execute.call_args_list[-1][0][1][-3] == 5.0   # end never before start
