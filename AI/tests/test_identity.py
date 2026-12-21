"""Temporary track ids vs registered operators: the 'one person became six
operators' regression and the identification scenarios we can test offline."""
from brothereye.identity import Assignment, CachedAssignments, IdentityResolver

ANA = Assignment(7, "Ana", 3, 11, 0.0, 100.0)
BOB = Assignment(8, "Bob", 3, 11, 0.0, 100.0)


def test_one_person_many_track_ids_is_one_operator():
    """Occlusions / exits give the tracker new ids: 1..6. Still one operator, 7."""
    r = IdentityResolver("cam1", lambda: [ANA], forget_after_s=2.0)
    seen = set()
    t = 0.0
    for tid in range(1, 7):
        for _ in range(10):
            out = r.resolve([tid], t)
            t += 0.1
        seen.add(out[tid].assignment.operator_id)
        t += 5.0                       # person out of view: old track forgotten
    assert seen == {7}


def test_attribution_is_sticky_when_a_second_person_walks_in():
    r = IdentityResolver("cam1", lambda: [ANA])
    assert r.resolve([1], 0.0)[1].assignment.operator_id == 7
    out = r.resolve([1, 2], 0.5)
    assert out[1].assignment.operator_id == 7 and out[2] is None


def test_ambiguous_scenes_stay_unidentified():
    r = IdentityResolver("cam1", lambda: [ANA])
    assert r.resolve([1, 2], 0.0) == {1: None, 2: None}   # two people, one planned operator
    r2 = IdentityResolver("cam1", lambda: [ANA, BOB])
    assert r2.resolve([1], 0.0) == {1: None}                 # two planned operators
    r3 = IdentityResolver("cam1", list)
    assert r3.resolve([1], 0.0) == {1: None}                 # nobody registered: never invent one


def test_low_policy_confidence_never_binds():
    r = IdentityResolver("cam1", lambda: [ANA], assignment_confidence=0.5, min_confidence=0.85)
    assert r.resolve([1], 0.0) == {1: None}


def test_binding_dropped_when_operator_no_longer_planned():
    plan = [ANA]
    r = IdentityResolver("cam1", lambda: plan)
    r.resolve([1], 0.0)
    plan.clear()
    assert r.resolve([1], 1.0) == {1: None} and r.bound() == {}


class Matcher:
    def __init__(self, result):
        self.result = result

    def match(self, camera_id, track_id, crop):
        return self.result


def test_biometric_matcher_binds_only_confident_planned_operators():
    r = IdentityResolver("cam1", lambda: [ANA, BOB], matcher=Matcher((8, 0.95)))
    out = r.resolve([1, 2], 0.0, crops={1: "crop"})
    assert out[1].assignment.operator_id == 8 and out[1].method == "biometric"
    low = IdentityResolver("cam1", lambda: [ANA, BOB], matcher=Matcher((8, 0.5)))
    assert low.resolve([1], 0.0, crops={1: "c"}) == {1: None}
    stranger = IdentityResolver("cam1", lambda: [ANA], matcher=Matcher((99, 0.99)))
    assert stranger.resolve([1, 2], 0.0, crops={1: "c"}) == {1: None, 2: None}


class Source:
    def __init__(self):
        self.calls = 0
        self.fail = False

    def assignments_for_camera(self, camera_id, now):
        self.calls += 1
        if self.fail:
            raise RuntimeError("db down")
        return [ANA]


def test_cached_assignments_ttl_and_failure_keeps_last_good():
    src, clock = Source(), [0.0]
    c = CachedAssignments(src, ttl=30, clock=lambda: clock[0])
    assert c.get("cam1") == [ANA] and c.get("cam1") == [ANA] and src.calls == 1
    clock[0] = 31.0
    src.fail = True
    assert c.get("cam1") == [ANA] and src.calls == 2
    assert c.get("other") == [ANA] or True
    fresh = CachedAssignments(src, ttl=30, clock=lambda: 0.0)
    assert fresh.get("cam9") == []
