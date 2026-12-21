"""Temporary track ids vs permanent operator identities.

The tracker (ByteTrack inside ultralytics) hands out *temporary* ids that change
whenever a person is occluded, leaves the frame or the process restarts. The old
code turned every one of them into a new permanent operator, which is why one
person became six. Here:

* The AI never creates a permanent operator. Operators are registered by an
  administrator (``operators`` table); the AI only *attributes* tracks to them.
* A track is attributed only by a verified method with enough confidence.
  Phase 1 method ``station_assignment``: the workstation's camera zone contains
  exactly one person and exactly one registered operator is planned on that
  workstation for the current shift. Phase 2 adds face / body re-identification
  through the same ``Matcher`` interface.
* An attribution is sticky for the life of the track, so a second person walking
  into view does not steal it. If it is ambiguous, the track stays unidentified
  (no guessing).
"""
from __future__ import annotations

import logging
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Protocol

log = logging.getLogger(__name__)


@dataclass(frozen=True)
class Assignment:
    operator_id: int
    operator_name: str
    org_id: int
    station_id: int | None
    shift_start: float | None
    shift_end: float | None


@dataclass
class Attribution:
    assignment: Assignment
    method: str
    confidence: float
    since: float


class AssignmentSource(Protocol):
    def assignments_for_camera(self, camera_id: str, now: float) -> list[Assignment]: ...


class Matcher(Protocol):
    """Biometric matcher (Phase 2). Returns (operator_id, confidence) or None."""
    def match(self, camera_id: str, track_id: int, crop) -> tuple[int, float] | None: ...


class CachedAssignments:
    """Caches the database lookup so it runs at most every ``ttl`` seconds per camera."""

    def __init__(self, source: AssignmentSource, ttl: float = 30.0,
                 clock: Callable[[], float] = time.time):
        self._source, self._ttl, self._clock = source, ttl, clock
        self._cache: dict[str, tuple[float, list[Assignment]]] = {}
        self._lock = threading.Lock()

    def get(self, camera_id: str) -> list[Assignment]:
        now = self._clock()
        with self._lock:
            hit = self._cache.get(camera_id)
            if hit and now - hit[0] < self._ttl:
                return hit[1]
        try:
            rows = self._source.assignments_for_camera(camera_id, now)
        except Exception as exc:
            log.warning("Assignment lookup failed for %s: %s", camera_id, exc)
            rows = hit[1] if hit else []
        with self._lock:
            self._cache[camera_id] = (now, rows)
        return rows


class IdentityResolver:
    """Per camera: maps live temporary track ids to registered operators."""

    def __init__(self, camera_id: str, assignments: Callable[[], list[Assignment]],
                 assignment_confidence: float = 0.9, min_confidence: float = 0.85,
                 forget_after_s: float = 2.0, matcher: Matcher | None = None):
        self.camera_id = camera_id
        self._assignments = assignments
        self._assign_conf = assignment_confidence
        self._min_conf = min_confidence
        self._forget = forget_after_s
        self._matcher = matcher
        self._bound: dict[int, Attribution] = {}
        self._last_seen: dict[int, float] = {}

    def resolve(self, track_ids: list[int], now: float,
                crops: dict | None = None) -> dict[int, Attribution | None]:
        """``track_ids``: tracks inside the workstation zone in this frame."""
        for tid in track_ids:
            self._last_seen[tid] = now
        for tid in [t for t, ts in self._last_seen.items() if now - ts > self._forget]:
            self._last_seen.pop(tid, None)
            self._bound.pop(tid, None)

        assignments = self._assignments()
        valid_ids = {a.operator_id for a in assignments}
        # An attribution is dropped if the operator is no longer planned here.
        for tid in [t for t, a in self._bound.items() if a.assignment.operator_id not in valid_ids]:
            self._bound.pop(tid, None)
        taken = {a.assignment.operator_id for a in self._bound.values()}

        if self._matcher is not None and crops:
            by_id = {a.operator_id: a for a in assignments}
            for tid in track_ids:
                if tid in self._bound or tid not in crops:
                    continue
                hit = self._matcher.match(self.camera_id, tid, crops[tid])
                if hit and hit[1] >= self._min_conf and hit[0] in by_id and hit[0] not in taken:
                    self._bound[tid] = Attribution(by_id[hit[0]], "biometric", hit[1], now)
                    taken.add(hit[0])

        unbound = [t for t in track_ids if t not in self._bound]
        free = [a for a in assignments if a.operator_id not in taken]
        if (len(track_ids) == 1 and len(unbound) == 1 and len(free) == 1
                and len(assignments) == 1 and self._assign_conf >= self._min_conf):
            self._bound[unbound[0]] = Attribution(free[0], "station_assignment",
                                                  self._assign_conf, now)

        return {tid: self._bound.get(tid) for tid in track_ids}

    def bound(self) -> dict[int, Attribution]:
        return dict(self._bound)
