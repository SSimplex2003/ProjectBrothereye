-- Migration 006: camera ownership
-- Every camera belongs to the user who added it; only that user can see it,
-- its stream URL or its video. Idempotent (the backend also runs it at startup).

ALTER TABLE cameras ADD COLUMN IF NOT EXISTS owner_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS idx_cameras_owner ON cameras(owner_user_id);

-- Cameras that existed before ownership go to the first administrator.
-- If no account exists yet, the first account created adopts them instead.
UPDATE cameras
   SET owner_user_id = (SELECT id FROM users WHERE role = 'admin' ORDER BY created_at, id LIMIT 1)
 WHERE owner_user_id IS NULL
   AND EXISTS (SELECT 1 FROM users WHERE role = 'admin');

-- Stations used to store the AI server's direct URL (http://<host>:5000/stream/<id>).
-- The AI server is no longer reachable from browsers: point them at the owner-checked
-- relay instead, and drop anything else (it could be a raw camera URL with credentials).
UPDATE stations
   SET camera_stream_url = '/api/stream/video/' || regexp_replace(camera_stream_url, '^https?://[^/]+/stream/', '')
 WHERE camera_stream_url ~ '^https?://[^/]+/stream/[^/?#]+$';
UPDATE stations
   SET camera_stream_url = NULL
 WHERE camera_stream_url IS NOT NULL
   AND camera_stream_url !~ '^/api/stream/(video|rtsp)/[^/?#]+$';
