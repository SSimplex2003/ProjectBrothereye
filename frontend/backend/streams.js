// backend/streams.js - everything that touches camera video, scoped to the camera's owner.
//
// The browser never talks to the AI server (it listens on 127.0.0.1 and wants a
// shared token) or to a camera. It asks this router, which:
//   1. checks the signed-in user owns the camera (cameras.owner_user_id),
//   2. then relays the AI server's API / MJPEG stream, adding X-BrotherEye-Token,
//      or transcodes the camera's own RTSP feed with ffmpeg.
// A camera that belongs to someone else answers 404, exactly like one that does
// not exist, so names of other users' cameras cannot be probed.

import http from "node:http"
import https from "node:https"
import express from "express"
import ffmpeg from "fluent-ffmpeg"
import ffmpegStatic from "ffmpeg-static"
import { z } from "zod"

ffmpeg.setFfmpegPath(ffmpegStatic)

const AI_URL = new URL(process.env.AI_SERVER_URL || "http://127.0.0.1:5000")
const AI_TOKEN = process.env.AI_SERVER_TOKEN || ""
if (AI_TOKEN.length < 32) {
  console.warn("[Streams] AI_SERVER_TOKEN is not set (32+ chars) - the AI server will refuse every request.")
}

// Camera names double as the AI server's camera id and appear in URLs.
export const CAMERA_NAME = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,63}$/
// Sources the AI server / ffmpeg may open: network cameras or a local device index.
const SOURCE = /^(rtsps?|https?):\/\/[^\s]{1,2000}$/i

const cameraCreate = z
  .object({
    id: z.string().trim().regex(CAMERA_NAME, "Camera ID: letters, digits, space, _ . - (max 64)"),
    source: z.union([
      z.string().trim().regex(SOURCE, "Source must be an rtsp://, rtsps://, http:// or https:// URL"),
      z.number().int().min(0).max(9),
      z.string().regex(/^[0-9]$/).transform(Number),
    ]),
    label: z.string().trim().max(100).optional(),
    zone: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
  })
  .strict()

const cameraUpdate = z
  .object({
    source: cameraCreate.shape.source.optional(),
    label: z.string().trim().regex(CAMERA_NAME).optional(),
    location: z.string().trim().max(200).nullable().optional(),
    notes: z.string().trim().max(2000).nullable().optional(),
  })
  .strict()

// ---------------------------------------------------------------------------
// AI server client
// ---------------------------------------------------------------------------

function aiHeaders(extra = {}) {
  return { "X-BrotherEye-Token": AI_TOKEN, ...extra }
}

/** JSON call to the AI server. Resolves to { ok, status, data } and never throws. */
async function aiJson(method, path, body, timeoutMs = 4000) {
  try {
    const res = await fetch(new URL(path, AI_URL), {
      method,
      headers: aiHeaders(body ? { "Content-Type": "application/json" } : {}),
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    })
    const data = await res.json().catch(() => ({}))
    return { ok: res.ok, status: res.status, data }
  } catch {
    return { ok: false, status: 503, data: {} }
  }
}

/** Streams an AI server response (MJPEG or JPEG) straight to the client. */
function aiPipe(path, res) {
  const client = AI_URL.protocol === "https:" ? https : http
  const upstream = client.get(new URL(path, AI_URL), { headers: aiHeaders() }, (up) => {
    if (up.statusCode !== 200) {
      up.resume()
      if (!res.headersSent) res.status(up.statusCode === 404 ? 404 : 502).json({ error: "Stream unavailable" })
      return
    }
    res.status(200)
    res.setHeader("Content-Type", up.headers["content-type"] || "application/octet-stream")
    res.setHeader("Cache-Control", "no-store")
    res.setHeader("X-Content-Type-Options", "nosniff")
    up.pipe(res)
  })
  upstream.on("error", () => {
    if (!res.headersSent) res.status(503).json({ error: "AI server unavailable" })
    else res.end()
  })
  res.on("close", () => upstream.destroy())
}

const offline = () => ({ connected: false, fps: 0, error: null, started_at: null })

function toStreamCamera(db, status) {
  const s = status || offline()
  return {
    id: db.name,
    label: db.name,
    // The raw source may carry camera credentials: only its owner ever receives it.
    source: db.stream_url,
    location: db.location,
    connected: Boolean(s.connected),
    fps: s.fps ?? 0,
    error: s.error ?? null,
    started_at: s.started_at ?? null,
    db_id: db.id,
  }
}

function aiRegistration(db, zone) {
  const source = /^[0-9]$/.test(db.stream_url) ? Number(db.stream_url) : db.stream_url
  return { id: db.name, source, label: db.name, ...(zone ? { zone } : {}) }
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export function createStreamRouter({ pool, logDbError }) {
  const router = express.Router()

  const COLS = "id, name, location, stream_url, mode, notes, created_at"
  const owned = (userId) =>
    pool.query(`SELECT ${COLS} FROM cameras WHERE owner_user_id = $1 ORDER BY name`, [userId]).then((r) => r.rows)
  const ownedOne = (userId, name) =>
    pool
      .query(`SELECT ${COLS} FROM cameras WHERE owner_user_id = $1 AND name = $2`, [userId, name])
      .then((r) => r.rows[0] || null)

  /** Loads :id as one of the caller's cameras, or answers 404. */
  async function loadOwned(req, res) {
    const name = String(req.params.id || "")
    if (!CAMERA_NAME.test(name)) {
      res.status(404).json({ error: "Camera not found" })
      return null
    }
    const cam = await ownedOne(req.user.id, name)
    if (!cam) res.status(404).json({ error: "Camera not found" })
    return cam
  }

  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next)

  // ---- cameras -------------------------------------------------------------

  router.get(
    "/cameras",
    wrap(async (req, res) => {
      const cams = await owned(req.user.id)
      const ai = await aiJson("GET", "/api/cameras", null, 3000)
      const status = new Map((ai.ok ? ai.data.cameras || [] : []).map((c) => [c.id, c]))
      const out = []
      for (const cam of cams) {
        let s = status.get(cam.name)
        if (ai.ok && !s) {
          // Known to the database but not running on the AI server: start it.
          const reg = await aiJson("POST", "/api/cameras", aiRegistration(cam), 5000)
          s = reg.ok ? reg.data.camera : undefined
        }
        out.push(toStreamCamera(cam, s))
      }
      res.json({ cameras: out, ai_server: ai.ok ? "online" : "offline" })
    }),
  )

  router.post(
    "/cameras",
    wrap(async (req, res) => {
      const parsed = cameraCreate.safeParse(req.body)
      if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid camera" })
      const { id, source, label, zone } = parsed.data
      let cam
      try {
        const r = await pool.query(
          `INSERT INTO cameras (name, location, stream_url, mode, notes, owner_user_id)
           VALUES ($1, $2, $3, 'mjpeg', NULL, $4) RETURNING ${COLS}`,
          [id, label || null, String(source), req.user.id],
        )
        cam = r.rows[0]
      } catch (e) {
        if (e.code === "23505") return res.status(409).json({ error: "Camera ID already exists" })
        throw e
      }
      const reg = await aiJson("POST", "/api/cameras", aiRegistration(cam, zone), 5000)
      res.status(201).json({ camera: toStreamCamera(cam, reg.ok ? reg.data.camera : undefined) })
    }),
  )

  router.get(
    "/cameras/:id",
    wrap(async (req, res) => {
      const cam = await loadOwned(req, res)
      if (!cam) return
      const ai = await aiJson("GET", `/api/cameras/${encodeURIComponent(cam.name)}`, null, 3000)
      res.json({ camera: toStreamCamera(cam, ai.ok ? ai.data.camera : undefined) })
    }),
  )

  router.put(
    "/cameras/:id",
    wrap(async (req, res) => {
      const cam = await loadOwned(req, res)
      if (!cam) return
      const parsed = cameraUpdate.safeParse(req.body)
      if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid camera" })
      const u = parsed.data
      let updated
      try {
        const r = await pool.query(
          `UPDATE cameras SET name = COALESCE($1, name), stream_url = COALESCE($2, stream_url),
                  location = CASE WHEN $3::boolean THEN $4 ELSE location END,
                  notes = CASE WHEN $5::boolean THEN $6 ELSE notes END
            WHERE id = $7 AND owner_user_id = $8 RETURNING ${COLS}`,
          [
            u.label ?? null,
            u.source !== undefined ? String(u.source) : null,
            u.location !== undefined,
            u.location ?? null,
            u.notes !== undefined,
            u.notes ?? null,
            cam.id,
            req.user.id,
          ],
        )
        updated = r.rows[0]
      } catch (e) {
        if (e.code === "23505") return res.status(409).json({ error: "Camera ID already exists" })
        throw e
      }
      // Restart on the AI server with the new settings.
      await aiJson("DELETE", `/api/cameras/${encodeURIComponent(cam.name)}`, null, 3000)
      await aiJson("POST", "/api/cameras", aiRegistration(updated), 5000)
      res.json({ camera: toStreamCamera(updated) })
    }),
  )

  router.delete(
    "/cameras/:id",
    wrap(async (req, res) => {
      const cam = await loadOwned(req, res)
      if (!cam) return
      await pool.query("DELETE FROM cameras WHERE id = $1 AND owner_user_id = $2", [cam.id, req.user.id])
      await aiJson("DELETE", `/api/cameras/${encodeURIComponent(cam.name)}`, null, 3000)
      res.json({ removed: cam.name })
    }),
  )

  // ---- video -----------------------------------------------------------------

  // AI-annotated MJPEG stream / latest JPEG for one of the caller's cameras.
  router.get(
    "/video/:id",
    wrap(async (req, res) => {
      const cam = await loadOwned(req, res)
      if (cam) aiPipe(`/stream/${encodeURIComponent(cam.name)}`, res)
    }),
  )

  router.get(
    "/snapshot/:id",
    wrap(async (req, res) => {
      const cam = await loadOwned(req, res)
      if (cam) aiPipe(`/snapshot/${encodeURIComponent(cam.name)}`, res)
    }),
  )

  // Raw camera feed (no AI) for an RTSP camera, transcoded to MJPEG with ffmpeg.
  // The URL comes from the database, never from the request: no SSRF, no local files.
  router.get(
    "/rtsp/:id",
    wrap(async (req, res) => {
      const cam = await loadOwned(req, res)
      if (!cam) return
      if (!SOURCE.test(cam.stream_url)) return res.status(400).json({ error: "Camera has no network stream URL" })

      res.setHeader("Content-Type", "multipart/x-mixed-replace; boundary=ffmpeg")
      res.setHeader("Cache-Control", "no-store")
      const proc = ffmpeg(cam.stream_url)
        .inputOptions(cam.stream_url.toLowerCase().startsWith("rtsp") ? ["-rtsp_transport", "tcp"] : [])
        .outputOptions(["-f", "mpjpeg", "-q:v", "5", "-vf", "scale=1280:-2", "-r", "10"])
        .on("error", (err) => {
          if (!/SIGKILL|Output stream closed/.test(err.message)) {
            console.error(`[RTSP] camera ${cam.id}: ${err.message.split("\n")[0]}`)
          }
          if (!res.headersSent) res.status(502).json({ error: "Failed to stream camera" })
          else res.end()
        })
      proc.pipe(res, { end: true })
      res.on("close", () => proc.kill("SIGKILL"))
    }),
  )

  // ---- events / health ---------------------------------------------------------

  router.get(
    "/events",
    wrap(async (req, res) => {
      const mine = new Set((await owned(req.user.id)).map((c) => c.name))
      const ai = await aiJson("GET", "/api/events", null, 4000)
      if (!ai.ok) return res.status(503).json({ error: "AI server unavailable", events: [] })
      res.json({ events: (ai.data.events || []).filter((e) => mine.has(e.camera_id)) })
    }),
  )

  router.get(
    "/events/:id",
    wrap(async (req, res) => {
      const cam = await loadOwned(req, res)
      if (!cam) return
      const ai = await aiJson("GET", `/api/events/${encodeURIComponent(cam.name)}`, null, 4000)
      if (!ai.ok) return res.status(503).json({ error: "AI server unavailable", events: [] })
      res.json({ camera_id: cam.name, events: ai.data.events || [] })
    }),
  )

  router.get(
    "/health",
    wrap(async (req, res) => {
      const mine = await owned(req.user.id)
      const ai = await aiJson("GET", "/api/cameras", null, 4000)
      if (!ai.ok) return res.json({ status: "offline", cameras_total: mine.length, cameras_connected: 0 })
      const names = new Set(mine.map((c) => c.name))
      const connected = (ai.data.cameras || []).filter((c) => names.has(c.id) && c.connected).length
      res.json({ status: "ok", cameras_total: mine.length, cameras_connected: connected })
    }),
  )

  router.use((err, req, res, next) => {
    logDbError?.("[Streams] request failed", err)
    next(err)
  })

  return router
}
