// auth/rate-limit.js - in-memory sliding-window rate limiter.
// Each key keeps the timestamps of its recent events; an event is allowed while
// fewer than `max` events fall inside the last `windowSeconds`. State is per
// process, so limits reset when the backend restarts and are not shared between
// several backend instances.

export class SlidingWindowLimiter {
  constructor({ max, windowSeconds }) {
    this.max = max
    this.windowMs = windowSeconds * 1000
    this.events = new Map() // key -> number[] (ms timestamps, oldest first)
  }

  #prune(key, now) {
    const list = this.events.get(key)
    if (!list) return []
    while (list.length && now - list[0] >= this.windowMs) list.shift()
    if (!list.length) this.events.delete(key)
    return list
  }

  /** Seconds until the key may act again; 0 when it is not limited. */
  retryAfter(key, now = Date.now()) {
    const list = this.#prune(key, now)
    if (list.length < this.max) return 0
    return Math.max(1, Math.ceil((list[0] + this.windowMs - now) / 1000))
  }

  record(key, now = Date.now()) {
    this.#prune(key, now)
    const list = this.events.get(key) ?? []
    list.push(now)
    this.events.set(key, list)
  }

  reset(key) {
    this.events.delete(key)
  }

  /** Drop keys whose events have all expired (called periodically). */
  sweep(now = Date.now()) {
    for (const key of this.events.keys()) this.#prune(key, now)
  }
}

export function sendTooMany(res, retryAfterSeconds) {
  res.setHeader("Retry-After", String(retryAfterSeconds))
  return res.status(429).json({ error: "Too many attempts. Try again later.", retry_after: retryAfterSeconds })
}
