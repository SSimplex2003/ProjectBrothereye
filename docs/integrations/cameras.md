# Cameras

BrotherEye has two ways of showing video. Adding or changing a camera needs the operator or admin role, and
**a camera is only visible to the account that added it** - see [Camera ownership](../security/access-control.md#camera-ownership).

| Path | Used by | Processing |
|---|---|---|
| **AI cameras** | *AI Cameras* page, camera tiles, stations linked to an AI camera | The Python AI server reads the source, runs the [AI pipeline](../architecture/ai-pipeline.md) and produces an annotated, privacy-blurred MJPEG stream. The API relays it to the owner at `/api/stream/video/<id>`. |
| **RTSP transcode** | Station live view when the station's camera mode is `rtsp` | The API converts the camera's stored source to MJPEG with ffmpeg (`/api/stream/rtsp/<id>`). No AI, no blur. Owner only. |

## Adding an AI camera

*AI Cameras* → **Add camera**: give an id (it becomes the camera name: letters, digits, space, `_`, `.`, `-`, up
to 64 characters) and a source. The API saves it in the `cameras` table as yours, then registers it with the AI
server. Your cameras are registered again automatically whenever the Cameras page loads while the AI server is
running.

To show a camera on a station, pick it in the station's settings; only your own cameras can be chosen, and other
users see the station without video.

To start cameras together with the AI server instead, use `INIT_CAMERAS`
([Configuration](../getting-started/configuration.md#ai-server-ai-python)).

## Source formats

| Source | Example |
|---|---|
| USB / built-in webcam | `0`, `1`, … (device index) |
| RTSP IP camera | `rtsp://user:password@192.168.0.101:554/<path>` |
| HTTP MJPEG camera | `http://192.168.0.102/video.mjpg` |

Common RTSP paths (check your camera's manual; the main stream is usually `…0`/`…01`, the sub-stream `…1`/`…02`):

| Brand | Main stream path |
|---|---|
| Dahua (incl. Hero A1) | `/cam/realmonitor?channel=1&subtype=0` (sub-stream: `subtype=1`) |
| Hikvision | `/Streaming/Channels/101` (sub-stream: `102`) |
| Reolink | `/h264Preview_01_main` (sub-stream: `_sub`) |

Tips:

- Always include the port (`:554`); some cameras refuse the connection without it.
- The AI server forces RTSP over TCP and keeps a one-frame buffer to keep latency low.
- Test a URL first in VLC (*Media → Open Network Stream*).
- Camera URLs contain the camera's password. They are stored in the `cameras` table and shown only to the
  camera's owner, on the Cameras page; video always goes through the relay, so the URL never reaches a viewer.
  Still use a dedicated low-privilege camera account, and never commit real camera URLs to the repository.
- The camera's own web interface and RTSP port are outside BrotherEye: put cameras on their own VLAN or
  firewall them so only the BrotherEye server can reach them.

## Privacy

The AI server blurs every tracked person before frames are streamed: by their YOLO segmentation mask, or by
their bounding box when no mask matches. Frames are not written to disk. Activity results (action, duration, cycle counts) are written to Postgres; see
[AI server API → Postgres tables](../api/ai-server.md#postgres-tables).
