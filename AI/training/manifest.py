"""Dataset manifest: one row per training video, with source, licence and recording.

    python AI/training/manifest.py            # update AI/training/manifest.csv and print the report
    python AI/training/manifest.py --check    # report only; exit 1 if any action is short of --min

Raw videos are not committed (see .gitignore), the manifest is. Columns you fill
in by hand (source_url, licence, recording_id, operator_id, conditions, verified,
notes) are kept when the script runs again; new videos are appended, missing ones
are marked ``missing``.

``recording_id`` groups clips cut from the same recording. Clips of one recording
are one training video, not several: the per-action count uses distinct
recording ids, and ``split_by_group`` keeps a recording (and an operator) on one
side of the train/test split. The script only *suggests* a recording id from the
file name (stock-footage names differ only in their trailing timestamp); a person
confirms it by setting ``verified`` to ``yes``.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import random
import re
import sys
from collections.abc import Callable, Iterable
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DATA_DIR = ROOT / "actions_dataset"
MANIFEST = Path(__file__).resolve().parent / "manifest.csv"
VIDEO_EXTS = {".mp4", ".avi", ".mov", ".mkv", ".webm"}
SKIP_DIRS = {"tool_crops", "action_crops"}
MIN_RECORDINGS = 20

COLUMNS = ["video", "action", "recording_id", "operator_id", "source_url", "licence",
           "camera_angle", "lighting", "environment", "duration_s", "fps", "frames",
           "sha256", "verified", "status", "notes"]
MANUAL = {"recording_id", "operator_id", "source_url", "licence", "camera_angle", "lighting",
          "environment", "verified", "notes"}

_STAMP = re.compile(r"-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}-utc$", re.IGNORECASE)


def suggest_recording_id(path: Path) -> str:
    """File stem without stock-footage timestamp / codec suffix."""
    stem = path.name
    while Path(stem).suffix.lower() in VIDEO_EXTS | {".h264", ".h265"}:
        stem = Path(stem).stem
    return _STAMP.sub("", stem).lower()


def probe_video(path: Path) -> tuple[float | None, float | None, int | None]:
    """(duration_s, fps, frames) via OpenCV; Nones if it cannot be read."""
    try:
        import cv2
    except ImportError:  # pragma: no cover - cv2 ships with the AI server
        return None, None, None
    cap = cv2.VideoCapture(str(path))
    try:
        frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        fps = float(cap.get(cv2.CAP_PROP_FPS) or 0)
    finally:
        cap.release()
    if frames <= 0 or fps <= 0:
        return None, None, None
    return round(frames / fps, 2), round(fps, 3), frames


def sha256(path: Path, chunk: int = 1 << 20) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(chunk), b""):
            h.update(block)
    return h.hexdigest()


def scan(data_dir: Path) -> list[tuple[str, Path]]:
    out = []
    if not data_dir.is_dir():
        return out
    for cls in sorted(p for p in data_dir.iterdir() if p.is_dir() and p.name not in SKIP_DIRS):
        for v in sorted(cls.iterdir()):
            if v.suffix.lower() in VIDEO_EXTS:
                out.append((cls.name, v))
    return out


def read_manifest(path: Path) -> list[dict]:
    if not path.exists():
        return []
    with path.open(newline="", encoding="utf-8") as f:
        return [{c: row.get(c, "") or "" for c in COLUMNS} for row in csv.DictReader(f)]


def write_manifest(path: Path, rows: Iterable[dict]) -> None:
    with path.open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=COLUMNS, lineterminator="\n")
        w.writeheader()
        for r in rows:
            w.writerow({c: r.get(c, "") for c in COLUMNS})


def update(data_dir: Path, existing: list[dict],
           probe: Callable[[Path], tuple] = probe_video,
           digest: Callable[[Path], str] = sha256) -> list[dict]:
    """Merge the videos on disk into the manifest rows, keeping hand-filled columns."""
    by_video = {r["video"]: r for r in existing}
    seen = set()
    rows = []
    for action, path in scan(data_dir):
        key = path.relative_to(data_dir).as_posix()
        seen.add(key)
        old = by_video.get(key, {})
        duration, fps, frames = probe(path)
        row = {c: old.get(c, "") for c in COLUMNS}
        row.update(video=key, action=action, status="present",
                   duration_s="" if duration is None else duration,
                   fps="" if fps is None else fps, frames="" if frames is None else frames,
                   sha256=digest(path))
        if not row["recording_id"]:
            row["recording_id"] = suggest_recording_id(path)
        if not row["verified"]:
            row["verified"] = "no"
        rows.append(row)
    for key, old in by_video.items():
        if key not in seen:
            rows.append({**old, "status": "missing"})
    return sorted(rows, key=lambda r: (r["action"], r["video"]))


def report(rows: list[dict], minimum: int = MIN_RECORDINGS,
           actions: Iterable[str] = ()) -> tuple[list[str], bool]:
    """Human-readable per-action summary; ok is False if any action is short."""
    present = [r for r in rows if r["status"] == "present"]
    names = sorted({r["action"] for r in present} | set(actions))
    lines = [f"{'action':<14}{'videos':>7}{'recordings':>12}{'verified':>10}{'no licence':>12}  status"]
    ok = True
    for a in names:
        rs = [r for r in present if r["action"] == a]
        recs = {r["recording_id"] for r in rs}
        verified = sum(r["verified"].lower() == "yes" for r in rs)
        no_lic = sum(not r["licence"].strip() for r in rs)
        short = len(recs) < minimum
        ok = ok and not short
        lines.append(f"{a:<14}{len(rs):>7}{len(recs):>12}{verified:>10}{no_lic:>12}  "
                     + (f"needs {minimum - len(recs)} more recordings" if short else "ok"))
    dup = {}
    for r in present:
        dup.setdefault(r["sha256"], []).append(r["video"])
    for vids in dup.values():
        if len(vids) > 1:
            lines.append("identical files (count once): " + ", ".join(vids))
    return lines, ok


def split_by_group(rows: list[dict], test_fraction: float = 0.2, seed: int = 0) -> dict[str, str]:
    """video -> 'train' | 'test', per action, never splitting a recording or an operator."""
    rng = random.Random(seed)
    out: dict[str, str] = {}
    for action in sorted({r["action"] for r in rows}):
        rs = [r for r in rows if r["action"] == action and r["status"] == "present"]
        # recordings sharing an operator form one group
        parent: dict[str, str] = {}

        def find(x: str) -> str:
            while parent.setdefault(x, x) != x:
                x = parent[x]
            return x
        for r in rs:
            a = find("rec:" + r["recording_id"])
            if r["operator_id"]:
                parent[a] = find("op:" + r["operator_id"])
        groups: dict[str, list[str]] = {}
        for r in rs:
            groups.setdefault(find("rec:" + r["recording_id"]), []).append(r["video"])
        keys = sorted(groups)
        rng.shuffle(keys)
        n_test = int(round(len(keys) * test_fraction)) if len(keys) > 1 else 0
        for i, k in enumerate(keys):
            for v in groups[k]:
                out[v] = "test" if i < n_test else "train"
    return out


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    ap.add_argument("--data", type=Path, default=DATA_DIR)
    ap.add_argument("--manifest", type=Path, default=MANIFEST)
    ap.add_argument("--min", type=int, default=MIN_RECORDINGS, help="recordings needed per action")
    ap.add_argument("--check", action="store_true", help="do not write; exit 1 if an action is short")
    args = ap.parse_args(argv)
    existing = read_manifest(args.manifest)
    actions = [d.name for d in args.data.iterdir()
               if d.is_dir() and d.name not in SKIP_DIRS] if args.data.is_dir() else []
    rows = existing if args.check else update(args.data, existing)
    if not args.check:
        write_manifest(args.manifest, rows)
        print(f"Wrote {args.manifest} ({len(rows)} rows)")
    lines, ok = report(rows, args.min, actions)
    print("\n".join(lines))
    return 0 if ok or not args.check else 1


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
