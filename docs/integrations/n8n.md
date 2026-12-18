# n8n (optional)

The AI server writes activity straight to Postgres, so n8n is **not required**. It is kept as an optional hook for
forwarding events to other systems (chat alerts, MES, spreadsheets).

## Enabling forwarding

Start the AI server with:

```powershell
$env:N8N_ENABLED = "1"
$env:N8N_URL = "http://localhost:5678/webhook/work-monitor"   # default
.venv\Scripts\python.exe AI\server.py
```

Each camera then posts its recent events to `N8N_URL` as JSON, one request per event, in batches at most once
every `SEND_EVERY_SEC` seconds (default `1.0`), with a 3-second timeout. Errors are ignored, but the requests
are made inside the camera loop: if n8n is unreachable (rather than refusing connections) each request can stall
that camera for up to 3 seconds. Keep n8n reachable, or leave forwarding off. An event looks like:

```json
{
  "camera_id": "cam1",
  "worker_name": "cam1_Op1",
  "activity_type": "screwing",
  "confidence": 0.87,
  "event_time": "2026-12-17T10:00:00.000Z"
}
```

## The included workflow

`frontend/backend/n8n-workflow.json` is an importable n8n workflow (*Workflows → Import from file*):

1. **Webhook** `POST /webhook/work-monitor` receives the event.
2. **Normalize** (code) cleans `worker_name` / `activity_type`.
3. **Select Postgres** reads the worker's last state from `activity_state`.
4. **Calculate** (code) decides whether the activity changed and, if so, the duration of the previous one.
5. **Store** inserts the finished activity into `activity_logs` and **upserts** the new state into `activity_state`.

Give the Postgres nodes credentials for the `factory_manager` database. Because the AI server already writes
these tables itself, run this workflow **or** the AI server's direct writes (`PG_DSN`), not both, or activities
are counted twice. To use only n8n, start the AI server with `PG_DSN` set to an empty string.

## Security

The n8n webhook is not authenticated by BrotherEye. Keep n8n on the internal network, or enable header
authentication on the webhook node.
