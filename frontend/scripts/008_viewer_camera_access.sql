-- Migration 008: camera access for viewers
-- Viewers see no camera, video or camera event unless the organization's
-- administrator grants it per viewer. A viewer may ask for it; the request is
-- shown to the administrator on Members. Idempotent (also run at API start-up).

ALTER TABLE users ADD COLUMN IF NOT EXISTS can_view_cameras BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS camera_access_requested_at TIMESTAMPTZ;
