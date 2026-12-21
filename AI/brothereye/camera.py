import logging
import os
import threading
import time
from collections import deque
from datetime import datetime, timezone
from typing import Optional

import cv2
import numpy as np

from brothereye import config as cfg


def redact_source(source) -> str:
    """A camera URL for logs: user name and password replaced, so they never reach a log file."""
    import re
    return re.sub(r"//[^/@\s]*@", "//***:***@", str(source))
from brothereye import crops as crop_utils
from brothereye.database import PgWriter
from brothereye.detection import (
    ActionFrameClassifier, ScrewingDetector, ToolClassifier, WristMotionTracker,
    bbox_iou, blur_box, blur_by_mask, clamp,
    draw_skeleton, extract_people, fallback_label,
    feather_mask, hands_height, head_direction,
    movement_speed, posture,
)
from brothereye.identity import IdentityResolver
from brothereye.monitoring import CameraHealth, OperatorRegistry, Settings
from brothereye.tracking import (
    ActionDurationTracker, OscillationCycleCounter,
    WorkflowTracker, load_workflow, save_workflow,
)
from brothereye.wholebody import draw_hands

TRACK_DB_EVERY_S = 5.0
CAMERA_DB_EVERY_S = 2.0
TRACK_FORGET_S = 60.0

log = logging.getLogger(__name__)


class ActionSegmenter:
    """Smooths a noisy per-frame label stream into stable start/end events."""

    def __init__(self, start_n: int = 3, end_m: int = 3,
                 conf_start: float = 0.70, conf_end: float = 0.45):
        self.start_n     = start_n
        self.end_m       = end_m
        self.conf_start  = conf_start
        self.conf_end    = conf_end
        self.active_label      = None
        self.active_start_ts   = None
        self._hi = self._lo    = 0

    def update(self, label: str, conf: float, ts: float) -> tuple:
        if self.active_label is None:
            if label != "other" and conf >= self.conf_start:
                self._hi += 1
                if self._hi >= self.start_n:
                    self.active_label    = label
                    self.active_start_ts = ts
                    self._hi = self._lo  = 0
            else:
                self._hi = 0
            return None, None

        if label == self.active_label and conf >= self.conf_end:
            self._lo = 0
        else:
            self._lo += 1
            if self._lo >= self.end_m:
                dur      = ts - self.active_start_ts
                finished = {"label": self.active_label,
                            "start_ts": self.active_start_ts,
                            "end_ts": ts, "duration_s": dur}
                self.active_label = self.active_start_ts = None
                self._lo = self._hi = 0
                return finished, None

        return None, {"label": self.active_label,
                      "start_ts": self.active_start_ts,
                      "elapsed_s": ts - self.active_start_ts}


class CameraWorker:
    """Manages one camera: capture → AI inference → JPEG encoding."""

    def __init__(self, camera_id: str, source,
                 label: str = "",
                 zone: Optional[tuple] = None,
                 pose_model=None, seg_model=None,
                 wholebody=None,
                 action_classifier: Optional[ActionFrameClassifier] = None,
                 tool_classifier: Optional[ToolClassifier] = None,
                 workflow_steps: Optional[list] = None,
                 pg: Optional[PgWriter] = None,
                 n8n_session=None,
                 event_log: Optional[deque] = None,
                 registry: Optional[OperatorRegistry] = None,
                 store=None,
                 resolver: Optional[IdentityResolver] = None,
                 org_id: Optional[int] = None,
                 boot_id: str = "",
                 model_version: str = ""):

        self.camera_id          = camera_id
        self.source             = source
        self.label              = label or camera_id
        self.zone               = zone
        self.pose_model         = pose_model
        self.seg_model          = seg_model
        self.wholebody          = wholebody      # WholeBodyRefiner or None (YOLO keypoints only)
        self.action_classifier  = action_classifier
        self.tool_classifier    = tool_classifier
        self.pg                 = pg
        self.n8n_session        = n8n_session
        self.event_log          = event_log
        # Operator monitoring: temporary track ids are attributed to registered
        # operators by the resolver; evidence goes to the shared registry.
        self.registry           = registry
        self.store              = store
        self.resolver           = resolver
        self.org_id             = org_id
        self.latency_ms: Optional[float] = None
        self.boot_id            = boot_id
        self.model_version      = model_version
        self.health = (registry.camera(camera_id, org_id) if registry is not None
                       else CameraHealth(camera_id, Settings.from_dict(None)))
        self._track_first_seen: dict = {}
        self._track_last_seen:  dict = {}
        self._track_db_ts:      dict = {}
        self._last_cam_db_ts    = 0.0

        self._jpeg      = None
        self._jpeg_seq  = 0
        self._jpeg_cond = threading.Condition()
        self._stop_evt  = threading.Event()
        self._thread    = threading.Thread(
            target=self._run, daemon=True, name=f"cam-{camera_id}")
        # The reader thread decodes the stream continuously and keeps only the
        # newest frame, so slow AI processing never builds up a backlog/delay.
        self._frame      = None
        self._frame_seq  = 0
        self._frame_cond = threading.Condition()
        self._reader     = threading.Thread(
            target=self._read_loop, daemon=True, name=f"cam-{camera_id}-reader")
        self.fps_camera  = 0.0

        self._screw_detector = ScrewingDetector()
        self._wrist_trackers: dict = {}
        self._segmenters:     dict = {}
        self._dur_trackers:   dict = {}
        self._osc_counters:   dict = {}
        self._cycle_counts:   dict = {}
        self._last_centers:   dict = {}
        self._frame_count   = 0
        self._last_n8n_ts   = 0.0
        self._last_seg_boxes: list = []
        self._last_seg_masks: list = []

        self.workflow_tracker: Optional[WorkflowTracker] = None
        self._workflow_events: list = []
        self._workflow_steps:  list = []
        if workflow_steps:
            self.set_workflow(workflow_steps)

        self.fps_actual = 0.0
        self.connected  = False
        self.error      = ""
        self.started_at = datetime.now(timezone.utc).isoformat()

    @property
    def latest_jpeg(self) -> Optional[bytes]:
        with self._jpeg_cond:
            return self._jpeg

    def wait_jpeg(self, last_seq: int, timeout: float = 2.0) -> tuple:
        """Block until a frame newer than last_seq exists: (seq, jpeg)."""
        with self._jpeg_cond:
            self._jpeg_cond.wait_for(
                lambda: self._jpeg_seq != last_seq or self._stop_evt.is_set(),
                timeout=timeout)
            return self._jpeg_seq, self._jpeg

    def start(self) -> None:
        self._reader.start()
        self._thread.start()

    def stop(self) -> None:
        self._stop_evt.set()
        with self._frame_cond:
            self._frame_cond.notify_all()
        with self._jpeg_cond:
            self._jpeg_cond.notify_all()
        self._thread.join(timeout=5)
        self._reader.join(timeout=5)

    def status(self) -> dict:
        return {
            "id":         self.camera_id,
            "label":      self.label,
            "source":     str(self.source),
            "connected":  self.connected,
            "error":      self.error,
            "fps":        round(self.fps_actual, 1),
            "camera_fps": round(self.fps_camera, 1),
            "started_at": self.started_at,
            "problem":    self.health.problem,
            "latency_ms": round(self.latency_ms) if self.latency_ms is not None else None,
        }

    def set_workflow(self, steps: list, min_step_s: float = 3.0) -> None:
        self._workflow_steps  = list(steps)
        self.workflow_tracker = WorkflowTracker(steps, min_step_s)
        log.info("[%s] Workflow configured: %s", self.camera_id, steps)

    def cycle_status(self) -> dict:
        return {
            "camera_id":     self.camera_id,
            "cycle_counts":  dict(self._cycle_counts),
            "workflow":      self.workflow_tracker.status()
                             if self.workflow_tracker else {},
            "recent_events": self._workflow_events[-20:],
        }

    def _open_capture(self) -> cv2.VideoCapture:
        src = self.source
        if isinstance(src, int) or (isinstance(src, str) and src.isdigit()):
            return cv2.VideoCapture(int(src))
        if isinstance(src, str) and src.startswith("rtsp://"):
            low_latency = "fflags;nobuffer|flags;low_delay|max_delay;0|timeout;5000000"
            os.environ["OPENCV_FFMPEG_CAPTURE_OPTIONS"] = (
                "rtsp_transport;tcp|" + low_latency
                if cfg.RTSP_FORCE_TCP else low_latency
            )
            cap = cv2.VideoCapture(src, cv2.CAP_FFMPEG)
            cap.set(cv2.CAP_PROP_BUFFERSIZE, cfg.RTSP_BUFFER_SIZE)
            return cap
        return cv2.VideoCapture(src)

    def _read_loop(self) -> None:
        """Decode the stream as fast as it arrives; keep only the newest frame."""
        log.info("[%s] Starting (source=%s)", self.camera_id, redact_source(self.source))
        cap      = None
        backoff  = 2.0
        last_t   = time.time()
        while not self._stop_evt.is_set():
            if cap is None or not cap.isOpened():
                try:
                    if cap:
                        cap.release()
                    cap = self._open_capture()
                    if not cap.isOpened():
                        raise RuntimeError("VideoCapture did not open")
                    self.connected = True
                    self.error     = ""
                    log.info("[%s] Connected", self.camera_id)
                    backoff = 2.0
                except Exception as exc:
                    self.connected = False
                    self.error     = str(exc)
                    log.warning("[%s] Reconnect in %.0fs — %s",
                                self.camera_id, backoff, exc)
                    time.sleep(backoff)
                    backoff = min(backoff * 2, 30.0)
                    continue

            ok, frame = cap.read()
            if not ok or frame is None:
                self.connected = False
                self.error     = "Frame grab failed"
                cap.release()
                cap = None
                continue

            now = time.time()
            self.fps_camera = 0.9 * self.fps_camera + 0.1 / max(1e-6, now - last_t)
            last_t = now
            try:
                thumb = cv2.resize(cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY), (32, 32),
                                   interpolation=cv2.INTER_AREA)
            except Exception:
                thumb = None
            self.health.frame(now, thumb)
            with self._frame_cond:
                self._frame = frame
                self._frame_ts = now
                self._frame_seq += 1
                self._frame_cond.notify_all()

        if cap:
            cap.release()
        log.info("[%s] Reader stopped", self.camera_id)

    def _run(self) -> None:
        """Run the AI on the newest available frame, skipping any in between."""
        last_seq = 0
        last_t   = time.time()
        while not self._stop_evt.is_set():
            with self._frame_cond:
                self._frame_cond.wait_for(
                    lambda: self._frame_seq != last_seq or self._stop_evt.is_set(),
                    timeout=1.0)
                if self._stop_evt.is_set() or self._frame_seq == last_seq:
                    continue
                frame, last_seq = self._frame, self._frame_seq
                frame_ts = getattr(self, "_frame_ts", None)

            scale = 1.0
            if cfg.PROCESS_WIDTH and frame.shape[1] > cfg.PROCESS_WIDTH:
                scale = cfg.PROCESS_WIDTH / frame.shape[1]
                frame = cv2.resize(frame, (cfg.PROCESS_WIDTH,
                                           int(round(frame.shape[0] * scale))),
                                   interpolation=cv2.INTER_AREA)

            try:
                annotated, events = self._process(frame, scale)
                ok2, buf = cv2.imencode(
                    ".jpg", annotated,
                    [cv2.IMWRITE_JPEG_QUALITY, cfg.JPEG_QUALITY])
                if ok2:
                    with self._jpeg_cond:
                        self._jpeg = buf.tobytes()
                        self._jpeg_seq += 1
                        self._jpeg_cond.notify_all()
            except Exception as exc:
                log.error("[%s] Processing error: %s", self.camera_id, exc)
                continue

            now = time.time()
            self.fps_actual = 0.9 * self.fps_actual + 0.1 / max(1e-6, now - last_t)
            last_t = now
            if frame_ts is not None:
                # capture -> annotated frame ready: the delay a prediction carries
                lat = (now - frame_ts) * 1000.0
                self.latency_ms = lat if self.latency_ms is None else 0.9 * self.latency_ms + 0.1 * lat
            self.health.processed(now)
            if self.store is not None and now - self._last_cam_db_ts >= CAMERA_DB_EVERY_S:
                self._last_cam_db_ts = now
                self.store.camera_heartbeat(self.camera_id, self.health.last_frame_ts,
                                            now, self.health.problem, round(self.fps_actual, 1))

            if (cfg.N8N_ENABLED and self.n8n_session and events
                    and (time.time() - self._last_n8n_ts) >= cfg.SEND_EVERY_SEC):
                for ev in events:
                    try:
                        self.n8n_session.post(cfg.N8N_URL, json=ev, timeout=3)
                    except Exception:
                        pass
                self._last_n8n_ts = time.time()

        log.info("[%s] Stopped", self.camera_id)

    def _infer_every(self) -> tuple[int, int]:
        """Per-organization inference cadence (tool, action), env/config defaults otherwise."""
        if self.registry is not None and self.org_id is not None:
            try:
                st = self.registry.settings_for(self.org_id)
                return max(1, int(st.tool_infer_every)), max(1, int(st.action_infer_every))
            except Exception:
                pass
        return cfg.TOOL_INFER_EVERY, cfg.ACTION_INFER_EVERY

    def _process(self, frame: np.ndarray, scale: float = 1.0) -> tuple:
        h, w            = frame.shape[:2]
        self._frame_count += 1
        if self.zone is not None:
            zx, zy, zw, zh = (int(round(v * scale)) for v in self.zone)
        else:
            zx, zy, zw, zh = 0, 0, w, h
        now             = time.time()
        now_iso         = datetime.now(timezone.utc).isoformat()
        tool_every, action_every = self._infer_every()

        pose_results = self.pose_model.track(
            frame, persist=True, verbose=False,
            conf=cfg.POSE_CONF, iou=cfg.POSE_IOU, device=cfg.DEVICE)
        people = extract_people(pose_results[0])
        if self.wholebody is not None:
            self.wholebody.refine(frame, people, (zx, zy, zw, zh))
        # Classifier crops must come from the clean frame: the frame below gets
        # privacy-blurred and annotated, which the models were never trained on.
        raw = frame.copy()

        if self._frame_count % cfg.SEG_INFER_EVERY == 0:
            seg_results = self.seg_model.predict(
                frame, verbose=False, conf=cfg.SEG_CONF,
                classes=[0], device=cfg.DEVICE)
            s0 = seg_results[0]
            seg_boxes, seg_masks = [], []
            if s0.boxes is not None and len(s0.boxes) > 0 and s0.masks is not None:
                for i, row in enumerate(s0.boxes.xyxy.cpu().numpy()):
                    seg_boxes.append(tuple(row.tolist()))
                    mask = s0.masks.data[i].cpu().numpy().astype(np.float32)
                    seg_masks.append(cv2.resize(mask, (w, h)) > cfg.SEG_MASK_THRESH)
            self._last_seg_boxes, self._last_seg_masks = seg_boxes, seg_masks
        else:
            seg_boxes, seg_masks = self._last_seg_boxes, self._last_seg_masks

        cv2.rectangle(frame, (zx, zy), (zx+zw, zy+zh), (255, 0, 0), 2)
        cv2.putText(frame, self.label, (zx+4, zy-8),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.55, (255, 0, 0), 1)

        all_events = []

        # Only people inside the workstation zone can be attributed to its operator.
        zone_ids = []
        for person in people:
            bx1, by1, bx2, by2 = person["bbox"]
            pcx, pcy = (bx1 + bx2) / 2.0, (by1 + by2) / 2.0
            # id -1 = detection the tracker has not assigned yet: never attributable.
            if person["id"] >= 0 and (zx < pcx < zx + zw) and (zy < pcy < zy + zh):
                zone_ids.append(person["id"])
        attributions = self.resolver.resolve(zone_ids, now) if self.resolver else {}

        for person in people:
            tid             = person["id"]
            x1, y1, x2, y2 = person["bbox"]
            kpts            = person["kpts"]

            # Temporary track id ("T<id>") unless verified as a registered operator.
            attr = attributions.get(tid)
            op_name = attr.assignment.operator_name if attr else f"T{tid}"
            self._track_first_seen.setdefault(tid, now)
            self._track_last_seen[tid] = now

            if tid not in self._segmenters:
                self._segmenters[tid] = ActionSegmenter()

            best_iou, best_mask = 0.0, None
            for sb, sm in zip(seg_boxes, seg_masks):
                iou = bbox_iou((x1, y1, x2, y2), sb)
                if iou > best_iou:
                    best_iou, best_mask = iou, sm
            if best_mask is not None and best_iou >= 0.15:
                blur_by_mask(frame,
                             feather_mask(best_mask, k=cfg.MASK_FEATHER),
                             k=cfg.BLUR_K)
            else:
                blur_box(frame, x1, y1, x2, y2, k=cfg.BLUR_K)

            cx, cy  = (x1+x2)/2.0, (y1+y2)/2.0
            in_zone = (zx < cx < zx+zw) and (zy < cy < zy+zh)
            # Motion heuristics use pixel thresholds tuned at camera resolution,
            # so feed them native-resolution coordinates, not downscaled ones.
            inv     = 1.0 / scale
            kpts_n  = ([(p[0]*inv, p[1]*inv) if p is not None else None
                        for p in kpts] if kpts else kpts)
            speed   = movement_speed(
                (self.camera_id, tid), cx*inv, cy*inv, now, self._last_centers)

            ix1 = clamp(int(x1), 0, w-1);  iy1 = clamp(int(y1), 0, h-1)
            ix2 = clamp(int(x2), 0, w-1);  iy2 = clamp(int(y2), 0, h-1)

            hand_crop   = None
            person_crop = None
            if ix2 > ix1 and iy2 > iy1:
                pbox        = (ix1, iy1, ix2, iy2)
                hand_crop   = crop_utils.hand_crop(
                    raw, crop_utils.wrists_from_kpts(kpts), pbox)
                person_crop = crop_utils.person_crop(raw, pbox)

            tool_label, tool_conf = None, 0.0
            if (self.tool_classifier is not None
                    and hand_crop is not None
                    and hand_crop.size > 0
                    and self._frame_count % tool_every == 0):
                try:
                    tool_label, tool_conf = self.tool_classifier.predict(hand_crop)
                except Exception:
                    pass

            tracker      = self._wrist_trackers.setdefault(tid, WristMotionTracker())
            motion_feats = tracker.update(kpts_n)
            motion_label, motion_conf = self._screw_detector.classify(
                motion_feats, hand_crop=hand_crop)

            action_label, action_conf = None, None
            if (self.action_classifier is not None
                    and person_crop is not None
                    and person_crop.size > 0
                    and self._frame_count % action_every == 0):
                try:
                    action_label, action_conf = self.action_classifier.predict(person_crop)
                except Exception:
                    pass

            if tool_label is not None and tool_conf >= cfg.TOOL_CONF_MIN:
                action, conf = tool_label, tool_conf
            else:
                action, conf = self._screw_detector.fuse(
                    motion_label, motion_conf, action_label, action_conf)

            heuristic = False
            if action in ("unknown",):
                action = fallback_label(
                    head_direction(kpts_n), hands_height(kpts_n),
                    posture(kpts_n), speed, in_zone)
                conf = 0.55
                heuristic = True

            # Posture heuristics are a display hint only: they are never evidence
            # of work (the old code counted "visible" as "working").
            if attr is not None and self.registry is not None:
                a = attr.assignment
                shift = ((a.shift_start, a.shift_end)
                         if a.shift_start is not None and a.shift_end is not None else None)
                self.registry.observe(a.operator_id, a.org_id, now,
                                      None if heuristic else action, float(conf),
                                      self.camera_id, a.station_id, shift)
            if self.store is not None and now - self._track_db_ts.get(tid, 0.0) >= TRACK_DB_EVERY_S:
                self._track_db_ts[tid] = now
                self.store.track_seen(
                    self.camera_id, f"{self.boot_id}:{tid}", self._track_first_seen[tid], now,
                    attr.assignment.operator_id if attr else None,
                    attr.method if attr else None, attr.confidence if attr else None)

            dur_tracker = self._dur_trackers.setdefault(
                tid, ActionDurationTracker(min_duration_s=3.0, end_gap_s=1.5))
            cycle_ev = dur_tracker.update(action, now)
            if cycle_ev and cycle_ev["type"] == "action_complete":
                counts = self._cycle_counts.setdefault(op_name, {})
                counts[action] = cycle_ev["cycle_count"]
                if self.pg:
                    self.pg.insert_cycle(
                        self.camera_id, op_name, action,
                        cycle_ev["cycle_count"], cycle_ev["duration_s"], now_iso)
                tagged = {**cycle_ev, "camera_id": self.camera_id,
                          "worker_name": op_name, "event_time": now_iso}
                self._workflow_events.append(tagged)
                if self.event_log is not None:
                    self.event_log.append(tagged)

            if action == "screwing" and kpts_n:
                wrist = (_kpt(kpts_n, 9) or _kpt(kpts_n, 10))
                if wrist:
                    osc = self._osc_counters.setdefault(
                        tid, OscillationCycleCounter())
                    osc.update(wrist[0], wrist[1], now)

            if self.workflow_tracker is not None:
                wf_ev = self.workflow_tracker.update(action, now)
                if wf_ev is not None:
                    import json as _json
                    wf_ev["camera_id"]  = self.camera_id
                    wf_ev["event_time"] = now_iso
                    self._workflow_events.append(wf_ev)
                    if self.event_log is not None:
                        self.event_log.append(wf_ev)
                    if wf_ev["type"] == "workflow_complete" and self.pg:
                        self.pg.insert_workflow(
                            self.camera_id,
                            _json.dumps(wf_ev["steps"]),
                            wf_ev["duration_s"],
                            datetime.fromtimestamp(
                                wf_ev["start_ts"], tz=timezone.utc).isoformat(),
                            now_iso,
                            wf_ev["cycle_count"])
                    log.info("[%s] %s", self.camera_id, wf_ev["type"])

            finished, active = self._segmenters[tid].update(action, float(conf), now)

            ev = {"camera_id": self.camera_id, "worker_name": op_name,
                  "activity_type": action, "confidence": round(float(conf), 3),
                  "event_time": now_iso}
            all_events.append(ev)
            if self.event_log is not None:
                self.event_log.append(ev)

            if finished and self.store is not None:
                self.store.recognized_action(
                    self.camera_id, attr.assignment.operator_id if attr else None,
                    f"{self.boot_id}:{tid}", finished["label"], finished["start_ts"],
                    finished["end_ts"], None, self.model_version)

            colour  = cfg.ACTION_COLOURS.get(action, cfg.DEFAULT_COLOUR)
            cv2.rectangle(frame,
                          (int(x1), int(y1)), (int(x2), int(y2)),
                          colour, 2)
            draw_skeleton(frame, kpts)
            draw_hands(frame, person.get("hands"))
            label_txt = f"{op_name}  {action}  {conf:.2f}"
            if active:
                label_txt += f"  {active['elapsed_s']:.1f}s"
            cv2.putText(frame, label_txt,
                        (int(x1), max(20, int(y1) - 10)),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 255, 0), 2)

        if self._frame_count % 300 == 0:
            self._forget_tracks(now)
        return frame, all_events

    def _forget_tracks(self, now: float) -> None:
        """Drop per-track state of tracks gone for a while (bounded memory)."""
        for tid in [t for t, ts in self._track_last_seen.items() if now - ts > TRACK_FORGET_S]:
            for d in (self._track_last_seen, self._track_first_seen, self._track_db_ts,
                      self._segmenters, self._dur_trackers, self._osc_counters,
                      self._wrist_trackers):
                d.pop(tid, None)


def _kpt(kpts, idx):
    return kpts[idx] if (kpts and len(kpts) > idx and kpts[idx] is not None) else None
