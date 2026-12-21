import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { accountWindow, effectiveEnd, liveStatus, CATEGORIES } from "../../time-accounting.js"

const T = (s) => new Date(Date.UTC(2026, 11, 21, 8, 0, 0) + s * 1000).toISOString()
const iv = (status, a, b, extra = {}) => ({ status, start_ts: T(a), end_ts: b == null ? null : T(b), last_evidence_ts: b == null ? T(a) : T(b), source: "ai", ...extra })
const sum = (t) => CATEGORIES.reduce((x, c) => x + t[c], 0)

describe("accountWindow", () => {
  test("categories are exclusive and add up to the elapsed window", () => {
    const r = accountWindow({
      windowStart: T(0),
      windowEnd: T(3600),
      now: T(4000),
      intervals: [
        iv("WORKING", 0, 1000),
        iv("IDLE", 1000, 1200),
        iv("ON_BREAK", 1200, 2100, { source: "manual" }),
        iv("AWAY", 2100, 2200),
        iv("CAMERA_OFFLINE", 2500, 2600),
        iv("WORKING", 2600, 3600),
      ],
    })
    assert.deepEqual(r.totals, { active: 2000, idle: 200, break: 900, away: 100, unknown: 400 })
    assert.equal(sum(r.totals), r.elapsed_s)
    assert.equal(r.elapsed_s, 3600)
    assert.ok(r.segments.some((s) => s.status === "UNOBSERVED" && s.seconds === 300))
  })

  test("a stale open WORKING interval stops at its last evidence + max age", () => {
    const r = accountWindow({
      windowStart: T(0),
      windowEnd: T(28800),
      now: T(7200),
      maxPredictionAgeS: 5,
      intervals: [{ status: "WORKING", start_ts: T(0), end_ts: null, last_evidence_ts: T(600), source: "ai" }],
    })
    assert.equal(r.totals.active, 605, "AI stopped at 600 s: no working time after 605 s")
    assert.equal(r.totals.unknown, 7200 - 605)
    assert.equal(sum(r.totals), 7200)
  })

  test("a manual break stays open until now without AI evidence", () => {
    const r = accountWindow({
      windowStart: T(0),
      windowEnd: T(3600),
      now: T(1800),
      intervals: [iv("WORKING", 0, 1000), { status: "ON_BREAK", start_ts: T(1000), end_ts: null, last_evidence_ts: T(1000), source: "manual" }],
    })
    assert.equal(r.totals.break, 800)
    assert.equal(r.segments.at(-1).open, true)
  })

  test("intervals are clipped to the window and overlaps never double count", () => {
    const r = accountWindow({
      windowStart: T(100),
      windowEnd: T(200),
      now: T(1000),
      intervals: [iv("WORKING", 0, 150), iv("IDLE", 140, 300)],
    })
    assert.equal(r.totals.active, 50)
    assert.equal(r.totals.idle, 50)
    assert.equal(sum(r.totals), 100)
  })

  test("shift ended counts as away and is reported separately; future is not elapsed", () => {
    const r = accountWindow({
      windowStart: T(0),
      windowEnd: T(1000),
      now: T(600),
      intervals: [iv("WORKING", 0, 400), { ...iv("SHIFT_ENDED", 400, null), source: "manual" }],
    })
    assert.equal(r.totals.away, 200)
    assert.equal(r.shift_ended_s, 200)
    assert.equal(r.elapsed_s, 600)
    assert.equal(r.scheduled_s, 1000)
  })

  test("window entirely in the future, unknown statuses and empty input", () => {
    const r = accountWindow({ windowStart: T(100), windowEnd: T(200), now: T(0), intervals: [] })
    assert.equal(r.elapsed_s, 0)
    assert.deepEqual(r.segments, [])
    const odd = accountWindow({ windowStart: T(0), windowEnd: T(10), now: T(10), intervals: [iv("MYSTERY", 0, 10)] })
    assert.equal(odd.totals.unknown, 10)
  })
})

describe("effectiveEnd and liveStatus", () => {
  test("open AI interval is capped; human-held one is not", () => {
    const now = Date.parse(T(100))
    assert.equal(effectiveEnd({ status: "IDLE", start_ts: T(0), end_ts: null, last_evidence_ts: null, source: "ai" }, now, 5000), Date.parse(T(5)))
    assert.equal(effectiveEnd({ status: "SHIFT_ENDED", start_ts: T(0), end_ts: null, source: "schedule" }, now, 5000), now)
  })
  test("stale and fresh", () => {
    assert.equal(liveStatus(null, T(0)).status, "UNKNOWN")
    const open = { status: "WORKING", start_ts: T(0), end_ts: null, last_evidence_ts: T(97), source: "ai" }
    assert.deepEqual(liveStatus(open, T(100), 5).status, "WORKING")
    const s = liveStatus(open, T(200), 5)
    assert.equal(s.status, "UNKNOWN")
    assert.equal(s.reported_status, "WORKING")
    assert.equal(s.stale, true)
    assert.equal(liveStatus({ ...open, status: "ON_BREAK", source: "manual" }, T(9999), 5).stale, false)
  })
})
