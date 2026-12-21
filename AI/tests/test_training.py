"""Training scripts on a tiny synthetic dataset, with YOLO faked: dataset
building (temporal split, oversampling), training, evaluation and hold-out."""
import runpy
import sys
from pathlib import Path

import cv2
import numpy as np
import pytest

import dataset_common as dc
import train_common as tc
from fakes import Boxes, FakeYOLO, Keypoints, Probs, Result, person

TRAINING = Path(__file__).resolve().parents[1] / "training"


def _video(path, frames, size=(96, 72)):
    vw = cv2.VideoWriter(str(path), cv2.VideoWriter_fourcc(*"MJPG"), 10, size)
    for i in range(frames):
        vw.write(np.full((size[1], size[0], 3), (i * 7) % 255, np.uint8))
    vw.release()


@pytest.fixture
def dataset(tmp_path, monkeypatch):
    data = tmp_path / "actions_dataset"
    (data / "screwing").mkdir(parents=True)
    (data / "idle").mkdir()
    (data / "empty").mkdir()
    (data / "tool_crops").mkdir()
    _video(data / "screwing" / "a.avi", 40)
    _video(data / "screwing" / "b.avi", 40)
    _video(data / "idle" / "c.avi", 20)
    (data / "idle" / "broken.avi").write_bytes(b"not a video")
    (data / "idle" / "notes.txt").write_text("x")
    monkeypatch.setattr(dc, "DATA_DIR", data)
    monkeypatch.setattr(dc, "ROOT", tmp_path)
    monkeypatch.setattr(dc, "TARGET_PER_CLASS", 20)
    monkeypatch.setattr(tc, "ROOT", tmp_path)
    return data


def _pose_with_person():
    pose = FakeYOLO()
    pts, conf = person(10, 5, 80, 70)
    n = {"i": 0}

    def predict(frame):
        n["i"] += 1
        if n["i"] % 5 == 0:
            raise RuntimeError("pose glitch")
        if n["i"] % 7 == 0:
            return [Result(boxes=Boxes([]))]
        return [Result(boxes=Boxes([[10, 5, 80, 70], [0, 0, 5, 5]]), keypoints=Keypoints([pts, pts], [conf, conf]))]
    pose.predict_results = predict
    return pose


def test_detect_variants():
    pose = FakeYOLO()
    pose.predict_results = lambda f: [Result(boxes=Boxes([[0, 0, 10, 10]]), keypoints=Keypoints([np.zeros((17, 2))], None))]
    bbox, kxy, kcon = dc._detect(pose, np.zeros((20, 20, 3), np.uint8))
    assert bbox == (0, 0, 10, 10) and kxy is not None and kcon is None


def test_build_dataset_and_collect_scripts(dataset, monkeypatch, capsys):
    monkeypatch.setattr(dc, "YOLO", lambda p: _pose_with_person())
    import collect_crops, collect_action_frames
    monkeypatch.setattr(collect_crops, "CROP_DIR", dataset / "tool_crops")
    monkeypatch.setattr(collect_action_frames, "CROP_DIR", dataset / "action_crops")
    collect_crops.main()
    counts = dc.build_dataset(dataset / "tool_crops", collect_crops.make_crop, "again")   # clears the old output
    assert set(counts) == {"screwing", "idle"}
    assert counts["screwing"][1] > 0, "the tail of each clip is the val split"
    train = dataset / "tool_crops" / "train"
    assert len(list((train / "idle").glob("*.jpg"))) == len(list((train / "screwing").glob("*.jpg"))), "oversampled"
    assert list((train / "idle").glob("*_dup*.jpg"))
    collect_action_frames.main()
    assert collect_action_frames.make_crop(np.zeros((10, 10, 3), np.uint8), None, None, None) is None
    out = capsys.readouterr().out
    assert "Skipping 'empty'" in out and "unreadable" in out and "Only" in out
    dc._oversample(train, {})


def test_train_and_evaluate(dataset, monkeypatch, capsys):
    crop_dir = dataset / "crops"
    tc.train(crop_dir, "tool_classifier", 128, "t", "collect first")
    assert "No crop directory" in capsys.readouterr().out
    (crop_dir / "train" / "only").mkdir(parents=True)
    tc.train(crop_dir, "tool_classifier", 128, "t", "collect first")
    assert "at least 2 classes" in capsys.readouterr().out

    for split in ("train", "val"):
        for cls in ("screwing", "idle"):
            d = crop_dir / split / cls
            d.mkdir(parents=True, exist_ok=True)
            for i in range(3):
                cv2.imwrite(str(d / f"v000_{i:06d}.jpg"), np.zeros((8, 8, 3), np.uint8))

    class Trainer(FakeYOLO):
        def train(self, **kw):
            w = Path(kw["project"]) / kw["name"] / "weights"
            if kw["name"] != "no_weights":
                w.mkdir(parents=True, exist_ok=True)
                (w / "best.pt").write_bytes(b"")
            self.trained = kw
    monkeypatch.setattr(tc, "YOLO", Trainer)
    tc.train(crop_dir, "no_weights", 128, "t", "c")
    assert "Weights not found" in capsys.readouterr().out
    tc.train(crop_dir, "tool_classifier", 128, "t", "c", keep_crops=True)
    out = capsys.readouterr().out
    assert "overall:" in out and "macro F1" in out and crop_dir.exists()
    tc.train(crop_dir, "tool_classifier", 128, "t", "c")
    assert not crop_dir.exists(), "crops deleted unless keep_crops"
    (dataset / "emptyval" / "a").mkdir(parents=True)
    rep = dataset / "report.json"
    assert tc.evaluate(Path("w.pt"), dataset / "emptyval", ["a"], report=rep)["accuracy"] is None
    assert "n/a" in capsys.readouterr().out and rep.exists()


def test_train_entry_points(monkeypatch):
    import train_classifier, train_action_classifier
    calls = []
    monkeypatch.setattr(train_classifier, "train", lambda **kw: calls.append(kw))
    monkeypatch.setattr(train_action_classifier, "train", lambda **kw: calls.append(kw))
    train_classifier.main()
    train_action_classifier.main()
    assert [c["run_name"] for c in calls] == ["tool_classifier", "action_classifier"]


def test_evaluate_holdout(tmp_path, monkeypatch, capsys):
    import evaluate_holdout as eh
    import ultralytics
    src = tmp_path / "actions_dataset" / "tool_crops"
    for cls, vids in (("screwing", 4), ("idle", 2), ("solo", 1)):
        for split in ("train", "val"):
            d = src / split / cls
            d.mkdir(parents=True, exist_ok=True)
            for v in range(vids):
                cv2.imwrite(str(d / f"v{v:03d}_{0 if split == 'train' else 9:06d}.jpg"), np.zeros((8, 8, 3), np.uint8))
        cv2.imwrite(str(src / "train" / cls / "v000_000001_dup00001.jpg"), np.zeros((8, 8, 3), np.uint8))
    monkeypatch.setattr(eh, "ROOT", tmp_path)
    trained = {}
    monkeypatch.setattr(ultralytics.YOLO, "train", lambda self, **kw: trained.update(kw))
    monkeypatch.setattr(eh, "evaluate", lambda w, v, c, report=None: trained.update(classes=c))
    monkeypatch.setattr(sys, "argv", ["evaluate_holdout.py", "tool", "--epochs", "1"])
    eh.main()
    out = tmp_path / "actions_dataset" / "_holdout_tool"
    assert trained["epochs"] == 1 and trained["classes"] == ["idle", "screwing", "solo"]
    assert not list(out.rglob("*_dup*")), "oversampled copies are left out"
    assert "none (tail split)" in capsys.readouterr().out
    monkeypatch.setattr(sys, "argv", ["evaluate_holdout.py", "action"])
    with pytest.raises(SystemExit):
        eh.main()


@pytest.mark.parametrize("script", ["collect_crops", "collect_action_frames", "train_classifier", "train_action_classifier", "evaluate_holdout"])
def test_scripts_do_nothing_on_import(script):
    runpy.run_path(str(TRAINING / f"{script}.py"), run_name="imported")


def test_metrics_per_class_and_macro():
    import train_common as tc
    conf = {"a": {"a": 8, "b": 2, "c": 0}, "b": {"a": 1, "b": 9, "c": 0}, "c": {"a": 0, "b": 0, "c": 0}}
    m = tc.metrics(conf, ["a", "b", "c"])
    assert m["images"] == 20 and m["accuracy"] == 0.85
    assert m["per_class"]["a"]["recall"] == 0.8 and round(m["per_class"]["a"]["precision"], 3) == 0.889
    assert m["per_class"]["a"]["fnr"] == 0.2 and m["per_class"]["b"]["fpr"] == 0.2
    assert m["per_class"]["c"]["recall"] is None and m["per_class"]["c"]["f1"] is None
    assert round(m["balanced_accuracy"], 3) == 0.85 and round(m["macro_f1"], 3) == 0.85
    z = tc.metrics({"a": {"a": 0, "b": 0}, "b": {"a": 3, "b": 0}}, ["a", "b"])
    assert z["per_class"]["a"]["f1"] is None and z["per_class"]["b"]["f1"] == 0.0
    assert tc.metrics({"a": {"a": 0}}, ["a"])["accuracy"] is None
