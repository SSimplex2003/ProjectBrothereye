"""Operator status machine, camera health and registry: the activity, break and
technical-failure scenarios of docs/ai/overhaul.md, with a controlled clock."""
import numpy as np
import pytest

from brothereye.monitoring import (
    NONWORK,
    UNCERTAIN,
    WORK,
    CameraHealth,
    OperatorRegistry,
    OperatorStateMachine,
    Settings,
    Status,
    iter_statuses,
)

S = Settings.from_dict({"idle_after_s": 10, "tracking_lost_after_s": 3, "away_after_s": 60,
                        "inactivity_alert_after_s": 120, "work_confirm_n": 3,
                        "work_confirm_window_s": 1.0, "min_action_confidence": 0.6})


def feed(m, start, end, action, conf=0.9, step=0.2):
    t = start
    while t <= end + 1e-9:
        m.observe(round(t, 3), action, conf, "cam1", 5)
        t += step
    return round(t - step, 3)


def run(m, now, **kw):
    trans, alerts = m.evaluate(now, **kw)
    return [(t.new, t.ts) for t in trans], alerts


# ---- settings -------------------------------------------------------------

def test_settings_defaults_and_invalid_values():
    s = Settings.from_dict({"idle_after_s": "x", "work_actions": ["a", "b"], "suppress_alerts_on_break": 0})
    assert s.idle_after_s == Settings.from_dict(None).idle_after_s   # invalid value ignored
    assert s.work_actions == frozenset({"a", "b"})
    assert s.suppress_alerts_on_break is False
    assert S.evidence_kind("screwing", 0.9) == WORK
    assert S.evidence_kind("screwing", 0.5) == UNCERTAIN
    assert S.evidence_kind("idle", 0.9) == NONWORK
    assert S.evidence_kind("working", 0.9) == UNCERTAIN       # heuristic label: never work
    assert S.evidence_kind(None, None) == UNCERTAIN
    assert set(iter_statuses()) == {s.value for s in Status}


# ---- action start / stop ----------------------------------------------------

def test_work_is_confirmed_within_one_second_and_backdated():
    m = OperatorStateMachine(1, S)
    m.observe(100.0, "screwing", 0.9)
    assert run(m, 100.0)[0] == [(Status.UNKNOWN, 100.0)]          # 1 hit: not yet confirmed
    m.observe(100.3, "screwing", 0.9)
    m.observe(100.6, "screwing", 0.9)
    assert run(m, 100.7)[0] == [(Status.WORKING, 100.0)]          # starts at first evidence
    assert m.status == Status.WORKING


def test_single_spurious_work_frame_does_not_flip_status():
    m = OperatorStateMachine(1, S)
    feed(m, 0, 5, "idle")
    run(m, 5)
    m.observe(5.2, "screwing", 0.95)
    feed(m, 5.4, 8, "idle")
    trans, _ = run(m, 8)
    assert m.status == Status.IDLE and trans == []


def test_short_pause_stays_working_then_idle_is_backdated_to_last_work():
    m = OperatorStateMachine(1, S)
    feed(m, 0, 30, "screwing")
    run(m, 30)
    feed(m, 30.2, 36, "idle")                      # 6 s pause < idle_after_s (10)
    assert run(m, 36)[0] == [] and m.status == Status.WORKING
    last_work = feed(m, 36.2, 50, "screwing")
    feed(m, 50.2, 65, "idle")                      # operator stops but stays at the workstation
    trans, _ = run(m, 65)
    assert trans == [(Status.IDLE, last_work)], "working time ends at the last work evidence"


def test_low_confidence_is_unknown_not_idle_or_working():
    m = OperatorStateMachine(1, S)
    feed(m, 0, 5, "screwing", conf=0.4)
    assert run(m, 5)[0] == [(Status.UNKNOWN, 0.0)]
    assert m.last_work is None


def test_late_frames_are_ignored():
    m = OperatorStateMachine(1, S)
    m.observe(10.0, "idle", 0.9)
    m.observe(9.0, "screwing", 0.9)
    assert m.last_seen == 10.0 and m.last_work is None


# ---- leaving / camera ---------------------------------------------------------

def test_operator_leaves_tracking_lost_then_away():
    m = OperatorStateMachine(1, S)
    last = feed(m, 0, 20, "screwing")
    run(m, 20)
    assert run(m, 25)[0] == [(Status.TRACKING_LOST, last)]
    assert run(m, last + 61)[0] == [(Status.AWAY, last + 60)]
    # returns and works again: back to WORKING at the first new evidence
    feed(m, 200, 201, "screwing")
    assert run(m, 201)[0] == [(Status.WORKING, 200.0)]


def test_long_gap_emits_both_steps_in_order():
    m = OperatorStateMachine(1, S)
    feed(m, 0, 2, "idle")
    run(m, 2)
    trans, _ = run(m, 500)
    assert trans == [(Status.TRACKING_LOST, 2.0), (Status.AWAY, 62.0)]


def test_camera_offline_is_not_inactivity_and_recovery_starts_now():
    m = OperatorStateMachine(1, S)
    feed(m, 0, 20, "screwing")
    run(m, 20)
    trans, alerts = run(m, 400, camera_ok=False, camera_down_since=20.5)
    assert trans == [(Status.CAMERA_OFFLINE, 20.5)] and alerts == []
    m.observe(401.0, "idle", 0.9)
    trans, _ = run(m, 401.0)
    assert trans == [(Status.IDLE, 401.0)], "the outage stays CAMERA_OFFLINE"
    assert m.inactive_since == 401.0


# ---- alerts -------------------------------------------------------------------

def test_inactivity_alert_once_updates_then_resolves_on_resume():
    m = OperatorStateMachine(1, S)
    last_work = feed(m, 0, 10, "screwing")
    run(m, 10)
    feed(m, 10.2, 100, "idle")
    _, alerts = run(m, 100)
    assert alerts == [] and m.status == Status.IDLE
    feed(m, 100.2, 140, "idle")
    _, alerts = run(m, 140)
    assert [a.kind for a in alerts] == ["open"]
    a = alerts[0]
    assert a.inactivity_start == last_work and a.last_action == "screwing"
    assert a.last_action_ts == last_work and a.duration_s == pytest.approx(140 - last_work)
    _, again = run(m, 141)
    assert again == [], "no duplicate alert every second"
    feed(m, 141, 175, "idle")
    _, upd = run(m, 175)
    assert [a.kind for a in upd] == ["update"]
    feed(m, 175.2, 176, "screwing")
    _, res = run(m, 176)
    assert [a.kind for a in res] == ["resolve"] and res[0].ts == pytest.approx(175.2)


def test_uncertain_period_never_raises_inactivity_alert():
    m = OperatorStateMachine(1, S)
    feed(m, 0, 500, "working", conf=0.5)
    _, alerts = run(m, 500)
    assert m.status == Status.UNKNOWN and alerts == []


def test_alerts_suppressed_outside_shift_and_resolved_when_suppression_starts():
    m = OperatorStateMachine(1, S)
    feed(m, 0, 200, "idle")
    _, alerts = run(m, 200, alerts_allowed=False)
    assert alerts == []
    _, alerts = run(m, 201, alerts_allowed=True)
    assert [a.kind for a in alerts] == ["open"]
    _, alerts = run(m, 202, alerts_allowed=False)
    assert [a.kind for a in alerts] == ["resolve"]


def test_manual_break_is_held_and_resolves_alert():
    m = OperatorStateMachine(1, S)
    feed(m, 0, 200, "idle")
    run(m, 200)
    assert m.alert_open
    m.sync(Status.ON_BREAK, 201, "manual")
    feed(m, 201, 260, "screwing")
    trans, alerts = run(m, 260)
    assert trans == [] and m.status == Status.ON_BREAK
    assert [a.kind for a in alerts] == ["resolve"]
    m.sync(Status.ON_BREAK, 201, "manual")   # same: no-op
    m.sync(Status.UNKNOWN, 300, "manual")     # break ended in the UI
    feed(m, 300, 301, "screwing")
    assert run(m, 301)[0] == [(Status.WORKING, 300.0)]


# ---- camera health -------------------------------------------------------------

def test_camera_health_offline_frozen_and_ai_stale():
    h = CameraHealth("cam1", S)
    assert h.evaluate(0) == "camera_offline" and h.down_since == 0
    grey = np.zeros((32, 32), np.uint8)
    h.frame(1.0, grey)
    h.processed(1.0)
    assert h.evaluate(1.5) is None and h.problem is None
    for t in np.arange(1.2, 13, 0.2):                       # identical picture for 12 s
        h.frame(float(t), grey)
        h.processed(float(t))
    assert h.evaluate(13.0) == "camera_frozen" and h.down_since == pytest.approx(1.0)
    h.frame(13.1, grey + 50)
    assert h.evaluate(13.2) is None
    for i, t in enumerate(np.arange(13.2, 19.5, 0.2)):          # frames arrive, AI stopped
        h.frame(float(t), grey + (i % 2) * 50)
    assert h.evaluate(19.5) == "ai_stale"
    h.frame(30.0, None)
    assert h.evaluate(30.0) == "ai_stale"
    assert h.evaluate(40.0) == "camera_offline"


# ---- registry ------------------------------------------------------------------

class FakeSink:
    def __init__(self):
        self.calls = []
        self.stored: tuple | None = None

    def transition(self, org, t):
        self.calls.append(("transition", t.new, t.ts, t.source))
        return self.stored or (t.new.value, t.source)

    def heartbeat(self, op, status, ts):
        self.calls.append(("heartbeat", status, ts))
        return self.stored

    def inactivity_alert(self, org, ev, severity):
        self.calls.append(("alert", ev.kind, severity))

    def incident(self, cam, kind, opened, ts, severity):
        self.calls.append(("incident", cam, kind, opened))

    def suggest_break(self, org, op, start, break_type="unscheduled"):
        self.calls.append(("suggest_break", op, start))
        self.break_types = getattr(self, "break_types", []) + [break_type]

    def end_suggested_break(self, op, end):
        self.calls.append(("end_break", op, end))


def _registry(sink, settings=S):
    return OperatorRegistry(sink, lambda org: settings, clock=lambda: 0.0)


def _healthy(reg, cam, t):
    h = reg.camera(cam, 1)
    h.frame(t, None)
    h.processed(t)


def test_two_cameras_one_operator_one_timeline():
    sink = FakeSink()
    reg = _registry(sink)
    for t in np.arange(0, 2, 0.2):
        _healthy(reg, "camA", float(t)); _healthy(reg, "camB", float(t))
        reg.observe(9, 1, float(t), "screwing", 0.9, "camA", 5, (0.0, 1000.0))
        reg.observe(9, 1, float(t) + 0.01, "screwing", 0.9, "camB", 6)
    reg.tick(2.0)
    assert len(reg.snapshot()) == 1
    assert [c for c in sink.calls if c[0] == "transition"] == [("transition", Status.WORKING, 0.0, "ai")]
    reg.tick(2.1)
    assert sink.calls[-1][0] == "heartbeat"


def test_registry_adopts_stored_manual_status():
    sink = FakeSink()
    reg = _registry(sink)
    _healthy(reg, "cam1", 0.0)
    reg.observe(9, 1, 0.0, "idle", 0.9, "cam1", 5)
    sink.stored = ("ON_BREAK", "manual")
    reg.tick(0.5)
    assert reg.snapshot()[0]["status"] == "ON_BREAK"


def test_registry_camera_incidents_open_and_close():
    sink = FakeSink()
    reg = _registry(sink)
    _healthy(reg, "cam1", 0.0)
    reg.observe(9, 1, 0.0, "screwing", 0.9, "cam1", 5)
    reg.tick(0.1)
    reg.tick(30.0)
    assert ("incident", "cam1", "camera_offline", True) in sink.calls
    assert reg.snapshot()[0]["status"] == "CAMERA_OFFLINE"
    assert reg.camera_problems() == {"cam1": "camera_offline"}
    _healthy(reg, "cam1", 31.0)
    reg.tick(31.0)
    assert ("incident", "cam1", "camera_offline", False) in sink.calls
    reg.remove_camera("cam1")
    assert reg.camera_problems() == {}


def test_registry_inactivity_alert_only_inside_shift():
    sink = FakeSink()
    reg = _registry(sink)
    for t in np.arange(0, 130, 0.5):
        _healthy(reg, "cam1", float(t))
        reg.observe(9, 1, float(t), "idle", 0.9, "cam1", 5, (1000.0, 2000.0))
        reg.tick(float(t))
    assert not [c for c in sink.calls if c[0] == "alert"], "outside the shift"
    reg.observe(9, 1, 130.0, "idle", 0.9, "cam1", 5, (0.0, 2000.0))
    _healthy(reg, "cam1", 130.0)
    reg.tick(130.0)
    assert ("alert", "open", "Low") in sink.calls


def test_registry_break_suggestion_and_shift_end():
    sink = FakeSink()
    s = Settings.from_dict({"away_after_s": 60, "break_suggest_after_s": 120, "shift_grace_s": 0})
    reg = _registry(sink, s)
    _healthy(reg, "cam1", 0.0)
    reg.observe(9, 1, 0.0, "screwing", 0.9, "cam1", 5, (0.0, 1000.0))
    for t in np.arange(1, 200, 1.0):
        _healthy(reg, "cam1", float(t))
        reg.tick(float(t))
    assert ("suggest_break", 9, 60.0) in sink.calls
    reg.observe(9, 1, 300.0, "screwing", 0.9, "cam1", 5)
    _healthy(reg, "cam1", 300.0)
    reg.tick(300.0)
    assert any(c[0] == "end_break" for c in sink.calls)
    for t in np.arange(301, 1200, 5.0):
        _healthy(reg, "cam1", float(t))
        reg.tick(float(t))
    assert ("transition", Status.SHIFT_ENDED, 1000.0, "schedule") in sink.calls


def test_registry_without_sink_and_default_camera_settings():
    reg = OperatorRegistry(None, lambda org: S, clock=lambda: 5.0)
    assert reg.camera("x").settings is not None
    reg.observe(1, 1, 5.0, "screwing", 0.9, "x", None)
    reg.tick()
    assert reg.snapshot()[0]["operator_id"] == 1


def test_scheduled_breaks_parse_and_window():
    s = Settings.from_dict({"timezone": "UTC", "scheduled_breaks": [
        {"start": "12:00", "minutes": 30, "name": "Lunch"}, {"start": "23:50", "minutes": 20}]})
    assert s.scheduled_breaks == ((720, 30, "Lunch"), (1430, 20, "Break"))
    assert s.scheduled_break_at(12 * 3600 + 60) == "Lunch"
    assert s.scheduled_break_at(12 * 3600 + 31 * 60) is None
    assert s.scheduled_break_at(5 * 60) == "Break"            # runs past midnight
    assert Settings.from_dict({"scheduled_breaks": [{"start": "25:00", "minutes": 5}]}).scheduled_breaks == ()
    assert Settings.from_dict({"timezone": "Nowhere/City", "scheduled_breaks": [
        {"start": "00:00", "minutes": 10}]}).scheduled_break_at(60) == "Break"   # bad tz -> UTC
    assert Settings.from_dict(None).scheduled_break_at(0) is None


def test_no_inactivity_alert_during_scheduled_break_and_scheduled_suggestion():
    sink = FakeSink()
    s = Settings.from_dict({"idle_after_s": 10, "inactivity_alert_after_s": 60, "timezone": "UTC",
                            "away_after_s": 60, "break_suggest_after_s": 120,
                            "scheduled_breaks": [{"start": "00:00", "minutes": 60}]})
    reg = _registry(sink, s)
    for t in np.arange(0, 200, 0.5):
        _healthy(reg, "cam1", float(t))
        reg.observe(9, 1, float(t), "idle", 0.9, "cam1", 5, (0.0, 90000.0))
        reg.tick(float(t))
    assert not [c for c in sink.calls if c[0] == "alert"], "suppressed in the scheduled break"
    for t in np.arange(200, 400, 1.0):
        _healthy(reg, "cam1", float(t))
        reg.tick(float(t))
    assert sink.break_types == ["scheduled"]
