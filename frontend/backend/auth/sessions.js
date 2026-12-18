// auth/sessions.js - server-side sessions stored in Postgres.
// The browser holds an opaque random id in an HttpOnly cookie; the database
// holds only SHA-256(id). Every lookup enforces an idle timeout and an
// absolute lifetime, and refreshes last_seen (sliding expiry).

import { authConfig } from "./config.js"
import { randomToken, sha256Hex } from "./crypto.js"

export function createSessionStore(pool) {
  const idle = authConfig.sessionIdleSeconds
  const absolute = authConfig.sessionAbsoluteSeconds

  async function create(userId, { ip, userAgent }) {
    const id = randomToken(32)
    const csrfToken = randomToken(32)
    await pool.query(
      `INSERT INTO auth_sessions (id_hash, user_id, csrf_token, ip, user_agent)
       VALUES ($1, $2, $3, $4, $5)`,
      [sha256Hex(id), userId, csrfToken, ip?.slice(0, 64) ?? null, userAgent?.slice(0, 256) ?? null],
    )
    return { id, csrfToken }
  }

  /** Returns { session, user } or null. Expired sessions are deleted. */
  async function get(id) {
    if (!id || typeof id !== "string" || id.length > 128) return null
    const idHash = sha256Hex(id)
    const { rows } = await pool.query(
      `UPDATE auth_sessions s
          SET last_seen = NOW()
         FROM users u
         JOIN organizations o ON o.id = u.organization_id
        WHERE s.id_hash = $1
          AND u.id = s.user_id
          AND u.is_active = TRUE
          AND s.last_seen  > NOW() - make_interval(secs => $2)
          AND s.created_at > NOW() - make_interval(secs => $3)
        RETURNING s.id_hash, s.csrf_token, s.created_at, s.user_id,
                  u.email, u.role, u.totp_enabled, u.organization_id, o.name AS organization_name,
                  u.can_view_cameras, u.camera_access_requested_at`,
      [idHash, idle, absolute],
    )
    if (!rows.length) {
      await pool.query("DELETE FROM auth_sessions WHERE id_hash = $1", [idHash])
      return null
    }
    const r = rows[0]
    return {
      session: { idHash: r.id_hash, csrfToken: r.csrf_token, createdAt: r.created_at },
      user: {
        id: r.user_id,
        email: r.email,
        role: r.role,
        mfa_enabled: r.totp_enabled,
        organization_id: r.organization_id,
        organization_name: r.organization_name,
        can_view_cameras: r.can_view_cameras === true,
        camera_access_requested_at: r.camera_access_requested_at,
      },
    }
  }

  async function destroy(id) {
    if (!id || typeof id !== "string") return
    await pool.query("DELETE FROM auth_sessions WHERE id_hash = $1", [sha256Hex(id)])
  }

  async function destroyAllForUser(userId, exceptIdHash = null) {
    await pool.query(
      "DELETE FROM auth_sessions WHERE user_id = $1 AND ($2::char(64) IS NULL OR id_hash <> $2)",
      [userId, exceptIdHash],
    )
  }

  async function purgeExpired() {
    const r = await pool.query(
      `DELETE FROM auth_sessions
        WHERE last_seen  <= NOW() - make_interval(secs => $1)
           OR created_at <= NOW() - make_interval(secs => $2)`,
      [idle, absolute],
    )
    return r.rowCount
  }

  return { create, get, destroy, destroyAllForUser, purgeExpired }
}
