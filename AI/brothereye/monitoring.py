"""Operator status tracking from timestamped evidence.

Design rules (see docs/ai/overhaul.md):

* Time is derived from state intervals with explicit transition timestamps, never
  from counters. A transition is back-dated to the evidence that caused it, e.g.
  WORKING ends at the last confident work evidence, not when the timeout fired.
* A status is only *confirmed* (heartbeat) while fresh evidence supports it. When
  the AI, a camera or this process stops, confirmations stop and the database
  stops counting the open interval (``max_prediction_age_s``).
* Low-confidence or heuristic predictions are not work evidence: they make the
  operator UNKNOWN, not WORKING.
* Camera problems are CAMERA_OFFLINE plus a technical incident, never inactivity.

Everything here is pure Python with an injectable clock, so it is unit tested
without cameras, models or a database.
"""
from __future__ import annotations

import enum
import json
import logging
import threading
from collections import deque
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Protocol
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

log = logging.getLogger(__name__)

DEFAULTS_FILE = Path(__file__).resolve().parents[2] / "config" / "monitoring-defaults.json"


class Status(str, enum.Enum):
    WORKING = "WORKING"
    IDLE = "IDLE"
    ON_BREAK = "ON_BREAK"
    AWAY = "AWAY"
    SHIFT_ENDED = "SHIFT_ENDED"
    UNKNOWN = "UNKNOWN"
    TRACKING_LOST = "TRACKING_LOST"
    CAMERA_OFFLINE = "CAMERA_OFFLINE"


# Statuses set by a person or the schedule; the AI does not override them.
HELD = {Status.ON_BREAK, Status.SHIFT_ENDED}
# Statuses that belong to one inactivity episode (present, not working).
INACTIVE = {Status.IDLE, Status.UNKNOWN}

WORK, NONWORK, UNCERTAIN = "work", "nonwork", "uncertain"


def load_default_settings() -> dict:
    try:
        return json.loads(DEFAULTS_FILE.read_text(encoding="utf-8"))
    except Exception as exc:  # pragma: no cover - file ships with the repo
        log.error("Cannot read %s: %s", DEFAULTS_FILE, exc)
        return {}


DEFAULT_SETTINGS = load_default_settings()


def _parse_breaks(value) -> tuple:
    """[{"start": "12:00", "minutes": 30, "name": "Lunch"}, ...] -> ((720, 30, "Lunch"), ...)."""
    out = []
    for item in value or []:
        hh, mm = str(item["start"]).split(":")
        start = int(hh) * 60 + int(mm)
        length = int(item["minutes"])
        if not (0 <= start < 1440 and 0 < length <= 480):
            raise ValueError(item)
        out.append((start, length, str(item.get("name") or "Break")))
    return tuple(out)


@dataclass
class Settings:
    idle_after_s: float = 15.0
    work_confirm_n: int = 3
    work_confirm_window_s: float = 1.0
    tracking_lost_after_s: float = 3.0
    away_after_s: float = 60.0
    max_prediction_age_s: float = 5.0
    camera_timeout_s: float = 5.0
    camera_frozen_s: float = 10.0
    min_action_confidence: float = 0.6
    min_identity_confidence: float = 0.85
    assignment_identity_confidence: float = 0.9
    work_actions: frozenset = frozenset({"screwing", "cutting", "measure", "milling", "place_part"})
    nonwork_actions: frozenset = frozenset({"idle", "moving"})
    inactivity_alert_after_s: float = 300.0
    inactivity_alert_severity: str = "Low"
    technical_alert_severity: str = "Medium"
    suppress_alerts_on_break: bool = True
    suppress_alerts_outside_shift: bool = True
    break_suggest_after_s: float = 300.0
    shift_grace_s: float = 900.0
    timezone: str = "UTC"
    expected_break_minutes: int = 30
    # (minute of day in the org time zone, length in minutes, name)
    scheduled_breaks: tuple = ()
    action_infer_every: int = 8
    tool_infer_every: int = 4

    @classmethod
    def from_dict(cls, data: dict | None) -> Settings:
        merged = {**DEFAULT_SETTINGS, **(data or {})}
        kwargs = {}
        for name, f in cls.__dataclass_fields__.items():
            if name not in merged:
                continue
            value = merged[name]
            default = f.default
            try:
                if name == "scheduled_breaks":
                    value = _parse_breaks(value)
                elif isinstance(default, frozenset):
                    value = frozenset(str(v) for v in value)
                elif isinstance(default, bool):
                    value = bool(value)
                elif isinstance(default, int):
                    value = int(value)
                elif isinstance(default, float):
                    value = float(value)
                else:
                    value = str(value)
            except (TypeError, ValueError):
                log.warning("Ignoring invalid monitoring setting %s=%r", name, value)
                continue
            kwargs[name] = value
        return cls(**kwargs)

    def scheduled_break_at(self, ts: float) -> str | None:
        """Name of the scheduled break running at ``ts`` (org time zone), if any."""
        if not self.scheduled_breaks:
            return None
        try:
            tz = ZoneInfo(self.timezone)
        except (ZoneInfoNotFoundError, ValueError):
            tz = UTC
        local = datetime.fromtimestamp(ts, tz)
        minute = local.hour * 60 + local.minute + local.second / 60
        for start, length, name in self.scheduled_breaks:
            # a break may run past midnight
            if start <= minute < start + length or minute + 1440 < start + length:
                return name
        return None

    def evidence_kind(self, action: str | None, confidence: float | None) -> str:
        if not action or confidence is None or confidence < self.min_action_confidence:
            return UNCERTAIN
        if action in self.work_actions:
            return WORK
        if action in self.nonwork_actions:
            return NONWORK
        return UNCERTAIN


@dataclass
class Transition:
    operator_id: int
    prev: Status | None
    new: Status
    ts: float
    reason: str
    source: str = "ai"
    confidence: float | None = None
    action: str | None = None
    camera_id: str | None = None
    station_id: int | None = None


@dataclass
class AlertEvent:
    kind: str                      # "open" | "update" | "resolve"
    operator_id: int
    ts: float
    inactivity_start: float
    last_action: str | None
    last_action_ts: float | None
    confidence: float | None
    status: Status
    camera_id: str | None
    station_id: int | None
    duration_s: float
    reason: str = ""


class OperatorStateMachine:
    """Status of one registered operator, built from evidence of any camera."""

    def __init__(self, operator_id: int, settings: Settings):
        self.operator_id = operator_id
        self.settings = settings
        self.status: Status | None = None
        self.since: float | None = None
        self.source = "ai"
        self.last_seen: float | None = None
        self.present_since: float | None = None   # start of the current visible stretch
        self.work_streak_start: float | None = None
        self.last_work: float | None = None
        self.last_work_action: str | None = None
        self.last_work_conf: float | None = None
        self.last_action: str | None = None
        self.last_conf: float | None = None
        self.camera_id: str | None = None
        self.station_id: int | None = None
        self._recent: deque = deque()          # (ts, kind) within idle_after_s
        self._work_hits: deque = deque()       # ts of WORK evidence within confirm window
        self.inactive_since: float | None = None
        self.alert_open = False
        self._alert_last_update = 0.0

    # ---- evidence -------------------------------------------------------
    def observe(self, ts: float, action: str | None, confidence: float | None,
                camera_id: str | None = None, station_id: int | None = None) -> None:
        if self.last_seen is not None and ts < self.last_seen:
            return  # late frame: never move time backwards
        kind = self.settings.evidence_kind(action, confidence)
        if self.last_seen is None or ts - self.last_seen > self.settings.tracking_lost_after_s:
            self.present_since = ts
        self.last_seen = ts
        self.last_action, self.last_conf = action, confidence
        if camera_id is not None:
            self.camera_id = camera_id
        if station_id is not None:
            self.station_id = station_id
        self._recent.append((ts, kind))
        if kind == WORK:
            if self.last_work is None or ts - self.last_work > self.settings.work_confirm_window_s:
                self.work_streak_start = ts
            self._work_hits.append(ts)
            self.last_work = ts
            self.last_work_action, self.last_work_conf = action, confidence
        self._trim(ts)

    def _trim(self, now: float) -> None:
        while self._recent and now - self._recent[0][0] > self.settings.idle_after_s:
            self._recent.popleft()
        while self._work_hits and now - self._work_hits[0] > self.settings.work_confirm_window_s:
            self._work_hits.popleft()

    def sync(self, status: Status, since: float, source: str) -> None:
        """Adopt the status stored in the database (e.g. a break started in the UI)."""
        if status == self.status and source == self.source:
            return
        self.status, self.since, self.source = status, since, source
        if status in HELD:
            self.inactive_since = None
            self._work_hits.clear()

    # ---- evaluation -----------------------------------------------------
    def _present_target(self, now: float) -> tuple[Status, float, str]:
        s = self.settings
        working = self.status == Status.WORKING
        if working and self.last_work is not None and now - self.last_work <= s.idle_after_s:
            return Status.WORKING, self.since or now, "work evidence"
        if not working and len(self._work_hits) >= s.work_confirm_n:
            start = self.work_streak_start if self.work_streak_start is not None else self._work_hits[0]
            return Status.WORKING, start, "confirmed work evidence"
        kinds = [k for t, k in self._recent if now - t <= s.idle_after_s]
        non, unc = kinds.count(NONWORK), kinds.count(UNCERTAIN)
        target = Status.IDLE if non > 0 and non >= unc else Status.UNKNOWN
        reason = ("no work evidence; present and inactive" if target == Status.IDLE
                  else "no confident evidence")
        if working:
            return target, self.last_work if self.last_work is not None else now, reason
        if self.status in (None, Status.TRACKING_LOST, Status.AWAY) and self.present_since is not None:
            return target, self.present_since, reason   # (re)appeared at this moment
        return target, self.last_seen if self.last_seen is not None else now, reason

    def evaluate(self, now: float, camera_ok: bool = True,
                 camera_down_since: float | None = None,
                 alerts_allowed: bool = True) -> tuple[list[Transition], list[AlertEvent]]:
        s = self.settings
        if self.last_seen is not None:
            self._trim(now)
        steps: list[tuple[Status, float, str]] = []
        if self.status in HELD and self.source != "ai":
            steps = []
        elif not camera_ok:
            down = camera_down_since if camera_down_since is not None else now
            steps = [(Status.CAMERA_OFFLINE, down, "camera offline or frozen")]
        elif self.last_seen is None:
            steps = []
        else:
            seen_age = now - self.last_seen
            if seen_age <= s.tracking_lost_after_s:
                steps = [self._present_target(now)]
            else:
                lost_at = (self.last_work if self.status == Status.WORKING
                           and self.last_work is not None else self.last_seen)
                steps = [(Status.TRACKING_LOST, lost_at, "operator not detected")]
                if seen_age > s.away_after_s:
                    steps.append((Status.AWAY, self.last_seen + s.away_after_s,
                                  f"not detected for {int(s.away_after_s)} s"))

        transitions: list[Transition] = []
        for status, ts, reason in steps:
            if status == self.status:
                continue
            if self.status == Status.CAMERA_OFFLINE:
                ts = now  # observation resumes now; the outage itself stays CAMERA_OFFLINE
            ts = max(ts, self.since) if self.since is not None else ts
            ts = min(ts, now)
            transitions.append(Transition(
                operator_id=self.operator_id, prev=self.status, new=status, ts=ts,
                reason=reason, confidence=self.last_work_conf if status == Status.WORKING else self.last_conf,
                action=self.last_work_action if status == Status.WORKING else self.last_action,
                camera_id=self.camera_id, station_id=self.station_id))
            self.status, self.since, self.source = status, ts, "ai"

        return transitions, self._alerts(now, alerts_allowed)

    def _alerts(self, now: float, alerts_allowed: bool) -> list[AlertEvent]:
        s = self.settings
        events: list[AlertEvent] = []
        if self.status in INACTIVE:
            if self.inactive_since is None:
                self.inactive_since = self.since if self.since is not None else now
        else:
            if self.alert_open:
                end = self.since if self.since is not None else now
                events.append(self._alert("resolve", end, f"status {self.status.value if self.status else '-'}"))
                self.alert_open = False
            self.inactive_since = None
            return events

        duration = now - (self.inactive_since if self.inactive_since is not None else now)
        if self.alert_open and not alerts_allowed:
            events.append(self._alert("resolve", now, "suppressed (break or outside shift)"))
            self.alert_open = False
        elif (not self.alert_open and alerts_allowed and self.status == Status.IDLE
              and duration >= s.inactivity_alert_after_s):
            events.append(self._alert("open", now, "no recognised work"))
            self.alert_open = True
            self._alert_last_update = now
        elif self.alert_open and now - self._alert_last_update >= 30:
            events.append(self._alert("update", now, ""))
            self._alert_last_update = now
        return events

    def _alert(self, kind: str, ts: float, reason: str) -> AlertEvent:
        start = self.inactive_since if self.inactive_since is not None else ts
        return AlertEvent(
            kind=kind, operator_id=self.operator_id, ts=ts, inactivity_start=start,
            last_action=self.last_work_action, last_action_ts=self.last_work,
            confidence=self.last_conf, status=self.status or Status.UNKNOWN,
            camera_id=self.camera_id, station_id=self.station_id,
            duration_s=max(0.0, ts - start), reason=reason)

    def snapshot(self, now: float) -> dict:
        return {
            "operator_id": self.operator_id,
            "status": self.status.value if self.status else None,
            "since": self.since,
            "source": self.source,
            "last_seen": self.last_seen,
            "last_work": self.last_work,
            "last_work_action": self.last_work_action,
            "last_action": self.last_action,
            "confidence": self.last_conf,
            "camera_id": self.camera_id,
            "station_id": self.station_id,
            "inactive_since": self.inactive_since,
            "alert_open": self.alert_open,
        }


class CameraHealth:
    """Frame freshness of one camera: offline, frozen, or AI not processing."""

    FROZEN_DIFF = 0.6  # mean absolute grey-level difference on a 32x32 thumbnail

    def __init__(self, camera_id: str, settings: Settings):
        self.camera_id = camera_id
        self.settings = settings
        self.last_frame_ts: float | None = None
        self.last_change_ts: float | None = None
        self.last_processed_ts: float | None = None
        self._thumb = None
        self.down_since: float | None = None
        self.problem: str | None = None

    def frame(self, ts: float, thumb=None) -> None:
        """Called by the reader for every decoded frame (thumb: small grey array)."""
        self.last_frame_ts = ts
        if thumb is None:
            self.last_change_ts = ts
            return
        if self._thumb is None or float(abs(thumb.astype("float32") - self._thumb).mean()) > self.FROZEN_DIFF:
            self.last_change_ts = ts
        self._thumb = thumb.astype("float32")

    def processed(self, ts: float) -> None:
        self.last_processed_ts = ts

    def evaluate(self, now: float) -> str | None:
        """Return the current problem (or None) and remember since when."""
        s = self.settings
        problem, since = None, None
        if self.last_frame_ts is None or now - self.last_frame_ts > s.camera_timeout_s:
            problem, since = "camera_offline", self.last_frame_ts
        elif self.last_change_ts is not None and now - self.last_change_ts > s.camera_frozen_s:
            problem, since = "camera_frozen", self.last_change_ts
        elif self.last_processed_ts is None or now - self.last_processed_ts > s.max_prediction_age_s:
            problem, since = "ai_stale", self.last_processed_ts
        if problem is None:
            self.down_since, self.problem = None, None
        elif self.problem != problem or self.down_since is None:
            self.problem = problem
            self.down_since = since if since is not None else now
        return problem


class Sink(Protocol):
    def transition(self, org_id: int, t: Transition) -> tuple[str, str] | None: ...
    def heartbeat(self, operator_id: int, status: Status, ts: float) -> tuple[str, str] | None: ...
    def inactivity_alert(self, org_id: int, ev: AlertEvent, severity: str) -> None: ...
    def incident(self, camera_id: str, kind: str, opened: bool, ts: float, severity: str) -> None: ...
    def suggest_break(self, org_id: int, operator_id: int, start_ts: float,
                      break_type: str = "unscheduled") -> None: ...
    def end_suggested_break(self, operator_id: int, end_ts: float) -> None: ...


@dataclass
class OperatorContext:
    org_id: int
    machine: OperatorStateMachine
    shift_start: float | None = None
    shift_end: float | None = None
    break_suggested: bool = False


class OperatorRegistry:
    """One state machine per registered operator, shared by every camera.

    Cameras call ``observe``; one ticker thread calls ``tick`` about twice a
    second, which evaluates all machines and writes to the sink. The sink returns
    the status stored in the database so manual breaks / check-outs are adopted.
    """

    def __init__(self, sink: Sink | None, settings_for: Callable[[int], Settings],
                 clock: Callable[[], float]):
        self.sink = sink
        self.settings_for = settings_for
        self.clock = clock
        self._ops: dict[int, OperatorContext] = {}
        self._cams: dict[str, CameraHealth] = {}
        self._cam_problem: dict[str, str | None] = {}
        self._lock = threading.RLock()

    def camera(self, camera_id: str, org_id: int | None = None) -> CameraHealth:
        with self._lock:
            cam = self._cams.get(camera_id)
            if cam is None:
                settings = self.settings_for(org_id) if org_id is not None else Settings.from_dict(None)
                cam = self._cams[camera_id] = CameraHealth(camera_id, settings)
            return cam

    def remove_camera(self, camera_id: str) -> None:
        with self._lock:
            self._cams.pop(camera_id, None)
            self._cam_problem.pop(camera_id, None)

    def observe(self, operator_id: int, org_id: int, ts: float, action: str | None,
                confidence: float | None, camera_id: str, station_id: int | None,
                shift: tuple[float, float] | None = None) -> None:
        with self._lock:
            ctx = self._ops.get(operator_id)
            if ctx is None:
                ctx = self._ops[operator_id] = OperatorContext(
                    org_id=org_id,
                    machine=OperatorStateMachine(operator_id, self.settings_for(org_id)))
            if shift is not None:
                ctx.shift_start, ctx.shift_end = shift
            ctx.machine.observe(ts, action, confidence, camera_id, station_id)

    def snapshot(self) -> list[dict]:
        now = self.clock()
        with self._lock:
            return [c.machine.snapshot(now) for c in self._ops.values()]

    def camera_problems(self) -> dict[str, str | None]:
        with self._lock:
            return dict(self._cam_problem)

    def _in_shift(self, ctx: OperatorContext, now: float) -> bool:
        if ctx.shift_start is None or ctx.shift_end is None:
            return False
        return ctx.shift_start <= now <= ctx.shift_end

    def tick(self, now: float | None = None) -> None:
        now = self.clock() if now is None else now
        with self._lock:
            cams = list(self._cams.values())
            ops = list(self._ops.items())
        for cam in cams:
            problem = cam.evaluate(now)
            previous = self._cam_problem.get(cam.camera_id)
            if problem != previous:
                sev = cam.settings.technical_alert_severity
                if previous and self.sink:
                    self.sink.incident(cam.camera_id, previous, False, now, sev)
                if problem and self.sink:
                    self.sink.incident(cam.camera_id, problem, True, cam.down_since or now, sev)
                self._cam_problem[cam.camera_id] = problem
        for operator_id, ctx in ops:
            self._tick_operator(ctx, now)

    def _tick_operator(self, ctx: OperatorContext, now: float) -> None:
        m = ctx.machine
        s = m.settings
        cam = self._cams.get(m.camera_id) if m.camera_id else None
        camera_ok, down_since = True, None
        if cam is not None and cam.problem:
            camera_ok, down_since = False, cam.down_since
        in_shift = self._in_shift(ctx, now)
        on_break = m.status == Status.ON_BREAK or s.scheduled_break_at(now) is not None
        allowed = (in_shift or not s.suppress_alerts_outside_shift) and not (
            s.suppress_alerts_on_break and on_break)
        transitions, alerts = m.evaluate(now, camera_ok, down_since, allowed)

        # Scheduled end of shift: not seen for a while after the shift ended.
        if (ctx.shift_end is not None and now > ctx.shift_end + s.shift_grace_s
                and m.status in (Status.AWAY, Status.TRACKING_LOST)
                and m.last_seen is not None and now - m.last_seen > s.away_after_s):
            ts = max(ctx.shift_end, m.since or ctx.shift_end)
            transitions.append(Transition(m.operator_id, m.status, Status.SHIFT_ENDED, ts,
                                          "shift ended and operator left", source="schedule",
                                          camera_id=m.camera_id, station_id=m.station_id))
            m.status, m.since, m.source = Status.SHIFT_ENDED, ts, "schedule"

        if self.sink is None:
            return
        stored = None
        for t in transitions:
            stored = self.sink.transition(ctx.org_id, t)
        if not transitions and m.status is not None:
            stored = self.sink.heartbeat(m.operator_id, m.status, self._evidence_ts(m, now))
        if stored is not None:
            status, source = stored
            try:
                m.sync(Status(status), m.since if m.since is not None else now, source)
            except ValueError:
                pass
        for ev in alerts:
            self.sink.inactivity_alert(ctx.org_id, ev, s.inactivity_alert_severity)

        # Break suggestion: away during the shift for long enough.
        if (m.status == Status.AWAY and in_shift and not ctx.break_suggested
                and m.last_seen is not None and now - m.last_seen >= s.break_suggest_after_s):
            start = m.since or m.last_seen
            kind = "scheduled" if s.scheduled_break_at(start) else "unscheduled"
            self.sink.suggest_break(ctx.org_id, m.operator_id, start, kind)
            ctx.break_suggested = True
        elif ctx.break_suggested and m.status not in (Status.AWAY, Status.TRACKING_LOST):
            self.sink.end_suggested_break(m.operator_id, m.since or now)
            ctx.break_suggested = False

    @staticmethod
    def _evidence_ts(m: OperatorStateMachine, now: float) -> float:
        """Time up to which the current status is confirmed by evidence."""
        if m.status == Status.WORKING:
            return m.last_work if m.last_work is not None else now
        if m.status in INACTIVE:
            return m.last_seen if m.last_seen is not None else now
        return now  # absence / camera problem / held: confirmed while this process runs


def iter_statuses() -> Iterable[str]:
    return (s.value for s in Status)
