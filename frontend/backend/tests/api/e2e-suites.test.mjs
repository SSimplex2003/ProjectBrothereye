// Runs the end-to-end security suites (auth.e2e, attacks.e2e) against a real API
// on a fresh database each, as part of `npm test`, so they count toward coverage.
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { BACKEND, startApi, startDatabase } from "../support/stack.mjs"

function runSuite(file, base, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [file, base], { cwd: BACKEND, env: { ...process.env, ...env } })
    let out = ""
    child.stdout.on("data", (d) => (out += d))
    child.stderr.on("data", (d) => (out += d))
    child.on("exit", (code) => resolve({ code, out }))
  })
}

for (const suite of ["tests/auth.e2e.mjs", "tests/attacks.e2e.mjs"]) {
  test(suite, { timeout: 600_000 }, async () => {
    const db = await startDatabase()
    const api = await startApi(db.env)
    try {
      const { code, out } = await runSuite(suite, api.base, { ...db.env, COOKIE_SECURE: "false" })
      const failed = out.split("\n").filter((l) => l.startsWith("FAIL"))
      assert.equal(code, 0, `${suite} failed:\n${failed.join("\n")}\n${out.split("\n").slice(-3).join("\n")}`)
    } finally {
      await api.stop()
      await db.stop()
    }
  })
}
