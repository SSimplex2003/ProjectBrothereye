-- Migration 007: organizations (multi-tenant workspaces)
--
-- Every account belongs to exactly one organization. Registering creates a new,
-- empty organization whose registrant is its one and only administrator; other
-- people join an organization only as read-only viewers, through an invitation
-- the administrator sends by email. Every piece of factory data (stations,
-- cameras, shifts, planning, cycle templates, alerts and the AI's activity
-- records) carries organization_id, and the API only ever reads and writes the
-- caller's own organization.
--
-- Idempotent: the backend runs this file at every start-up. The one-time
-- conversion of an existing single-tenant database happens inside the DO block
-- below, which does nothing once every account has an organization.

CREATE TABLE IF NOT EXISTS organizations (
  id         SERIAL PRIMARY KEY,
  name       VARCHAR(120) NOT NULL,
  created_at TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

ALTER TABLE users ADD COLUMN IF NOT EXISTS organization_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE;

-- Invitations: the token itself is e-mailed and never stored, only SHA-256(token).
CREATE TABLE IF NOT EXISTS invitations (
  id              SERIAL PRIMARY KEY,
  organization_id INTEGER      NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  email           VARCHAR(254) NOT NULL,
  token_hash      CHAR(64)     NOT NULL UNIQUE,
  invited_by      INTEGER      REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  expires_at      TIMESTAMPTZ  NOT NULL,
  accepted_at     TIMESTAMPTZ,
  revoked_at      TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_invitations_org ON invitations(organization_id);

-- The AI server writes these two tables (docs/api/ai-server.md). No earlier
-- migration creates them, so on a fresh database they are created here, with the
-- documented columns, before they get their tenant column.
CREATE TABLE IF NOT EXISTS cycle_logs (
  id          SERIAL PRIMARY KEY,
  camera_id   TEXT,
  worker_name TEXT,
  action_type TEXT,
  cycle_count INTEGER,
  duration_s  NUMERIC,
  ts          TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS workflow_cycles (
  id          SERIAL PRIMARY KEY,
  camera_id   TEXT,
  steps       TEXT,
  duration_s  NUMERIC,
  start_time  TIMESTAMPTZ,
  end_time    TIMESTAMPTZ,
  cycle_count INTEGER
);

-- Tenant column on every data table.
ALTER TABLE cameras         ADD COLUMN IF NOT EXISTS organization_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE;
ALTER TABLE stations        ADD COLUMN IF NOT EXISTS organization_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE;
ALTER TABLE shifts          ADD COLUMN IF NOT EXISTS organization_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE;
ALTER TABLE station_plan    ADD COLUMN IF NOT EXISTS organization_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE;
ALTER TABLE cycle_templates ADD COLUMN IF NOT EXISTS organization_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE;
ALTER TABLE alerts          ADD COLUMN IF NOT EXISTS organization_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE;
ALTER TABLE activity_state  ADD COLUMN IF NOT EXISTS organization_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE;
ALTER TABLE activity_logs   ADD COLUMN IF NOT EXISTS organization_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE;
ALTER TABLE cycle_logs      ADD COLUMN IF NOT EXISTS organization_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE;
ALTER TABLE workflow_cycles ADD COLUMN IF NOT EXISTS organization_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE;

-- The id the AI server knows a camera by. It must be unique across all
-- organizations (two companies may both have a "Line 1"), so new cameras get
-- "o<org>_<name>"; cameras that existed before keep their name, which is what
-- their trained workflow files and recorded operator ids already use.
ALTER TABLE cameras ADD COLUMN IF NOT EXISTS ai_id TEXT;
UPDATE cameras SET ai_id = name WHERE ai_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_cameras_ai_id ON cameras(ai_id);

-- One-time conversion of a database that predates organizations. Runs only
-- while some account has no organization, so it never fires again afterwards.
DO $$
DECLARE
  new_org INTEGER;
  legacy_owner INTEGER;
  legacy INTEGER;
  u RECORD;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM users WHERE organization_id IS NULL) THEN
    RETURN;
  END IF;
  -- Only the very first conversion hands out the existing data.
  IF NOT EXISTS (SELECT 1 FROM users WHERE organization_id IS NOT NULL) THEN
    -- The oldest administrator (or, failing that, the oldest account) keeps it.
    SELECT id INTO legacy_owner FROM users ORDER BY (role = 'admin') DESC, created_at, id LIMIT 1;
  END IF;
  -- Every account becomes the administrator of its own organization, exactly as
  -- if it had registered today; all but the legacy owner's start empty.
  FOR u IN SELECT id, email FROM users WHERE organization_id IS NULL ORDER BY created_at, id LOOP
    INSERT INTO organizations (name) VALUES (left(split_part(u.email, '@', 2), 120)) RETURNING id INTO new_org;
    UPDATE users SET organization_id = new_org, role = 'admin' WHERE id = u.id;
    IF u.id = legacy_owner THEN legacy := new_org; END IF;
  END LOOP;
  IF legacy IS NOT NULL THEN
    UPDATE cameras         SET organization_id = legacy WHERE organization_id IS NULL;
    UPDATE stations        SET organization_id = legacy WHERE organization_id IS NULL;
    UPDATE shifts          SET organization_id = legacy WHERE organization_id IS NULL;
    UPDATE station_plan    SET organization_id = legacy WHERE organization_id IS NULL;
    UPDATE cycle_templates SET organization_id = legacy WHERE organization_id IS NULL;
    UPDATE alerts          SET organization_id = legacy WHERE organization_id IS NULL;
    UPDATE activity_state  SET organization_id = legacy WHERE organization_id IS NULL;
    UPDATE activity_logs   SET organization_id = legacy WHERE organization_id IS NULL;
    UPDATE cycle_logs      SET organization_id = legacy WHERE organization_id IS NULL;
    UPDATE workflow_cycles SET organization_id = legacy WHERE organization_id IS NULL;
  END IF;
END $$;

-- Roles: 'admin' (the organization's owner) and 'viewer'. The old 'operator' role is gone.
UPDATE users SET role = 'viewer' WHERE role NOT IN ('admin', 'viewer');
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('admin', 'viewer'));
-- Exactly one administrator per organization.
CREATE UNIQUE INDEX IF NOT EXISTS uniq_org_admin ON users(organization_id) WHERE role = 'admin';
CREATE INDEX IF NOT EXISTS idx_users_org ON users(organization_id);

-- Cameras now belong to the organization, not to whoever typed them in.
UPDATE cameras c SET organization_id = u.organization_id
  FROM users u WHERE c.organization_id IS NULL AND c.owner_user_id = u.id;

-- Names are unique per organization, not globally.
ALTER TABLE stations DROP CONSTRAINT IF EXISTS stations_name_key;
ALTER TABLE cameras  DROP CONSTRAINT IF EXISTS cameras_name_key;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_stations_org_name ON stations(organization_id, name);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_cameras_org_name  ON cameras(organization_id, name);

CREATE INDEX IF NOT EXISTS idx_cameras_org         ON cameras(organization_id);
CREATE INDEX IF NOT EXISTS idx_stations_org        ON stations(organization_id);
CREATE INDEX IF NOT EXISTS idx_shifts_org          ON shifts(organization_id);
CREATE INDEX IF NOT EXISTS idx_station_plan_org    ON station_plan(organization_id, plan_date);
CREATE INDEX IF NOT EXISTS idx_cycle_templates_org ON cycle_templates(organization_id);
CREATE INDEX IF NOT EXISTS idx_alerts_org          ON alerts(organization_id, plan_date);
CREATE INDEX IF NOT EXISTS idx_activity_logs_org   ON activity_logs(organization_id, start_time);
CREATE INDEX IF NOT EXISTS idx_activity_state_org  ON activity_state(organization_id);

-- The AI server writes activity and cycle rows knowing only its camera id (and
-- operator ids of the form "<camera id>_Op<n>"). These triggers stamp each row
-- with the organization that owns that camera, so the AI server needs no
-- knowledge of tenants and its rows are never visible to another organization.
CREATE OR REPLACE FUNCTION be_org_for_ai_camera(cam TEXT) RETURNS INTEGER
LANGUAGE sql STABLE AS $$
  SELECT organization_id FROM cameras WHERE ai_id = cam LIMIT 1
$$;

CREATE OR REPLACE FUNCTION be_stamp_org_from_camera() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.organization_id IS NULL THEN
    NEW.organization_id := be_org_for_ai_camera(NEW.camera_id);
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION be_stamp_org_from_worker() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.organization_id IS NULL AND NEW.worker_name IS NOT NULL THEN
    NEW.organization_id := be_org_for_ai_camera(regexp_replace(NEW.worker_name, '_Op[0-9]+$', ''));
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_cycle_logs_org ON cycle_logs;
CREATE TRIGGER trg_cycle_logs_org BEFORE INSERT ON cycle_logs
  FOR EACH ROW EXECUTE FUNCTION be_stamp_org_from_camera();
DROP TRIGGER IF EXISTS trg_workflow_cycles_org ON workflow_cycles;
CREATE TRIGGER trg_workflow_cycles_org BEFORE INSERT ON workflow_cycles
  FOR EACH ROW EXECUTE FUNCTION be_stamp_org_from_camera();
DROP TRIGGER IF EXISTS trg_activity_logs_org ON activity_logs;
CREATE TRIGGER trg_activity_logs_org BEFORE INSERT ON activity_logs
  FOR EACH ROW EXECUTE FUNCTION be_stamp_org_from_worker();
DROP TRIGGER IF EXISTS trg_activity_state_org ON activity_state;
CREATE TRIGGER trg_activity_state_org BEFORE INSERT OR UPDATE ON activity_state
  FOR EACH ROW EXECUTE FUNCTION be_stamp_org_from_worker();
