// auth/audit.js - security audit log.
// One JSON object per line on stdout. Emails are logged only as a short SHA-256
// prefix; passwords, session ids, CSRF tokens and TOTP secrets are never logged.

import crypto from "node:crypto"

export function emailHash(email) {
  if (!email || typeof email !== "string") return null
  return crypto.createHash("sha256").update(email.trim().toLowerCase()).digest("hex").slice(0, 12)
}

export function audit(req, event, fields = {}) {
  const entry = {
    timestamp: new Date().toISOString(),
    level: fields.outcome === "failure" || fields.outcome === "blocked" ? "warn" : "info",
    event,
    request_id: req?.requestId ?? null,
    ip: req?.ip ?? null,
    ...fields,
  }
  process.stdout.write(JSON.stringify(entry) + "\n")
}
