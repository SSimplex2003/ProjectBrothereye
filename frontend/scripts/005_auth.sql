-- Migration 005: authentication
-- Users, server-side sessions. Idempotent: the Express backend also runs this
-- file on startup, so it must be safe to execute more than once.

CREATE TABLE IF NOT EXISTS users (
  id                  SERIAL PRIMARY KEY,
  email               VARCHAR(254) NOT NULL UNIQUE,
  password_hash       TEXT         NOT NULL,
  role                VARCHAR(16)  NOT NULL DEFAULT 'viewer'
                      CHECK (role IN ('admin', 'operator', 'viewer')),
  is_active           BOOLEAN      NOT NULL DEFAULT TRUE,
  totp_secret_enc     TEXT,
  totp_enabled        BOOLEAN      NOT NULL DEFAULT FALSE,
  totp_last_step      BIGINT,
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  last_login_at       TIMESTAMPTZ,
  password_changed_at TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- The session id itself is never stored: only its SHA-256 hash, so a leaked
-- database dump cannot be replayed as a cookie.
CREATE TABLE IF NOT EXISTS auth_sessions (
  id_hash     CHAR(64)    PRIMARY KEY,
  user_id     INTEGER     NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token  VARCHAR(64) NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ip          VARCHAR(64),
  user_agent  VARCHAR(256)
);

CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_last_seen ON auth_sessions(last_seen);
