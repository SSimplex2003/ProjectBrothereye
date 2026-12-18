// auth/crypto.js - password hashing, tokens, TOTP and secret encryption.

import crypto from "node:crypto"
import argon2 from "argon2"
import { authConfig } from "./config.js"

// ---------------------------------------------------------------------------
// Passwords: Argon2id, 64 MiB memory, 3 iterations, 4 lanes (OWASP baseline).
// ---------------------------------------------------------------------------
const ARGON2_OPTIONS = { type: argon2.argon2id, memoryCost: 65536, timeCost: 3, parallelism: 4 }

export function hashPassword(password) {
  return argon2.hash(password, ARGON2_OPTIONS)
}

// Verifying against a throwaway hash when the email is unknown keeps the
// response time the same for "no such user" and "wrong password".
let dummyHashPromise = null
function dummyHash() {
  dummyHashPromise ??= argon2.hash(crypto.randomBytes(32).toString("hex"), ARGON2_OPTIONS)
  return dummyHashPromise
}

export async function verifyPassword(hash, password) {
  try {
    return await argon2.verify(hash ?? (await dummyHash()), password)
  } catch {
    return false
  }
}

export function needsRehash(hash) {
  return argon2.needsRehash(hash, ARGON2_OPTIONS)
}

// ---------------------------------------------------------------------------
// Random tokens and hashing
// ---------------------------------------------------------------------------
export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString("base64url") // 43 chars for 32 bytes
}

export function sha256Hex(value) {
  return crypto.createHash("sha256").update(value).digest("hex")
}

export function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  if (ab.length !== bb.length) return false
  return crypto.timingSafeEqual(ab, bb)
}

export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,64}$/

// Invitation links: 48 random bytes = exactly 64 base64url characters (384 bits).
// Only the SHA-256 is stored; a spent or revoked token keeps its row (marked, never
// deleted), so the same value can never be accepted again.
export const INVITE_TOKEN_BYTES = 48
export const INVITE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{64}$/

// ---------------------------------------------------------------------------
// Secret encryption (TOTP secrets at rest): AES-256-GCM, key derived from
// AUTH_SECRET, user id bound in as additional authenticated data.
// ---------------------------------------------------------------------------
const encKey = crypto.createHash("sha256").update(`${authConfig.authSecret}:totp-secret-v1`).digest()

export function encryptSecret(plaintext, userId) {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv("aes-256-gcm", encKey, iv)
  cipher.setAAD(Buffer.from(`user:${userId}`))
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()])
  return ["v1", iv.toString("base64url"), ct.toString("base64url"), cipher.getAuthTag().toString("base64url")].join(".")
}

export function decryptSecret(blob, userId) {
  const [version, iv, ct, tag] = String(blob).split(".")
  if (version !== "v1") throw new Error("Unknown secret format")
  const decipher = crypto.createDecipheriv("aes-256-gcm", encKey, Buffer.from(iv, "base64url"))
  decipher.setAAD(Buffer.from(`user:${userId}`))
  decipher.setAuthTag(Buffer.from(tag, "base64url"))
  return Buffer.concat([decipher.update(Buffer.from(ct, "base64url")), decipher.final()]).toString("utf8")
}

// ---------------------------------------------------------------------------
// TOTP (RFC 6238): SHA-1, 6 digits, 30 s period, +/-1 step tolerance.
// ---------------------------------------------------------------------------
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"

export function base32Encode(buf) {
  let bits = 0
  let value = 0
  let out = ""
  for (const byte of buf) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31]
  return out
}

function base32Decode(str) {
  const clean = str.replace(/=+$/, "").toUpperCase()
  let bits = 0
  let value = 0
  const out = []
  for (const ch of clean) {
    const idx = BASE32.indexOf(ch)
    if (idx === -1) throw new Error("Invalid base32")
    value = (value << 5) | idx
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

export function generateTotpSecret() {
  return base32Encode(crypto.randomBytes(20)) // 160-bit secret
}

export function totpAt(secretBase32, step) {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const hmac = crypto.createHmac("sha1", base32Decode(secretBase32)).update(counter).digest()
  const offset = hmac[hmac.length - 1] & 0x0f
  const code = (hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000
  return code.toString().padStart(6, "0")
}

/**
 * Returns the matched time step, or null. Steps at or before `lastStep` are
 * rejected so a code cannot be replayed.
 */
export function verifyTotp(secretBase32, code, lastStep = null, now = Date.now()) {
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) return null
  const current = Math.floor(now / 1000 / 30)
  for (const step of [current - 1, current, current + 1]) {
    if (lastStep !== null && step <= lastStep) continue
    if (safeEqual(totpAt(secretBase32, step), code)) return step
  }
  return null
}
