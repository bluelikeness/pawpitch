"""Week 3: shrink the coach's model-based effect sizes toward within-rescuer evidence.

Problem (week 2): the long-stay model's counterfactual deltas have the right sign but are 1.4-6x larger than
within-rescuer fixed-effects (FE) estimates, i.e. part of what the model "credits" to photos/fee/video is really
rescuer quality.

Method, per action a in {photos->6, video+1, fee->0, cover->best photo}:
  1. FE linear probability model on rescuers with >=2 listings (rescuer means removed). Cover-photo choice is
     identified by `cover_dev` = cover appeal - mean appeal of the same pet's photos, while controlling for that
     pet-level mean: i.e. "a better photo of the *same* pet", not "a cuter pet".
  2. On the same pets, the FE-implied mean risk reduction for the edit vs. the model's mean reduction.
  3. Shrink factor k_a = FE mean / model mean, clipped to [0, 1]; 90% CI from a rescuer-cluster bootstrap.
The coach then shows k_a * model_delta (pet-specific ranking kept, magnitude calibrated), with the CI as a range.
Writes models/coach/effect_calibration.json and outputs/coach_calibration.json.
"""
import json
import pickle
import sys
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
from coach import Coach  # noqa: E402

OUT = ROOT / "outputs"
(ROOT / "models" / "coach").mkdir(parents=True, exist_ok=True)
SEED, B = 42, 300

ad = pd.read_csv(ROOT / "data" / "petfinder-adoption-prediction" / "train" / "train.csv")
ad["RescuerListings"] = ad.RescuerID.map(ad.RescuerID.value_counts())
ad["Name"] = ad.Name.where(ad.Name.apply(lambda v: isinstance(v, str)), None)
ad["Description"] = ad.Description.fillna("")
y = (ad.AdoptionSpeed == 4).astype(int).values

coach = Coach(calibrated=False)  # raw model deltas here
z = np.load(OUT / "emb_adopt_all_q.npz")
ids, E = z["ids"], z["emb"]
del z
ph = pd.DataFrame({"PetID": [s.rsplit("-", 1)[0] for s in ids], "n": [int(s.rsplit("-", 1)[1]) for s in ids]})
ph["appeal"] = coach.appeal(E)
g = ph.groupby("PetID")
cover = ph[ph.n == 1].set_index("PetID")
best_row = ph.loc[g.appeal.idxmax()].set_index("PetID")
per = pd.DataFrame({"cover_appeal": cover.appeal, "mean_appeal": g.appeal.mean(), "n_img": g.size(),
                    "best_appeal": best_row.appeal, "best_n": best_row.n})
row_of = {s: i for i, s in enumerate(ids)}
ad = ad.join(per, on="PetID")
has_cover = ad.cover_appeal.notna().values


def emb(pid, n):
    i = row_of.get(f"{pid}-{n}")
    return E[i] if i is not None else None


# ---------- model deltas for each edit (raw, uncalibrated probability scale after isotonic) ----------
pets = ad.to_dict("records")
covers = [emb(p["PetID"], 1) for p in pets]
base = coach.risk_many([coach._row(p, c) for p, c in zip(pets, covers)])
edits = {
    "photos": (ad.PhotoAmt < 6).values, "video": (ad.VideoAmt == 0).values, "fee": (ad.Fee > 0).values,
    "cover": (has_cover & (ad.n_img >= 2) & (ad.best_n != 1)).values,
}
model_delta = {}
for k, mask in edits.items():
    idx = np.where(mask)[0]
    rows = []
    for i in idx:
        p, c = pets[i], covers[i]
        if k == "photos":
            p = {**p, "PhotoAmt": 6}
        elif k == "video":
            p = {**p, "VideoAmt": 1}
        elif k == "fee":
            p = {**p, "Fee": 0}
        else:
            c = emb(p["PetID"], int(ad.best_n.iat[i]))
        rows.append(coach._row(p, c))
    d = np.full(len(ad), np.nan)
    d[idx] = base[idx] - coach.risk_many(rows)  # positive = risk reduction
    model_delta[k] = d
    print(k, "n", len(idx), "model mean reduction pp", round(100 * np.nanmean(d), 2), flush=True)
del E

# ---------- within-rescuer FE ----------
fe = pd.DataFrame({
    "log_photos": np.log1p(ad.PhotoAmt), "has_video": (ad.VideoAmt > 0).astype(int), "paid_fee": (ad.Fee > 0).astype(int),
    "cover_dev": (ad.cover_appeal - ad.mean_appeal) / 10.0, "mean_appeal": ad.mean_appeal / 10.0,
    "has_name": ad.Name.notna().astype(int), "log_desc_words": np.log1p(ad.Description.str.split().str.len()),
    "age_m": ad.Age, "is_dog": (ad.Type == 1).astype(int), "y": y, "rid": ad.RescuerID})
keep = has_cover & (ad.RescuerListings >= 2).values
fe = fe[keep]
cols = ["log_photos", "has_video", "paid_fee", "cover_dev", "mean_appeal", "has_name", "log_desc_words", "age_m", "is_dog"]
dm = fe[cols + ["y"]] - fe.groupby("rid")[cols + ["y"]].transform("mean")
X, Y, rid = dm[cols].values, dm.y.values, fe.rid.values
beta = np.linalg.lstsq(X, Y, rcond=None)[0]
# cluster bootstrap via per-rescuer sufficient statistics (demeaning is invariant to duplicating a whole rescuer)
codes, uniq = pd.factorize(rid)
G = len(uniq)
XtX = np.zeros((G, len(cols), len(cols)))
Xty = np.zeros((G, len(cols)))
np.add.at(XtX, codes, X[:, :, None] * X[:, None, :])
np.add.at(Xty, codes, X * Y[:, None])
rng = np.random.default_rng(SEED)
boots = []
for _ in range(B):
    w = np.bincount(rng.integers(0, G, G), minlength=G).astype(float)
    boots.append(np.linalg.solve(np.tensordot(w, XtX, 1), w @ Xty))
boots = np.array(boots)
b = dict(zip(cols, beta))
bb = {c: boots[:, j] for j, c in enumerate(cols)}

# ---------- FE-implied reductions on the same pets, and shrink factors ----------
in_fe = keep


def implied(k, coef):
    """FE-implied mean risk reduction (probability) for edit k; coef may be a scalar or a bootstrap array."""
    m = edits[k] & in_fe
    coef = np.asarray(coef, dtype=float)
    if k == "photos":
        return -coef * float(np.mean(np.log1p(6) - np.log1p(ad.PhotoAmt.values[m])))
    if k == "video":
        return -coef
    if k == "fee":
        return coef
    return -coef * float(np.mean((ad.best_appeal.values[m] - ad.cover_appeal.values[m]) / 10.0))


coef_name = {"photos": "log_photos", "video": "has_video", "fee": "paid_fee", "cover": "cover_dev"}
cal, report = {}, {}
for k, cn in coef_name.items():
    m = edits[k] & in_fe
    mm = float(np.nanmean(model_delta[k][m]))
    fe_pt = float(implied(k, b[cn]))
    fe_bs = np.asarray(implied(k, bb[cn]), dtype=float)
    lo, hi = np.percentile(fe_bs, [5, 95])
    kk = float(np.clip(fe_pt / mm, 0, 1)) if mm > 0 else 0.0
    cal[k] = {"k": round(kk, 3), "k_lo": round(float(np.clip(lo / mm, 0, 1)), 3), "k_hi": round(float(np.clip(hi / mm, 0, 1)), 3),
              "uncertain": bool(lo <= 0)}
    # week 4: per-pet display uses the FE estimate directly: reduction = per_unit x (size of this pet's edit)
    sign = 1.0 if k == "fee" else -1.0
    unit = {"photos": "log1p(photos) step", "video": "has_video 0->1", "fee": "fee>0 -> 0", "cover": "10 appeal points"}[k]
    r_bs = sign * bb[cn]
    cal[k]["fe"] = {"per_unit": round(float(sign * b[cn]), 5), "lo": round(float(np.percentile(r_bs, 5)), 5),
                    "hi": round(float(np.percentile(r_bs, 95)), 5), "unit": unit}
    report[k] = {"n_pets_fe_sample": int(m.sum()), "model_mean_reduction_pp": round(100 * mm, 2),
                 "fe_implied_reduction_pp": round(100 * fe_pt, 2), "fe_90ci_pp": [round(100 * lo, 2), round(100 * hi, 2)], **cal[k]}
    print(k, report[k], flush=True)

res = {"fe_sample": {"n_pets": int(len(fe)), "n_rescuers": int(G), "bootstrap_reps": B},
       "fe_coef": {c: {"coef": round(float(b[c]), 4), "ci90": [round(float(np.percentile(bb[c], 5)), 4),
                                                             round(float(np.percentile(bb[c], 95)), 4)]} for c in cols},
       "actions": report}
(ROOT / "models" / "coach" / "effect_calibration.json").write_text(json.dumps(cal, indent=2), encoding="utf-8")
(OUT / "coach_calibration.json").write_text(json.dumps(res, indent=2), encoding="utf-8")
print(json.dumps(res, indent=2))
