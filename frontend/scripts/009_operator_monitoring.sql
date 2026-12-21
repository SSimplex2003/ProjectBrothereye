-- 009_operator_monitoring.sql
-- Reliable operator tracking (docs/ai/overhaul.md):
--   * permanent operators are registered by people, never created by the AI
--   * temporary tracker ids are stored apart from operators
--   * status time lives in non-overlapping intervals (exclusion constraint)
--   * every status change is an audited transition, written atomically
--   * breaks, corrections, technical incidents and settings have their own tables
-- All timestamps are timestamptz (stored in UTC).

CREATE EXTENSION IF NOT EXISTS btree_gist;

-- Registered operators (permanent identities) ---------------------------------
CREATE TABLE IF NOT EXISTS operators (
  id                  SERIAL PRIMARY KEY,
  organization_id     INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  display_name        TEXT NOT NULL CHECK (length(btrim(display_name)) BETWEEN 1 AND 100),
  employee_code       TEXT,
  active              BOOLEAN NOT NULL DEFAULT TRUE,
  biometric_consent   BOOLEAN NOT NULL DEFAULT FALSE,
  consent_recorded_at TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by          TEXT,
  archived_at         TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_operators_org_name
  ON operators (organization_id, lower(display_name)) WHERE active;
CREATE INDEX IF NOT EXISTS idx_operators_org ON operators (organization_id);

-- Approved biometric profiles (Phase 2: face / body embeddings, encrypted by the
-- AI server before they reach the database; only with recorded consent).
CREATE TABLE IF NOT EXISTS operator_identity_profiles (
  id              SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  operator_id     INTEGER NOT NULL REFERENCES operators(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL CHECK (kind IN ('face', 'body')),
  model           TEXT NOT NULL,
  embedding_enc   BYTEA NOT NULL,
  approved_by     TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_identity_profiles_op ON operator_identity_profiles (operator_id);

-- Temporary tracker identities ------------------------------------------------
CREATE TABLE IF NOT EXISTS tracking_identities (
  id                  BIGSERIAL PRIMARY KEY,
  organization_id     INTEGER REFERENCES organizations(id) ON DELETE CASCADE,
  camera_ai_id        TEXT NOT NULL,
  track_key           TEXT NOT NULL,          -- "<AI boot id>:<tracker id>", unique per AI run
  first_seen          TIMESTAMPTZ NOT NULL,
  last_seen           TIMESTAMPTZ NOT NULL,
  operator_id         INTEGER REFERENCES operators(id) ON DELETE SET NULL,
  identity_method     TEXT,
  identity_confidence REAL,
  UNIQUE (camera_ai_id, track_key)
);
CREATE INDEX IF NOT EXISTS idx_tracking_identities_seen ON tracking_identities (organization_id, last_seen);

-- Status intervals: the single source of truth for time accounting -------------
CREATE TABLE IF NOT EXISTS operator_state_intervals (
  id               BIGSERIAL PRIMARY KEY,
  organization_id  INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  operator_id      INTEGER NOT NULL REFERENCES operators(id) ON DELETE CASCADE,
  status           TEXT NOT NULL CHECK (status IN ('WORKING','IDLE','ON_BREAK','AWAY','SHIFT_ENDED',
                                                   'UNKNOWN','TRACKING_LOST','CAMERA_OFFLINE')),
  start_ts         TIMESTAMPTZ NOT NULL,
  end_ts           TIMESTAMPTZ,              -- NULL = open
  last_evidence_ts TIMESTAMPTZ,              -- the status was confirmed by fresh evidence up to here
  source           TEXT NOT NULL CHECK (source IN ('ai','manual','schedule','correction','recovery')),
  reason           TEXT,
  confidence       REAL,
  action           TEXT,
  camera_ai_id     TEXT,
  station_id       INTEGER REFERENCES stations(id) ON DELETE SET NULL,
  superseded_at    TIMESTAMPTZ,              -- replaced by a correction (kept for audit)
  correction_id    BIGINT,
  CHECK (end_ts IS NULL OR end_ts > start_ts),
  EXCLUDE USING gist (operator_id WITH =, tstzrange(start_ts, end_ts, '[)') WITH &&)
    WHERE (superseded_at IS NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_open_interval_per_operator
  ON operator_state_intervals (operator_id) WHERE end_ts IS NULL AND superseded_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_state_intervals_op_time
  ON operator_state_intervals (operator_id, start_ts);

CREATE TABLE IF NOT EXISTS operator_state_transitions (
  id              BIGSERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  operator_id     INTEGER NOT NULL REFERENCES operators(id) ON DELETE CASCADE,
  prev_status     TEXT,
  new_status      TEXT NOT NULL,
  ts              TIMESTAMPTZ NOT NULL,
  reason          TEXT,
  confidence      REAL,
  action          TEXT,
  camera_ai_id    TEXT,
  station_id      INTEGER,
  source          TEXT NOT NULL,
  actor           TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_state_transitions_op_ts ON operator_state_transitions (operator_id, ts);

-- Recognised actions (segments from the action segmenter) ----------------------
CREATE TABLE IF NOT EXISTS recognized_actions (
  id              BIGSERIAL PRIMARY KEY,
  organization_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE,
  operator_id     INTEGER REFERENCES operators(id) ON DELETE SET NULL,
  track_key       TEXT,
  camera_ai_id    TEXT NOT NULL,
  action          TEXT NOT NULL,
  start_ts        TIMESTAMPTZ NOT NULL,
  end_ts          TIMESTAMPTZ NOT NULL,
  mean_confidence REAL,
  model_version   TEXT,
  CHECK (end_ts >= start_ts)
);
CREATE INDEX IF NOT EXISTS idx_recognized_actions_op ON recognized_actions (operator_id, start_ts);

-- Breaks ------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS break_sessions (
  id                  BIGSERIAL PRIMARY KEY,
  organization_id     INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  operator_id         INTEGER NOT NULL REFERENCES operators(id) ON DELETE CASCADE,
  shift_id            INTEGER REFERENCES shifts(id) ON DELETE SET NULL,
  plan_date           DATE,
  break_type          TEXT NOT NULL CHECK (break_type IN ('scheduled','unscheduled')),
  origin              TEXT NOT NULL CHECK (origin IN ('manual','scheduled','ai_suggested')),
  confirmation_status TEXT NOT NULL CHECK (confirmation_status IN ('confirmed','suggested','rejected')),
  start_ts            TIMESTAMPTZ NOT NULL,
  end_ts              TIMESTAMPTZ,
  notes               TEXT,
  created_by          TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (end_ts IS NULL OR end_ts >= start_ts),
  EXCLUDE USING gist (operator_id WITH =, tstzrange(start_ts, end_ts, '[)') WITH &&)
    WHERE (confirmation_status = 'confirmed')
);
CREATE INDEX IF NOT EXISTS idx_break_sessions_op ON break_sessions (operator_id, start_ts);

-- Audited corrections of status history -----------------------------------------
CREATE TABLE IF NOT EXISTS state_corrections (
  id              BIGSERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  operator_id     INTEGER NOT NULL REFERENCES operators(id) ON DELETE CASCADE,
  start_ts        TIMESTAMPTZ NOT NULL,
  end_ts          TIMESTAMPTZ NOT NULL,
  new_status      TEXT NOT NULL,
  reason          TEXT NOT NULL,
  created_by      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (end_ts > start_ts)
);

-- Cameras: heartbeat and technical incidents --------------------------------------
CREATE TABLE IF NOT EXISTS camera_heartbeats (
  camera_ai_id      TEXT PRIMARY KEY,
  organization_id   INTEGER REFERENCES organizations(id) ON DELETE CASCADE,
  last_frame_ts     TIMESTAMPTZ,
  last_processed_ts TIMESTAMPTZ,
  problem           TEXT,
  fps               REAL,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS technical_incidents (
  id              BIGSERIAL PRIMARY KEY,
  organization_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE,
  camera_ai_id    TEXT,
  kind            TEXT NOT NULL CHECK (kind IN ('camera_offline','camera_frozen','ai_stale','ai_offline','db_error')),
  start_ts        TIMESTAMPTZ NOT NULL,
  end_ts          TIMESTAMPTZ,
  details         TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_open_incident
  ON technical_incidents (COALESCE(camera_ai_id, ''), kind) WHERE end_ts IS NULL;

-- Settings per organization (defaults in config/monitoring-defaults.json) ---------
CREATE TABLE IF NOT EXISTS monitoring_settings (
  organization_id INTEGER PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  settings        JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by      TEXT
);

-- Alerts: operator inactivity and technical alerts share the alerts table ---------
ALTER TABLE alerts ADD COLUMN IF NOT EXISTS category            TEXT;
ALTER TABLE alerts ADD COLUMN IF NOT EXISTS operator_id         INTEGER REFERENCES operators(id) ON DELETE CASCADE;
ALTER TABLE alerts ADD COLUMN IF NOT EXISTS camera_ai_id        TEXT;
ALTER TABLE alerts ADD COLUMN IF NOT EXISTS operator_status     TEXT;
ALTER TABLE alerts ADD COLUMN IF NOT EXISTS last_action         TEXT;
ALTER TABLE alerts ADD COLUMN IF NOT EXISTS last_action_ts      TIMESTAMPTZ;
ALTER TABLE alerts ADD COLUMN IF NOT EXISTS inactivity_start_ts TIMESTAMPTZ;
ALTER TABLE alerts ADD COLUMN IF NOT EXISTS detected_at         TIMESTAMPTZ;
ALTER TABLE alerts ADD COLUMN IF NOT EXISTS ai_confidence       REAL;
ALTER TABLE alerts ADD COLUMN IF NOT EXISTS duration_s          REAL;
ALTER TABLE alerts ADD COLUMN IF NOT EXISTS acknowledged_at     TIMESTAMPTZ;
ALTER TABLE alerts ADD COLUMN IF NOT EXISTS acknowledged_by     TEXT;
ALTER TABLE alerts ADD COLUMN IF NOT EXISTS dedupe_key          TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_alert_open_dedupe
  ON alerts (dedupe_key) WHERE dedupe_key IS NOT NULL AND resolved_at IS NULL;

-- Atomic status transition ----------------------------------------------------------
-- Closes the open interval, opens the new one and writes the audit row in one
-- statement, under a lock on the operator. A transition with the current status is
-- a heartbeat (extends last_evidence_ts). The AI cannot override a break or a
-- check-out entered by a person; a scheduled shift end only yields to WORKING.
-- Returns the status in force afterwards and its source.
CREATE OR REPLACE FUNCTION be_operator_transition(
  p_operator INTEGER, p_status TEXT, p_ts TIMESTAMPTZ, p_source TEXT, p_reason TEXT,
  p_confidence REAL, p_action TEXT, p_camera TEXT, p_station INTEGER, p_actor TEXT
) RETURNS TABLE (status TEXT, source TEXT)
LANGUAGE plpgsql AS $$
DECLARE
  v_org INTEGER;
  cur   operator_state_intervals%ROWTYPE;
  v_ts  TIMESTAMPTZ := p_ts;
  v_last_end TIMESTAMPTZ;
BEGIN
  SELECT o.organization_id INTO v_org FROM operators o WHERE o.id = p_operator FOR UPDATE;
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'unknown operator %', p_operator USING ERRCODE = 'foreign_key_violation';
  END IF;

  SELECT * INTO cur FROM operator_state_intervals i
   WHERE i.operator_id = p_operator AND i.end_ts IS NULL AND i.superseded_at IS NULL;

  IF FOUND THEN
    IF p_source = 'ai' AND cur.status IN ('ON_BREAK','SHIFT_ENDED')
       AND (cur.source IN ('manual','correction')
            OR (cur.source = 'schedule' AND p_status <> 'WORKING')) THEN
      RETURN QUERY SELECT cur.status, cur.source;
      RETURN;
    END IF;
    IF cur.status = p_status THEN
      UPDATE operator_state_intervals i
         SET last_evidence_ts = GREATEST(COALESCE(i.last_evidence_ts, i.start_ts), v_ts),
             confidence   = COALESCE(p_confidence, i.confidence),
             action       = COALESCE(p_action, i.action),
             camera_ai_id = COALESCE(p_camera, i.camera_ai_id),
             station_id   = COALESCE(p_station, i.station_id)
       WHERE i.id = cur.id;
      RETURN QUERY SELECT cur.status, cur.source;
      RETURN;
    END IF;
    v_ts := GREATEST(v_ts, cur.start_ts);
    IF v_ts = cur.start_ts THEN
      DELETE FROM operator_state_intervals WHERE id = cur.id;   -- zero length: no time
    ELSE
      UPDATE operator_state_intervals i
         SET end_ts = v_ts,
             last_evidence_ts = LEAST(COALESCE(i.last_evidence_ts, v_ts), v_ts)
       WHERE i.id = cur.id;
    END IF;
  ELSE
    SELECT MAX(i.end_ts) INTO v_last_end FROM operator_state_intervals i
     WHERE i.operator_id = p_operator AND i.superseded_at IS NULL;
    IF v_last_end IS NOT NULL THEN v_ts := GREATEST(v_ts, v_last_end); END IF;
  END IF;

  INSERT INTO operator_state_intervals
    (organization_id, operator_id, status, start_ts, last_evidence_ts, source, reason,
     confidence, action, camera_ai_id, station_id)
  VALUES (v_org, p_operator, p_status, v_ts, v_ts, p_source, p_reason,
          p_confidence, p_action, p_camera, p_station);

  INSERT INTO operator_state_transitions
    (organization_id, operator_id, prev_status, new_status, ts, reason, confidence,
     action, camera_ai_id, station_id, source, actor)
  VALUES (v_org, p_operator, cur.status, p_status, v_ts, p_reason, p_confidence,
          p_action, p_camera, p_station, p_source, p_actor);

  RETURN QUERY SELECT p_status, p_source;
END $$;

-- After an AI restart or crash: close the AI's open intervals where its evidence
-- ended. The time after that stays uncovered (= unobservable), never working.
CREATE OR REPLACE FUNCTION be_recover_open_intervals() RETURNS INTEGER
LANGUAGE plpgsql AS $$
DECLARE
  r RECORD;
  n INTEGER := 0;
BEGIN
  FOR r IN SELECT * FROM operator_state_intervals
            WHERE end_ts IS NULL AND superseded_at IS NULL AND source IN ('ai','recovery')
            FOR UPDATE LOOP
    IF COALESCE(r.last_evidence_ts, r.start_ts) <= r.start_ts THEN
      DELETE FROM operator_state_intervals WHERE id = r.id;
    ELSE
      UPDATE operator_state_intervals SET end_ts = r.last_evidence_ts WHERE id = r.id;
    END IF;
    INSERT INTO operator_state_transitions
      (organization_id, operator_id, prev_status, new_status, ts, reason, source)
    VALUES (r.organization_id, r.operator_id, r.status, 'UNKNOWN',
            COALESCE(r.last_evidence_ts, r.start_ts), 'AI restarted: interval closed at last evidence', 'recovery');
    n := n + 1;
  END LOOP;
  UPDATE technical_incidents SET end_ts = NOW() WHERE end_ts IS NULL AND kind <> 'ai_offline';
  RETURN n;
END $$;
