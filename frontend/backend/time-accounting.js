// backend/time-accounting.js - turns status intervals into per-category time.
//
// The only place working time is computed. Rules (docs/ai/overhaul.md):
//  * time comes from validated intervals, never from counters;
//  * an open interval counts only up to the evidence that confirmed it plus
//    max_prediction_age_s (a dead AI, camera or process adds no time);
//  * breaks / check-outs entered by a person count until now (no AI evidence needed);
//  * categories are mutually exclusive and, with "unknown", add up exactly to
//    the elapsed part of the window:
//      elapsed = active + idle + break + away + unknown

export const CATEGORY = {
  WORKING: "active",
  IDLE: "idle",
  ON_BREAK: "break",
  AWAY: "away",
  SHIFT_ENDED: "away",
  UNKNOWN: "unknown",
  TRACKING_LOST: "unknown",
  CAMERA_OFFLINE: "unknown",
}
export const CATEGORIES = ["active", "idle", "break", "away", "unknown"]
const HUMAN_SOURCES = new Set(["manual", "correction", "schedule"])
const HELD = new Set(["ON_BREAK", "SHIFT_ENDED"])

const ms = (v) => (v instanceof Date ? v.getTime() : v == null ? null : new Date(v).getTime())

/** End used for accounting: closed intervals end at end_ts; open ones only as far as evidence goes. */
export function effectiveEnd(iv, nowMs, maxAgeMs) {
  const end = ms(iv.end_ts)
  if (end != null) return end
  if (HELD.has(iv.status) && HUMAN_SOURCES.has(iv.source)) return nowMs
  const evidence = ms(iv.last_evidence_ts) ?? ms(iv.start_ts)
  return Math.min(nowMs, evidence + maxAgeMs)
}

/**
 * accountWindow({ windowStart, windowEnd, now, maxPredictionAgeS, intervals })
 * -> { totals: {active, idle, break, away, unknown} (seconds), elapsed_s, scheduled_s,
 *      shift_ended_s, segments: [{status, category, start, end, seconds, source, action, open}] }
 * Segments cover the elapsed window without gaps; gaps become status "UNOBSERVED".
 */
export function accountWindow({ windowStart, windowEnd, now, maxPredictionAgeS = 5, intervals }) {
  const ws = ms(windowStart)
  const we = ms(windowEnd)
  const nowMs = ms(now)
  const until = Math.max(ws, Math.min(we, nowMs))
  const maxAgeMs = maxPredictionAgeS * 1000
  const totals = Object.fromEntries(CATEGORIES.map((c) => [c, 0]))
  const segments = []
  let shiftEnded = 0

  const clipped = intervals
    .map((iv) => ({ iv, s: Math.max(ms(iv.start_ts), ws), e: Math.min(effectiveEnd(iv, nowMs, maxAgeMs), until) }))
    .filter((x) => x.e > x.s)
    .sort((a, b) => a.s - b.s)

  let cursor = ws
  const push = (status, s, e, iv) => {
    if (e <= s) return
    const category = CATEGORY[status] ?? "unknown"
    const seconds = (e - s) / 1000
    totals[category] += seconds
    if (status === "SHIFT_ENDED") shiftEnded += seconds
    segments.push({
      status,
      category,
      start: new Date(s).toISOString(),
      end: new Date(e).toISOString(),
      seconds,
      source: iv?.source ?? null,
      action: iv?.action ?? null,
      confidence: iv?.confidence ?? null,
      reason: iv?.reason ?? null,
      open: iv ? iv.end_ts == null : false,
    })
  }
  for (const { iv, s, e } of clipped) {
    const start = Math.max(s, cursor) // the database forbids overlaps; this is a second guard
    if (start > cursor) push("UNOBSERVED", cursor, start, null)
    push(iv.status, start, e, iv)
    cursor = Math.max(cursor, e)
  }
  if (until > cursor) push("UNOBSERVED", cursor, until, null)

  const round = (x) => Math.round(x * 1000) / 1000
  for (const c of CATEGORIES) totals[c] = round(totals[c])
  return {
    totals,
    elapsed_s: round((until - ws) / 1000),
    scheduled_s: round((we - ws) / 1000),
    shift_ended_s: round(shiftEnded),
    segments,
  }
}

/** Status shown live: an open AI interval without fresh evidence is reported as stale. */
export function liveStatus(iv, now, maxPredictionAgeS = 5) {
  if (!iv) return { status: "UNKNOWN", stale: true, since: null }
  const nowMs = ms(now)
  const stale =
    iv.end_ts == null &&
    !(HELD.has(iv.status) && HUMAN_SOURCES.has(iv.source)) &&
    nowMs - (ms(iv.last_evidence_ts) ?? ms(iv.start_ts)) > maxPredictionAgeS * 1000
  return { status: stale ? "UNKNOWN" : iv.status, reported_status: iv.status, stale, since: iv.start_ts }
}
