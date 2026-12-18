// tests/static-scan.mjs - source-code security checks. No server or database needed:
//   node tests/static-scan.mjs
//
// Mirrors the static checks of the WebAppSecurity reference suite (ST-SQLI-06,
// ST-XSS-03/04) for this code base:
//   1. no HTML / code-injection sinks in the dashboard (innerHTML, eval, ...)
//   2. no SQL built from values: every interpolation inside a SQL string is either
//      a placeholder number ($${n}) or a fixed column list; Python uses bound params
//   3. the post-login redirect (lib/safe-next.ts) only ever returns a same-site path
//   4. no secrets, private keys or real camera credentials in tracked source files
// Exits with code 1 if any check fails.

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const FRONTEND = path.resolve(here, "..", "..")
const ROOT = path.resolve(FRONTEND, "..")
let pass = 0, fail = 0
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log("PASS", name) } else { fail++; console.log("FAIL", name, extra) }
}

function walk(dir, exts, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", ".next", ".git", "__pycache__", "runs", ".venv"].includes(e.name)) continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, exts, out)
    else if (exts.some((x) => e.name.endsWith(x))) out.push(p)
  }
  return out
}
const rel = (p) => path.relative(ROOT, p).replaceAll("\\", "/")
const read = (p) => fs.readFileSync(p, "utf8")

// ---------------------------------------------------------------------------
// 1. Dashboard: no HTML or code-injection sinks
// ---------------------------------------------------------------------------
const uiFiles = ["app", "components", "lib", "hooks"].flatMap((d) => walk(path.join(FRONTEND, d), [".ts", ".tsx", ".js", ".jsx"]))
check("dashboard source files found", uiFiles.length > 30, String(uiFiles.length))
const SINKS = [
  ["dangerouslySetInnerHTML", /dangerouslySetInnerHTML/],
  [".innerHTML", /\.innerHTML\b/],
  [".outerHTML", /\.outerHTML\b/],
  ["insertAdjacentHTML", /insertAdjacentHTML/],
  ["document.write", /document\.write(ln)?\s*\(/],
  ["eval(", /(^|[^.\w])eval\s*\(/m],
  ["new Function", /new\s+Function\s*\(/],
  ["setTimeout/setInterval with a string", /set(Timeout|Interval)\s*\(\s*["'`]/],
  [".srcdoc", /\.srcdoc\b|srcDoc=/],
  ["createContextualFragment", /createContextualFragment/],
  ["DOMParser", /new\s+DOMParser/],
  ["javascript: URL", /["'`]\s*javascript:/i],
  ["inline on* handler via setAttribute", /setAttribute\(\s*["'`]on/i],
  ["window.location assignment from a variable", /(window\.)?location(\.href)?\s*=\s*(?!["'`])/],
]
for (const [name, re] of SINKS) {
  const hits = uiFiles.filter((f) => re.test(read(f))).map(rel)
  check(`no ${name} in the dashboard`, hits.length === 0, hits.join(", "))
}
const layout = read(path.join(FRONTEND, "app", "layout.tsx"))
check("no inline <script> or <style> in the root layout", !/<script\b|<style\b/.test(layout))
check("pages render per request (needed for CSP nonces)", /export const dynamic = "force-dynamic"/.test(layout))
const proxySrc = read(path.join(FRONTEND, "proxy.ts"))
const scriptSrc = (proxySrc.match(/script-src '[^`]*/) || [""])[0]
check("page CSP: script-src uses a nonce and no 'unsafe-inline'", /'nonce-\$\{nonce\}'/.test(scriptSrc) && !/unsafe-inline/.test(scriptSrc), scriptSrc)
check("page CSP: inline event handlers forbidden", /script-src-attr 'none'/.test(proxySrc))
check("page CSP: no plugins, no <base> hijack, no framing", /object-src 'none'/.test(proxySrc) && /base-uri 'none'/.test(proxySrc) && /frame-ancestors 'none'/.test(proxySrc))
const nextConfig = read(path.join(FRONTEND, "next.config.mjs"))
check("no browser source maps", /productionBrowserSourceMaps:\s*false/.test(nextConfig))

// ---------------------------------------------------------------------------
// 2. SQL is never built from values
// ---------------------------------------------------------------------------
const apiFiles = [path.join(FRONTEND, "backend", "server.js"), path.join(FRONTEND, "backend", "streams.js"), ...walk(path.join(FRONTEND, "backend", "auth"), [".js"])]
const SQL_WORDS = /\b(SELECT|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|WHERE|ORDER\s+BY|VALUES|LIMIT)\b/i
const ALLOWED_INTERPOLATION = new Set(["COLS", "MEMBER_COLS"]) // fixed column-list constants (streams.js, auth/routes.js)
const sqlProblems = []
for (const f of apiFiles) {
  const src = read(f)
  // Template literals containing SQL.
  for (const m of src.matchAll(/`((?:[^`\\]|\\.)*)`/gs)) {
    const body = m[1]
    if (!SQL_WORDS.test(body)) continue
    for (const im of body.matchAll(/(\$?)\$\{([^}]*)\}/g)) {
      const placeholder = im[1] === "$" // $${idx++} -> "$3"
      if (!placeholder && !ALLOWED_INTERPOLATION.has(im[2].trim())) {
        sqlProblems.push(`${rel(f)}: \${${im[2]}}`)
      }
    }
  }
  // String concatenation into SQL: "... WHERE x = " + value
  for (const m of src.matchAll(/["'][^"'\n]*\b(WHERE|AND|OR|VALUES|SET|LIMIT|OFFSET)\b[^"'\n]*["']\s*\+\s*(?!["'`])/gi)) {
    sqlProblems.push(`${rel(f)}: concatenation "${m[0].slice(0, 60)}"`)
  }
  // query += `...` may only append placeholders, never values.
  for (const m of src.matchAll(/\b\w+\s*\+=\s*`([^`]*)`/g)) {
    if (/\$\{(?![^}]*\+\+)/.test(m[1].replace(/\$\$\{/g, ""))) sqlProblems.push(`${rel(f)}: += ${m[1]}`)
  }
}
check("API: every SQL interpolation is a placeholder or a fixed column list", sqlProblems.length === 0, sqlProblems.join(" | "))
const queryCalls = apiFiles.reduce((n, f) => n + (read(f).match(/\.query\(/g) || []).length, 0)
check("API: queries found to scan", queryCalls > 40, String(queryCalls))

const pyFiles = walk(path.join(ROOT, "AI", "brothereye"), [".py"])
const pyProblems = []
for (const f of pyFiles) {
  const src = read(f)
  for (const m of src.matchAll(/\.execute(?:many)?\(\s*(f["']|["'][^"']*["']\s*(%|\.format\()|[A-Za-z_]\w*\s*\+)/g)) {
    pyProblems.push(`${rel(f)}: ${m[0]}`)
  }
}
check("AI server: SQL only with bound parameters (no f-strings, %, .format, +)", pyProblems.length === 0, pyProblems.join(" | "))

// ---------------------------------------------------------------------------
// 3. Post-login redirect stays on this site
// ---------------------------------------------------------------------------
const { safeNext } = await import(new URL("../../lib/safe-next.ts", import.meta.url).href)
const SAFE = [["/live", "/live"], ["/stations/3?tab=x#y", "/stations/3?tab=x#y"], ["/cameras", "/cameras"]]
for (const [input, expected] of SAFE) check(`redirect keeps ${input}`, safeNext(input) === expected, safeNext(input))
const UNSAFE = [
  null, "", "https://evil.test", "http://evil.test/x", "//evil.test", "///evil.test", "/\\evil.test", "\\\\evil.test",
  "/\t/evil.test", "/\n/evil.test", "/\r/evil.test", " //evil.test", "javascript:alert(1)", "JaVaScRiPt:alert(1)",
  "data:text/html,<script>alert(1)</script>", "vbscript:msgbox(1)", "/login", "/login?next=//evil.test", "/",
  "evil.test", "/%09/evil.test".replace("%09", "\t"), "/" + "a".repeat(600),
]
for (const input of UNSAFE) {
  const out = safeNext(input)
  check(`redirect refuses ${JSON.stringify(input).slice(0, 40)}`, out === "/dashboard", out)
}
// Whatever it returns must resolve to our own origin.
for (const input of ["/%2F%2Fevil.test", "/..//evil.test", "/./%5Cevil.test", "/%5C%5Cevil.test"]) {
  const out = safeNext(input)
  check(`redirect ${input} stays same-origin`, new URL(out, "https://me.test").origin === "https://me.test" && !out.startsWith("//"), out)
}

// ---------------------------------------------------------------------------
// 4. No secrets in source
// ---------------------------------------------------------------------------
const srcFiles = [
  ...walk(path.join(FRONTEND, "app"), [".ts", ".tsx"]),
  ...walk(path.join(FRONTEND, "components"), [".ts", ".tsx"]),
  ...walk(path.join(FRONTEND, "lib"), [".ts"]),
  ...apiFiles,
  ...pyFiles,
  ...walk(path.join(ROOT, "docs"), [".md"]),
  ...walk(path.join(ROOT, "ops"), [".ps1"]),
]
const leaks = []
for (const f of srcFiles) {
  const src = read(f)
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(src)) leaks.push(`${rel(f)}: private key`)
  for (const m of src.matchAll(/rtsps?:\/\/([^:@\s/"'`]+):([^@\s"'`]+)@/g)) {
    if (!/^(user|admin|username)$/i.test(m[1]) || !/^(password|pass|<[^>]+>|\*+)$/i.test(m[2])) leaks.push(`${rel(f)}: camera credentials`)
  }
  // Values that say what they are ("...dev-only...", "test-only-...") are deliberate placeholders.
  for (const m of src.matchAll(/(AUTH_SECRET|AI_SERVER_TOKEN|PROD_DB_PASSWORD)\s*=\s*["']?([A-Za-z0-9_\-+/]{24,})/g)) {
    if (!/dev-only|test-only/.test(m[2])) leaks.push(`${rel(f)}: secret value in ${m[1]}`)
  }
}
check("no private keys, real camera credentials or secret values in source", leaks.length === 0, leaks.join(" | "))

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
