// Stream router tests (streams.js, live-streams.js) against a fake AI server:
// camera registry, MJPEG / snapshot piping, raw feed refusals, events, health,
// the viewer camera-access gate and cutting open streams on revoke.
import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { startApi, startDatabase, startFakeAi } from "../support/stack.mjs"
import { Client } from "../support/client.mjs"

let db, ai, api, admin, viewer, org
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

before(async () => {
  db = await startDatabase()
  ai = await startFakeAi()
  api = await startApi(db.env, { AI_SERVER_URL: ai.url })
  admin = new Client(api.base)
  const r = await admin.register("Stream Org", "stream-admin@example.com")
  org = r.data.user.organization.id
  viewer = await admin.inviteViewer("stream-viewer@example.com")
})

after(async () => {
  await api?.stop()
  await ai?.stop()
  await db?.stop()
})

describe("camera registry", () => {
  test("create: validation, SSRF guard, duplicate", async () => {
    let r = await admin.req("POST", "/api/stream/cameras", { id: "bad/id", source: "rtsp://10.0.0.5/a" })
    assert.equal(r.status, 400)
    r = await admin.req("POST", "/api/stream/cameras", { id: "c1", source: "file:///etc/passwd" })
    assert.equal(r.status, 400)
    r = await admin.req("POST", "/api/stream/cameras", { id: "c1", source: "rtsp://169.254.169.254/a" })
    assert.equal(r.status, 400)
    r = await admin.req("POST", "/api/stream/cameras", { id: "c1", source: "rtsp://10.0.0.5/a", label: "Line 1", zone: [0, 0, 10, 10] })
    assert.equal(r.status, 201, JSON.stringify(r.data))
    assert.equal(r.data.camera.connected, true)
    assert.equal(r.data.camera.source, "rtsp://10.0.0.5/a", "the admin sees the source")
    assert.ok(ai.state.cameras.has(`o${org}_c1`), "registered on the AI server under the org-scoped id")
    r = await admin.req("POST", "/api/stream/cameras", { id: "c1", source: "rtsp://10.0.0.5/b" })
    assert.equal(r.status, 409)
    r = await admin.req("POST", "/api/stream/cameras", { id: "usb0", source: "0" })
    assert.equal(r.status, 201)
    assert.equal(ai.state.cameras.get(`o${org}_usb0`).source, "0")
  })
  test("list re-registers cameras the AI server forgot", async () => {
    ai.state.cameras.delete(`o${org}_c1`)
    const r = await admin.req("GET", "/api/stream/cameras")
    assert.equal(r.data.ai_server, "online")
    assert.equal(r.data.cameras.length, 2)
    assert.ok(ai.state.cameras.has(`o${org}_c1`))
  })
  test("list while the AI server is down", async () => {
    ai.state.down = true
    const r = await admin.req("GET", "/api/stream/cameras")
    ai.state.down = false
    assert.equal(r.data.ai_server, "offline")
    assert.ok(r.data.cameras.every((c) => c.connected === false))
  })
  test("read one", async () => {
    let r = await admin.req("GET", "/api/stream/cameras/c1")
    assert.equal(r.data.camera.id, "c1")
    r = await admin.req("GET", "/api/stream/cameras/nope")
    assert.equal(r.status, 404)
    r = await admin.req("GET", "/api/stream/cameras/..%2F..%2Fetc")
    assert.equal(r.status, 404)
  })
  test("update", async () => {
    let r = await admin.req("PUT", "/api/stream/cameras/c1", { colour: "red" })
    assert.equal(r.status, 400)
    r = await admin.req("PUT", "/api/stream/cameras/c1", { source: "rtsp://127.0.0.1/a" })
    assert.equal(r.status, 400)
    r = await admin.req("PUT", "/api/stream/cameras/c1", { label: "usb0" })
    assert.equal(r.status, 409)
    r = await admin.req("PUT", "/api/stream/cameras/c1", { source: "rtsp://10.0.0.8/a", location: "Hall", notes: null })
    assert.equal(r.status, 200, JSON.stringify(r.data))
    assert.equal(ai.state.cameras.get(`o${org}_c1`).source, "rtsp://10.0.0.8/a")
    r = await admin.req("PUT", "/api/stream/cameras/nope", { label: "x" })
    assert.equal(r.status, 404)
  })
})

describe("video", () => {
  test("MJPEG stream and snapshot are piped from the AI server", async () => {
    let r = await admin.req("GET", "/api/stream/video/c1", undefined, { stream: true })
    assert.equal(r.status, 200)
    assert.match(r.headers.get("content-type"), /multipart\/x-mixed-replace/)
    assert.equal(r.headers.get("cache-control"), "no-store")
    r = await admin.req("GET", "/api/stream/snapshot/c1")
    assert.equal(r.status, 200)
    assert.equal(r.headers.get("content-type"), "image/jpeg")
  })
  test("restarts a camera the AI server lost before piping", async () => {
    ai.state.cameras.delete(`o${org}_c1`)
    const r = await admin.req("GET", "/api/stream/snapshot/c1")
    assert.equal(r.status, 200)
    assert.ok(ai.state.cameras.has(`o${org}_c1`))
  })
  test("upstream 404 and AI server down", async () => {
    const real = ai.state.cameras.get(`o${org}_c1`)
    let r = await admin.req("GET", "/api/stream/video/nope")
    assert.equal(r.status, 404)
    ai.state.down = true
    r = await admin.req("GET", "/api/stream/snapshot/c1")
    ai.state.down = false
    assert.equal(r.status, 502)
    ai.state.cameras.set(`o${org}_c1`, real)
  })
  test("AI server unreachable", async () => {
    const solo = await startApi(db.env, { AI_SERVER_URL: "http://127.0.0.1:9" })
    try {
      const c = new Client(solo.base)
      await c.login("stream-admin@example.com")
      let r = await c.req("GET", "/api/stream/video/c1")
      assert.equal(r.status, 503)
      r = await c.req("GET", "/api/stream/events")
      assert.equal(r.status, 503)
      r = await c.req("GET", "/api/stream/events/c1")
      assert.equal(r.status, 503)
      r = await c.req("GET", "/api/stream/health")
      assert.equal(r.data.status, "offline")
    } finally {
      await solo.stop()
    }
  })
  test("raw feed: admin only, network sources only, ffmpeg failure is a 502", async () => {
    let r = await viewer.req("GET", "/api/stream/rtsp/c1")
    assert.equal(r.status, 403)
    r = await admin.req("GET", "/api/stream/rtsp/usb0")
    assert.equal(r.status, 400)
    r = await admin.req("GET", "/api/stream/rtsp/nope")
    assert.equal(r.status, 404)
    await db.db.query("UPDATE cameras SET stream_url = 'http://127.0.0.1:9/none' WHERE name = 'c1'")
    // ffmpeg cannot open the source: the response is refused or ended, never left open.
    r = await admin.req("GET", "/api/stream/rtsp/c1")
    assert.ok([200, 502].includes(r.status))
    assert.equal(r.text.includes("\xff\xd8"), false)
  })
})

describe("events and health", () => {
  test("events are limited to the organization's cameras and use camera names", async () => {
    ai.state.events.push({ camera_id: `o${org}_c1`, type: "cycle" }, { camera_id: "o999_other", type: "cycle" })
    let r = await admin.req("GET", "/api/stream/events")
    assert.deepEqual(r.data.events, [{ camera_id: "c1", type: "cycle" }])
    r = await admin.req("GET", "/api/stream/events/c1")
    assert.equal(r.data.camera_id, "c1")
    assert.equal(r.data.events.length, 1)
    r = await admin.req("GET", "/api/stream/events/nope")
    assert.equal(r.status, 404)
  })
  test("health counts only this organization", async () => {
    ai.state.cameras.set("o999_other", { id: "o999_other", connected: true })
    const r = await admin.req("GET", "/api/stream/health")
    assert.equal(r.data.status, "ok")
    assert.equal(r.data.cameras_total, 2)
    assert.equal(r.data.db_enabled, true)
    assert.ok(r.data.cameras_connected <= 2)
  })
})

describe("viewer camera access", () => {
  test("refused until granted, open stream cut on revoke", async () => {
    let r = await viewer.req("GET", "/api/stream/cameras")
    assert.equal(r.status, 403)
    r = await admin.req("PATCH", `/api/users/${viewer.user.id}`, { can_view_cameras: true })
    assert.equal(r.status, 200, JSON.stringify(r.data))
    r = await viewer.req("GET", "/api/stream/cameras")
    assert.equal(r.status, 200)
    assert.ok(r.data.cameras.every((c) => !("source" in c)), "viewers never see camera sources")

    ai.state.streamFrames = 0 // endless stream
    const res = await fetch(`${api.base}/api/stream/video/usb0`, { headers: { Cookie: viewer.cookieHeader() } })
    assert.equal(res.status, 200)
    const reader = res.body.getReader()
    await reader.read()
    await admin.req("PATCH", `/api/users/${viewer.user.id}`, { can_view_cameras: false })
    let ended = false
    const deadline = Date.now() + 5000
    while (!ended && Date.now() < deadline) {
      const chunk = await Promise.race([reader.read().catch(() => ({ done: true })), wait(1000).then(() => ({}))])
      ended = chunk.done === true
    }
    ai.state.streamFrames = 2
    assert.ok(ended, "the open stream ended when access was revoked")
    r = await viewer.req("GET", "/api/stream/video/usb0")
    assert.equal(r.status, 403)
  })
})

describe("delete", () => {
  test("removes from the database and the AI server", async () => {
    let r = await admin.req("DELETE", "/api/stream/cameras/usb0")
    assert.equal(r.data.removed, "usb0")
    assert.ok(!ai.state.cameras.has(`o${org}_usb0`))
    r = await admin.req("DELETE", "/api/stream/cameras/usb0")
    assert.equal(r.status, 404)
  })
})
