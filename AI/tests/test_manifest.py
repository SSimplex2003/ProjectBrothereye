import re

from training import manifest as m


def _ds(tmp_path):
    d = tmp_path / "actions_dataset"
    for cls, files in {"screwing": ["a-2025-12-17-16-21-37-utc.mp4", "a-2025-12-17-16-21-39-utc.mp4", "b.mov"],
                       "cutting": ["c.h264.mp4", "notes.txt"], "milling": [], "tool_crops": ["x.mp4"]}.items():
        (d / cls).mkdir(parents=True)
        for f in files:
            (d / cls / f).write_bytes(f.encode())
    return d


def test_update_keeps_manual_columns_and_marks_missing(tmp_path):
    d = _ds(tmp_path)
    probe = lambda p: (2.0, 25.0, 50)  # noqa: E731
    rows = m.update(d, [], probe=probe)
    assert [r["video"] for r in rows] == ["cutting/c.h264.mp4", "screwing/a-2025-12-17-16-21-37-utc.mp4",
                                         "screwing/a-2025-12-17-16-21-39-utc.mp4", "screwing/b.mov"]
    assert rows[1]["recording_id"] == rows[2]["recording_id"] == "a"   # clips of one recording
    assert rows[0]["recording_id"] == "c" and rows[0]["verified"] == "no" and rows[0]["frames"] == 50
    rows[3]["licence"] = "CC-BY 4.0"
    rows[3]["recording_id"] = "own-1"
    out = tmp_path / "manifest.csv"
    m.write_manifest(out, rows + [{**rows[0], "video": "gone/z.mp4", "action": "gone"}])
    (d / "screwing" / "b.mov").unlink()
    (d / "screwing" / "b.mov").write_bytes(b"b.mov")
    again = m.update(d, m.read_manifest(out), probe=lambda p: (None, None, None))
    b = next(r for r in again if r["video"] == "screwing/b.mov")
    assert b["licence"] == "CC-BY 4.0" and b["recording_id"] == "own-1" and b["duration_s"] == ""
    assert next(r for r in again if r["video"] == "gone/z.mp4")["status"] == "missing"
    assert m.read_manifest(tmp_path / "none.csv") == [] and m.scan(tmp_path / "nope") == []


def test_report_counts_recordings_not_clips(tmp_path):
    rows = m.update(_ds(tmp_path), [], probe=lambda p: (1.0, 25.0, 25))
    lines, ok = m.report(rows, minimum=2, actions=["milling"])
    text = "\n".join(lines)
    assert not ok
    assert re.search(r"screwing\s+3\s+2\s+0\s+3\s+ok", text)          # 3 clips, 2 recordings
    assert re.search(r"milling\s+0\s+0\s+0\s+0\s+needs 2 more", text)
    rows[0]["sha256"] = rows[1]["sha256"]
    assert "identical files" in "\n".join(m.report(rows, 1)[0])
    assert m.report([r for r in rows if r["action"] == "screwing"], 2)[1] is True


def test_split_never_separates_a_recording_or_operator():
    rows = [{"video": f"v{i}", "action": "screwing", "status": "present", "recording_id": f"r{i // 2}",
             "operator_id": "op1" if i in (0, 4) else ""} for i in range(10)]
    rows.append({"video": "solo", "action": "cutting", "status": "present", "recording_id": "x", "operator_id": ""})
    split = m.split_by_group(rows, 0.3, seed=1)
    for i in range(0, 10, 2):
        assert split[f"v{i}"] == split[f"v{i + 1}"]
    assert split["v0"] == split["v4"]          # same operator, different recordings
    assert "test" in split.values() and split["solo"] == "train"


def test_main_writes_and_checks(tmp_path, capsys):
    d = _ds(tmp_path)
    out = tmp_path / "m.csv"
    assert m.main(["--data", str(d), "--manifest", str(out), "--min", "1"]) == 0
    assert out.exists() and "Wrote" in capsys.readouterr().out
    assert m.main(["--data", str(d), "--manifest", str(out), "--check", "--min", "5"]) == 1
    assert m.main(["--data", str(tmp_path / "none"), "--manifest", str(out), "--check", "--min", "1"]) == 0
    assert m.probe_video(tmp_path / "missing.mp4") == (None, None, None)
    assert len(m.sha256(out)) == 64
