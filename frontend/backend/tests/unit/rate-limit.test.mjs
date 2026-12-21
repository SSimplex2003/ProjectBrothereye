import { test } from "node:test"
import assert from "node:assert/strict"
import { SlidingWindowLimiter, sendTooMany } from "../../auth/rate-limit.js"

test("SlidingWindowLimiter: limits per key, frees as the window slides", () => {
  const l = new SlidingWindowLimiter({ max: 2, windowSeconds: 10 })
  const t = 1_000_000
  assert.equal(l.retryAfter("a", t), 0)
  l.record("a", t)
  l.record("a", t + 1000)
  assert.equal(l.retryAfter("a", t + 2000), 8)
  assert.equal(l.retryAfter("b", t + 2000), 0)
  assert.equal(l.retryAfter("a", t + 10_000), 0, "oldest hit left the window")
  l.reset("a")
  assert.equal(l.events.has("a"), false)
  l.record("c", t)
  l.sweep(t + 20_000)
  assert.equal(l.events.size, 0)
})

test("sendTooMany sets Retry-After and answers 429", () => {
  const res = { headers: {}, setHeader(k, v) { this.headers[k] = v }, status(s) { this.code = s; return this }, json(b) { this.body = b; return this } }
  sendTooMany(res, 7)
  assert.equal(res.headers["Retry-After"], "7")
  assert.equal(res.code, 429)
  assert.equal(res.body.retry_after, 7)
})
