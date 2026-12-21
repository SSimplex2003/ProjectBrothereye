// The invitation mailer against a local SMTP server: the mail goes out only over
// verified TLS. A server with an untrusted certificate (a man in the middle) or
// without STARTTLS never receives the message. Certificates are generated per run
// with openssl; the mailer runs in a child process that trusts only the test CA.
import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import net from "node:net"
import tls from "node:tls"
import { spawnSync, spawn } from "node:child_process"
import { BACKEND, freePort } from "../support/stack.mjs"

let dir, port, server
const mode = { tls: "good" } // good | mitm | none
const received = []

function openssl(...args) {
  const r = spawnSync("openssl", args, { cwd: dir, encoding: "utf8" })
  if (r.status !== 0) throw new Error(`openssl ${args.join(" ")}: ${r.stderr}`)
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "be-mail-"))
  fs.writeFileSync(path.join(dir, "san.ext"), "subjectAltName=DNS:localhost\n")
  openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "2", "-subj", "/CN=BrotherEye test CA")
  openssl("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "srv.key", "-out", "srv.csr", "-subj", "/CN=localhost")
  openssl("x509", "-req", "-in", "srv.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", "srv.crt", "-days", "2", "-extfile", "san.ext")
  openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "mitm.key", "-out", "mitm.crt", "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost")
  const creds = {
    good: { key: fs.readFileSync(path.join(dir, "srv.key")), cert: fs.readFileSync(path.join(dir, "srv.crt")) },
    mitm: { key: fs.readFileSync(path.join(dir, "mitm.key")), cert: fs.readFileSync(path.join(dir, "mitm.crt")) },
  }
  server = net.createServer((raw) => {
    let sock = raw
    let buf = ""
    let inData = false
    let data = ""
    let secured = false
    const send = (l) => sock.write(l + "\r\n")
    const attach = (s) =>
      s.on("data", (d) => {
        buf += d.toString("utf8")
        let i
        while ((i = buf.indexOf("\r\n")) >= 0) {
          const line = buf.slice(0, i)
          buf = buf.slice(i + 2)
          handle(line)
        }
      })
    function handle(line) {
      if (inData) {
        if (line === ".") {
          inData = false
          received.push({ data, secured })
          send("250 OK queued")
        } else data += (line.startsWith("..") ? line.slice(1) : line) + "\n"
        return
      }
      const cmd = line.slice(0, 4).toUpperCase()
      if (cmd === "EHLO") {
        sock.write("250-localhost\r\n")
        if (mode.tls !== "none" && !secured) sock.write("250-STARTTLS\r\n")
        if (secured) sock.write("250-AUTH PLAIN LOGIN\r\n")
        send("250 8BITMIME")
      } else if (cmd === "STAR") {
        send("220 Ready to start TLS")
        raw.removeAllListeners("data")
        const ts = new tls.TLSSocket(raw, { isServer: true, ...creds[mode.tls], minVersion: "TLSv1.3" })
        ts.on("error", () => {})
        sock = ts
        secured = true
        buf = ""
        attach(ts)
      } else if (cmd === "AUTH") send("235 Authentication successful")
      else if (cmd === "DATA") {
        inData = true
        data = ""
        send("354 End data with <CR><LF>.<CR><LF>")
      } else if (cmd === "QUIT") {
        send("221 Bye")
        sock.end()
      } else send("250 OK")
    }
    raw.on("error", () => {})
    attach(raw)
    send("220 localhost ESMTP test")
  })
  port = await freePort()
  await new Promise((r) => server.listen(port, "127.0.0.1", r))
})

after(() => {
  server?.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

/** Runs sendInvite in a child process. Returns its JSON result. */
function probe(env, invite) {
  const code = `
    import("./auth/mailer.js").then(async (m) => {
      const out = { configured: m.mailConfigured() }
      try { out.sent = await m.sendInvite(${JSON.stringify(invite)}) } catch (e) { out.error = e.code || e.message }
      console.log(JSON.stringify(out))
    })`
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
      cwd: BACKEND,
      env: { ...process.env, NODE_EXTRA_CA_CERTS: path.join(dir, "ca.crt"), AUTH_SECRET: "test-only-auth-secret-0123456789abcdef0123456789", ...env },
    })
    let out = ""
    child.stdout.on("data", (d) => (out += d))
    child.stderr.on("data", (d) => (out += d))
    child.on("exit", () => {
      try {
        resolve(JSON.parse(out.trim().split("\n").pop()))
      } catch {
        resolve({ raw: out })
      }
    })
  })
}

const invite = {
  to: "new.viewer@example.com",
  organizationName: `Acme <script>alert(1)</script> "&" Co`,
  inviterEmail: "admin@example.com",
  url: "https://app.example.com/invite#token=" + "A".repeat(64),
  expiresAt: "2026-12-24T10:00:00Z",
}
const smtp = () => ({ SMTP_HOST: "localhost", SMTP_PORT: String(port), SMTP_FROM: "BrotherEye <invites@example.com>", SMTP_USER: "u", SMTP_PASSWORD: "p" })

describe("sendInvite", () => {
  test("without SMTP_HOST nothing is sent", async () => {
    const r = await probe({ SMTP_HOST: "" }, invite)
    assert.deepEqual(r, { configured: false, sent: false })
  })
  test("sends over verified STARTTLS with subject, link and escaped HTML", async () => {
    mode.tls = "good"
    received.length = 0
    const r = await probe(smtp(), invite)
    assert.equal(r.sent, true, JSON.stringify(r))
    assert.equal(received.length, 1)
    assert.equal(received[0].secured, true, "the message only crossed the network inside TLS")
    const mail = received[0].data.replace(/=\r?\n/g, "").replace(/=3D/g, "=")
    assert.match(mail, /Subject: =\?UTF-8\?Q\?Invite_to_BrotherEye=3A_join_Acme/)
    assert.ok(mail.includes("A".repeat(64)), "the link is in the mail")
    const html = mail.slice(mail.indexOf("<!doctype html>"))
    assert.ok(!html.includes("<script>"), "organization name is escaped in the HTML part")
    assert.ok(html.includes("Join Acme &lt;script&gt;alert(1)&lt;/script&gt; &quot;&amp;&quot; Co"))
  })
  test("an untrusted certificate (man in the middle) gets nothing", async () => {
    mode.tls = "mitm"
    received.length = 0
    const r = await probe(smtp(), invite)
    assert.equal(r.sent, undefined)
    assert.ok(r.error, JSON.stringify(r))
    assert.equal(received.length, 0)
  })
  test("a server without STARTTLS gets nothing", async () => {
    mode.tls = "none"
    received.length = 0
    const r = await probe(smtp(), invite)
    assert.ok(r.error, JSON.stringify(r))
    assert.equal(received.length, 0)
  })
})
