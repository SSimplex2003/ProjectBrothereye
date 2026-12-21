// tests/support/stack.mjs - what the API tests run against:
//   startDatabase() - a fresh in-memory PostgreSQL (PGlite) with every migration applied
//   startFakeAi()   - a stand-in for the AI server (camera registry, video, health)
//   startApi()      - the real API (server.js) as its own process, stopped cleanly
//                     so its code coverage is written (c8 collects it)
// No Docker, GPU or network needed.

import fs from "node:fs"
import http from "node:http"
import net from "node:net"
import path from "node:path"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { PGlite } from "@electric-sql/pglite"
import { btree_gist } from "@electric-sql/pglite/contrib/btree_gist"
import { PGLiteSocketServer } from "@electric-sql/pglite-socket"

const here = path.dirname(fileURLToPath(import.meta.url))
export const BACKEND = path.resolve(here, "..", "..")
const MIGRATIONS = path.resolve(BACKEND, "..", "scripts")

/** A free TCP port on the loopback interface. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.unref()
    s.on("error", reject)
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })
}

/** Fresh PostgreSQL with the schema. Returns { port, db, env, stop }. */
export async function startDatabase() {
  const db = new PGlite("memory://", { extensions: { btree_gist } })
  await db.waitReady
  for (const file of fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
    await db.exec(fs.readFileSync(path.join(MIGRATIONS, file), "utf8"))
  }
  const port = await freePort()
  const server = new PGLiteSocketServer({ db, port, host: "127.0.0.1", maxConnections: 30 })
  await server.start()
  const env = { DB_HOST: "127.0.0.1", DB_PORT: String(port), DB_USER: "postgres", DB_PASSWORD: "postgres", DB_NAME: "postgres" }
  return {
    port,
    db,
    env,
    async stop() {
      await server.stop()
      await db.close()
    },
  }
}

/**
 * Stand-in for the AI server. `state.cameras` maps camera id -> camera; the
 * test can change `state` (for example `state.down = true`) at any time.
 */
export async function startFakeAi() {
  const state = { cameras: new Map(), events: [], down: false, dbEnabled: true, requests: [], streamFrames: 2 }
  const json = (res, status, body) => {
    res.writeHead(status, { "Content-Type": "application/json" })
    res.end(JSON.stringify(body))
  }
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://ai")
    state.requests.push(`${req.method} ${url.pathname}`)
    if (state.down) return json(res, 503, { error: "down" })
    let body = ""
    req.on("data", (c) => (body += c))
    req.on("end", () => {
      const p = url.pathname
      const id = decodeURIComponent(p.split("/").pop())
      if (req.method === "GET" && p === "/api/health") return json(res, 200, { status: "ok", db_enabled: state.dbEnabled, cameras: state.cameras.size })
      if (req.method === "GET" && p === "/api/cameras") return json(res, 200, { cameras: [...state.cameras.values()] })
      if (req.method === "POST" && p === "/api/cameras") {
        const cam = JSON.parse(body || "{}")
        const camera = { id: cam.id, label: cam.label, source: String(cam.source), connected: true, fps: 10, error: null, started_at: "2026-12-21T00:00:00Z", zone: cam.zone ?? null }
        state.cameras.set(cam.id, camera)
        return json(res, 201, { camera })
      }
      if (req.method === "GET" && p.startsWith("/api/cameras/")) {
        return state.cameras.has(id) ? json(res, 200, { camera: state.cameras.get(id) }) : json(res, 404, { error: "not found" })
      }
      if (req.method === "DELETE" && p.startsWith("/api/cameras/")) {
        state.cameras.delete(id)
        return json(res, 200, { ok: true })
      }
      if (req.method === "GET" && p.startsWith("/api/events")) {
        const cam = p === "/api/events" ? null : id
        return json(res, 200, { events: state.events.filter((e) => !cam || e.camera_id === cam) })
      }
      if (req.method === "GET" && (p.startsWith("/stream/") || p.startsWith("/snapshot/"))) {
        if (!state.cameras.has(id)) return json(res, 404, { error: "no camera" })
        if (p.startsWith("/snapshot/")) {
          res.writeHead(200, { "Content-Type": "image/jpeg" })
          return res.end(Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
        }
        res.writeHead(200, { "Content-Type": "multipart/x-mixed-replace; boundary=frame" })
        let n = 0
        const t = setInterval(() => {
          res.write("--frame\r\nContent-Type: image/jpeg\r\n\r\n\xff\xd8\xff\xd9\r\n")
          if (state.streamFrames > 0 && ++n >= state.streamFrames) {
            clearInterval(t)
            res.end()
          }
        }, 20)
        res.on("close", () => clearInterval(t))
        return
      }
      json(res, 404, { error: "unknown" })
    })
  })
  const port = await freePort()
  await new Promise((r) => server.listen(port, "127.0.0.1", r))
  return {
    state,
    url: `http://127.0.0.1:${port}`,
    stop: () => new Promise((r) => server.close(() => r())),
  }
}

/**
 * Start server.js. Returns { base, port, log(), stop() }. extraEnv overrides
 * anything (for example AI_SERVER_URL or SMTP_*).
 */
export async function startApi(dbEnv, extraEnv = {}) {
  const port = await freePort()
  const env = {
    ...process.env,
    ...dbEnv,
    PORT: String(port),
    COOKIE_SECURE: "false",
    NODE_ENV: "development",
    AUTH_SECRET: "test-only-auth-secret-0123456789abcdef0123456789",
    AI_SERVER_URL: "http://127.0.0.1:9",
    AI_SERVER_TOKEN: "test-only-ai-token-0123456789abcdef0123",
    SMTP_HOST: "",
    APP_URL: "",
    ...extraEnv,
  }
  const child = spawn(process.execPath, ["server.js"], { cwd: BACKEND, env, stdio: ["ignore", "pipe", "pipe", "ipc"] })
  let out = ""
  child.stdout.on("data", (d) => (out += d))
  child.stderr.on("data", (d) => (out += d))
  const base = `http://127.0.0.1:${port}`
  const deadline = Date.now() + 30000
  for (;;) {
    if (child.exitCode !== null) throw new Error(`API exited during start:\n${out}`)
    try {
      const r = await fetch(`${base}/api/auth/csrf`)
      if (r.ok) break
    } catch {
      /* not listening yet */
    }
    if (Date.now() > deadline) throw new Error(`API did not start:\n${out}`)
    await new Promise((r) => setTimeout(r, 150))
  }
  return {
    base,
    port,
    log: () => out,
    async stop() {
      if (child.exitCode !== null) return
      const exited = new Promise((r) => child.once("exit", r))
      child.send("shutdown")
      const timer = setTimeout(() => child.kill(), 10000)
      await exited
      clearTimeout(timer)
    },
  }
}
