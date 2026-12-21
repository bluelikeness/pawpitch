"""Week 3: export the scoring models for in-browser use (no server, no GPU, no paid API).

Writes web/model/pawpitch-model.json:
  - long-stay LightGBM (600 trees) in a compact array format, category maps, PCA(16) for the cover embedding,
    isotonic calibration table
  - photo-appeal head (models/appeal_final/head.pkl; must be linear = Ridge)
  - coach effect calibration (models/coach/effect_calibration.json)
The CLIP image encoder itself is NOT bundled: the browser loads the public Xenova/clip-vit-base-patch32
quantized ONNX (same file used for training features) via onnxruntime-web.

Also writes outputs/web_parity_fixture.json (gitignored: derived from competition rows) for web/test/parity.mjs.
"""
import json
import pickle
import sys
from pathlib import Path

import lightgbm as lgb
import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
from coach import CAT, Coach, MIN_GAIN_PP  # noqa: E402

MOD, OUT, WEB = ROOT / "models", ROOT / "outputs", ROOT / "web" / "model"
WEB.mkdir(parents=True, exist_ok=True)
MISS = {"None": 0, "Zero": 1, "NaN": 2}


def compact_tree(root):
    feat, thr, cat, miss, dl, left, right, leaves = [], [], [], [], [], [], [], []

    def visit(n):
        if "leaf_value" in n:
            leaves.append(n["leaf_value"])
            return -len(leaves)  # leaf k encoded as -(k+1)
        i = len(feat)
        feat.append(n["split_feature"]); miss.append(MISS[n["missing_type"]]); dl.append(int(n["default_left"]))
        if n["decision_type"] == "==":
            cat.append(1); thr.append([int(v) for v in str(n["threshold"]).split("||")])
        else:
            cat.append(0); thr.append(float(n["threshold"]))
        left.append(None); right.append(None)
        left[i] = visit(n["left_child"])
        right[i] = visit(n["right_child"])
        return i

    visit(root)
    return {"f": feat, "t": thr, "c": cat, "m": miss, "d": dl, "l": left, "r": right, "v": leaves}


coach = Coach(calibrated=True)
head = pickle.load(open(MOD / "appeal_final" / "head.pkl", "rb"))
assert hasattr(head["model"], "coef_"), "browser export expects a linear appeal head"
dump = coach.booster.dump_model()
assert dump["objective"].startswith("binary") and not dump.get("average_output")
model = {
    "version": "week3",
    "longstay": {
        "columns": coach.columns,
        "categorical": {c: [int(v) for v in coach.cats[c]] for c in CAT},
        "trees": [compact_tree(t["tree_structure"]) for t in dump["tree_info"]],
        "pca_mean": coach.pca.mean_.tolist(),
        "pca_components": coach.pca.components_.tolist(),
        "iso_x": coach.iso.X_thresholds_.tolist(), "iso_y": coach.iso.y_thresholds_.tolist(),
    },
    "appeal": {"name": head["name"], "w": head["model"].coef_.tolist(), "b": float(head["model"].intercept_)},
    "coach": {"calibration": coach.cal, "min_gain_pp": MIN_GAIN_PP, "target_photos": 6},
}
p = WEB / "pawpitch-model.json"
p.write_text(json.dumps(model, separators=(",", ":")), encoding="utf-8")
print("model json bytes", p.stat().st_size)

# ---------- parity fixture: Python reference outputs for a sample of pets ----------
ad = pd.read_csv(ROOT / "data" / "petfinder-adoption-prediction" / "train" / "train.csv")
ad["RescuerListings"] = ad.RescuerID.map(ad.RescuerID.value_counts())
sample = ad.sample(300, random_state=0)
z = np.load(OUT / "emb_adopt_all_q.npz")
ids, E = z["ids"], z["emb"]
del z
want = set(sample.PetID)
by_pet = {}
for i, s in enumerate(ids):
    pid, k = s.rsplit("-", 1)
    if pid in want:
        by_pet.setdefault(pid, []).append((int(k), E[i]))
del E
cases = []
for pet in sample.to_dict("records"):
    embs = [e for _, e in sorted(by_pet.get(pet["PetID"], []), key=lambda t: t[0])]
    pet["Name"] = pet["Name"] if isinstance(pet["Name"], str) else None
    pet["Description"] = pet["Description"] if isinstance(pet["Description"], str) else ""
    row = coach._row(pet, embs[0] if embs else None)
    raw = float(coach.booster.predict(coach._frame([row]), raw_score=True)[0])
    s = coach.suggest(pet, embs)
    keep = {k: pet[k] for k in ["Type", "Age", "Breed1", "Breed2", "Gender", "Color1", "Color2", "Color3", "MaturitySize",
                                "FurLength", "Vaccinated", "Dewormed", "Sterilized", "Health", "Quantity", "Fee", "State",
                                "VideoAmt", "PhotoAmt", "Name", "Description", "RescuerListings"]}
    cases.append({"pet": {k: (int(v) if isinstance(v, (np.integer,)) else v) for k, v in keep.items()},
                  "photo_embs": [e.astype(float).tolist() for e in embs],
                  "expect": {"raw_score": raw, "risk": s["risk"],
                             "appeal": [float(a) for a in coach.appeal(np.stack(embs))] if embs else [],
                             "suggestions": [(o["key"], o["delta_pp"]) for o in s["suggestions"]],
                             "combined_risk": s["combined_risk"]}})
(OUT / "web_parity_fixture.json").write_text(json.dumps(cases), encoding="utf-8")
print("fixture cases", len(cases))
