"""Shared YOLOv8-cls training + honest per-class evaluation on the val split."""
import json
import shutil
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parents[1]))

from ultralytics import YOLO

ROOT       = Path(__file__).resolve().parents[2]
BASE_MODEL = str(ROOT / "yolov8n-cls.pt")
EPOCHS     = 60
BATCH      = 32
PATIENCE   = 15
LR0        = 1e-3
LRF        = 0.01


def _count(d: Path) -> int:
    return len(list(d.glob("*.jpg"))) if d.exists() else 0


def train(crop_dir: Path, run_name: str, img_size: int, title: str,
          collect_hint: str, keep_crops: bool = False) -> None:
    run_dir = ROOT / "AI" / "runs" / run_name
    print("=" * 60)
    print(title)
    print(f"Data   : {crop_dir}")
    print(f"Output : {run_dir}")
    print("=" * 60)

    train_dir, val_dir = crop_dir / "train", crop_dir / "val"
    if not train_dir.exists():
        print(f"\nNo crop directory found. Run:  {collect_hint}  first.")
        return
    classes = sorted(d.name for d in train_dir.iterdir() if d.is_dir())
    if len(classes) < 2:
        print(f"Need at least 2 classes, found: {classes}")
        return

    print(f"\nClasses ({len(classes)}): {classes}")
    for cls in classes:
        print(f"  {cls:20s}  {_count(train_dir / cls):5d} train  "
              f"{_count(val_dir / cls):4d} val")

    model = YOLO(BASE_MODEL)
    model.train(
        data     = str(crop_dir),
        epochs   = EPOCHS,
        imgsz    = img_size,
        batch    = BATCH,
        lr0      = LR0,
        lrf      = LRF,
        patience = PATIENCE,
        project  = str(run_dir.parent),
        name     = run_name,
        exist_ok = True,
        verbose  = True,
    )

    best = run_dir / "weights" / "best.pt"
    if not best.exists():
        print(f"\nWeights not found at {best}")
        return
    print(f"\n✓ Best weights saved → {best}")
    evaluate(best, val_dir, classes)

    if not keep_crops:
        shutil.rmtree(crop_dir, ignore_errors=True)
        print(f"\nCrops deleted ({crop_dir.name}) — weights are all that's needed.")


def metrics(conf: dict, classes: list) -> dict:
    """Accuracy, balanced accuracy, per-class precision/recall/F1/FPR/FNR, macro F1.

    ``conf[true][pred]`` is a confusion matrix. Classes without test images are
    left out of balanced accuracy and macro F1 instead of counting as 0 or 1.
    """
    total = sum(sum(conf[c].values()) for c in classes)
    correct = sum(conf[c][c] for c in classes)
    per = {}
    for c in classes:
        tp = conf[c][c]
        fn = sum(conf[c].values()) - tp
        fp = sum(conf[o][c] for o in classes if o != c)
        tn = total - tp - fn - fp
        prec = tp / (tp + fp) if tp + fp else None
        rec = tp / (tp + fn) if tp + fn else None
        # no test images -> undefined; never predicted or never right -> 0
        f1 = None if rec is None else (0.0 if tp == 0 or prec is None else 2 * prec * rec / (prec + rec))
        per[c] = {"support": tp + fn, "precision": prec, "recall": rec, "f1": f1,
                  "fpr": fp / (fp + tn) if fp + tn else None,
                  "fnr": fn / (tp + fn) if tp + fn else None}
    recs = [v["recall"] for v in per.values() if v["recall"] is not None]
    f1s = [v["f1"] for v in per.values() if v["f1"] is not None]
    return {"images": total,
            "accuracy": correct / total if total else None,
            "balanced_accuracy": sum(recs) / len(recs) if recs else None,
            "macro_f1": sum(f1s) / len(f1s) if f1s else None,
            "per_class": per}


def _pct(v) -> str:
    return "   n/a" if v is None else f"{v:6.1%}"


def evaluate(weights: Path, val_dir: Path, classes: list, report: Path | None = None) -> dict:
    """Confusion matrix and the metrics above on held-out frames; optional JSON report."""
    model = YOLO(str(weights))
    names = model.names
    conf  = {c: {p: 0 for p in classes} for c in classes}
    infer_s, n_img = 0.0, 0
    for cls in classes:
        files = sorted((val_dir / cls).glob("*.jpg"))
        for i in range(0, len(files), 64):
            t0 = time.perf_counter()
            batch = model.predict([str(f) for f in files[i:i+64]], verbose=False)
            infer_s += time.perf_counter() - t0
            n_img += len(files[i:i+64])
            for r in batch:
                pred = names[int(r.probs.top1)]
                if pred in conf[cls]:
                    conf[cls][pred] += 1

    print("\nHeld-out evaluation (val = last 20% of each clip, not seen in training):")
    hdr = "".join(f"{p[:10]:>11s}" for p in classes)
    corner = "true / pred"
    print(f"  {corner:20s}{hdr}   accuracy")
    tot_ok = tot = 0
    for cls in classes:
        row = conf[cls]
        n   = sum(row.values())
        ok  = row[cls]
        tot_ok += ok
        tot += n
        acc = f"{ok / n:6.1%}" if n else "   n/a"
        print(f"  {cls:20s}" + "".join(f"{row[p]:11d}" for p in classes)
              + f"   {acc}  ({n} imgs)")
    if tot:
        print(f"  overall: {tot_ok / tot:.1%} on {tot} held-out images")
    m = metrics(conf, classes)
    m["ms_per_image"] = round(infer_s / n_img * 1000, 2) if n_img else None
    print(f"\n  {'class':20s}{'precision':>10}{'recall':>10}{'F1':>10}{'FPR':>10}{'FNR':>10}")
    for c in classes:
        v = m["per_class"][c]
        print(f"  {c:20s}" + "".join(f"{_pct(v[k]):>10}" for k in ("precision", "recall", "f1", "fpr", "fnr")))
    print(f"  balanced accuracy {_pct(m['balanced_accuracy'])}, macro F1 {_pct(m['macro_f1'])}, "
          f"{m['ms_per_image']} ms/image (batched)")
    if report is not None:
        report.write_text(json.dumps({"weights": str(weights), "classes": classes,
                                      "confusion": conf, **m}, indent=2), encoding="utf-8")
        print(f"  report -> {report}")
    return m
