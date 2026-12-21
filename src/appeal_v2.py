"""Week-2: photo appeal model v2 + external validation on the adoption dataset.

1. Head/encoder comparison on Pawpularity (5-fold): quantized vs fp32 CLIP, Ridge / SVR grid / Ridge+SVR blend.
2. External validation: appeal model trained on all Pawpularity -> score adoption-data photos
   -> does photo appeal predict long stay on an independent dataset?
3. Cover-photo test: is the appeal of the cover photo (-1.jpg, the one shown in listings) more predictive
   of long stay than the appeal of a non-cover photo of the same pet? (supports "pick the best cover")
4. Overlap check: near-duplicate images between Pawpularity and adoption data (cosine >= 0.97).
Outputs: outputs/appeal_v2.json, models/appeal_v2/svr.pkl
"""
import json
import pickle
import sys
from pathlib import Path

import numpy as np
import pandas as pd
from scipy.stats import spearmanr
from sklearn.linear_model import Ridge
from sklearn.metrics import mean_squared_error, roc_auc_score
from sklearn.model_selection import StratifiedKFold
from sklearn.svm import SVR

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "outputs"
MOD = ROOT / "models" / "appeal_v2"
MOD.mkdir(parents=True, exist_ok=True)
SEED = 42

paw = pd.read_csv(ROOT / "data" / "petfinder-pawpularity-score" / "train.csv")
y = paw.Pawpularity.values.astype(float)
folds = list(StratifiedKFold(5, shuffle=True, random_state=SEED).split(paw, pd.qcut(y, 10, labels=False)))
rmse = lambda a, b: float(np.sqrt(mean_squared_error(a, b)))


def load(name, ids):
    z = np.load(OUT / name)
    m = dict(zip(z["ids"], z["emb"]))
    return np.stack([m[i] for i in ids])


def cv(make, X):
    oof = np.zeros(len(y))
    for tr, va in folds:
        oof[va] = make().fit(X[tr], y[tr]).predict(X[va])
    return oof


res = {"head_comparison": {}}
encoders = {"q": "emb_paw_q.npz", "fp32": "emb_paw_fp32.npz"}
oofs = {}
for tag, f in encoders.items():
    if not (OUT / f).exists():
        continue
    E = load(f, paw.Id)
    oofs[f"{tag}_ridge10"] = cv(lambda: Ridge(10.0), E)
    for C in (5, 10, 20, 40):
        oofs[f"{tag}_svr_C{C}"] = cv(lambda: SVR(C=C, epsilon=1.0), E)
    best_svr = min((k for k in oofs if k.startswith(f"{tag}_svr")), key=lambda k: rmse(y, oofs[k]))
    oofs[f"{tag}_blend(ridge+{best_svr.split('_', 1)[1]})"] = 0.5 * oofs[f"{tag}_ridge10"] + 0.5 * oofs[best_svr]
for k, p in oofs.items():
    res["head_comparison"][k] = {"rmse": round(rmse(y, p), 3), "spearman": round(float(spearmanr(y, p)[0]), 4)}

# Deployment choice: quantized encoder (runs in browser). Pick best quantized head.
q_keys = [k for k in oofs if k.startswith("q_") and "blend" not in k]
best_q = min(q_keys, key=lambda k: rmse(y, oofs[k]))
C_best = int(best_q.split("C")[1]) if "svr" in best_q else None
res["deploy_model"] = best_q
Eq = load("emb_paw_q.npz", paw.Id)
final = SVR(C=C_best, epsilon=1.0).fit(Eq, y) if C_best else Ridge(10.0).fit(Eq, y)
with open(MOD / "appeal.pkl", "wb") as f:
    pickle.dump(final, f)

# ---------- external validation on adoption data ----------
ad = pd.read_csv(ROOT / "data" / "petfinder-adoption-prediction" / "train" / "train.csv")
ad["long"] = (ad.AdoptionSpeed == 4).astype(int)
z = np.load(OUT / "emb_adopt_all_q.npz") if (OUT / "emb_adopt_all_q.npz").exists() else np.load(OUT / "emb_adopt_first_q.npz")
img_ids = z["ids"]
appeal = final.predict(z["emb"])
ph = pd.DataFrame({"img": img_ids, "PetID": [s.rsplit("-", 1)[0] for s in img_ids],
                   "n": [int(s.rsplit("-", 1)[1]) for s in img_ids], "appeal": appeal})
cover = ph[ph.n == 1].set_index("PetID").appeal
d = ad.set_index("PetID").join(cover.rename("cover_appeal"), how="inner")
res["external_validation"] = {
    "n_pets": int(len(d)),
    "auc_long_stay_from_cover_appeal_only": round(roc_auc_score(d.long, -d.cover_appeal), 4),
    "long_stay_rate_by_cover_appeal_quintile": d.groupby(pd.qcut(d.cover_appeal, 5, labels=["Q1 low", "Q2", "Q3", "Q4", "Q5 high"]),
                                                         observed=True).long.mean().round(3).to_dict(),
    "spearman_appeal_vs_adoption_speed": round(float(spearmanr(d.cover_appeal, d.AdoptionSpeed)[0]), 4),
}

# ---------- cover-photo test (needs all photos) ----------
if (ph.n > 1).any():
    multi = ph.groupby("PetID").filter(lambda g: g.n.max() >= 3)
    piv = multi.pivot_table(index="PetID", columns="n", values="appeal")
    t = ad.set_index("PetID").join(piv[[1, 2, 3]].rename(columns={1: "c1", 2: "c2", 3: "c3"}), how="inner")
    best = multi.loc[multi.groupby("PetID").appeal.idxmax()].set_index("PetID")
    t = t.join(best.n.rename("best_idx")).join(multi.groupby("PetID").appeal.max().rename("best_appeal"))
    res["cover_photo_test"] = {
        "n_pets_with_3plus_photos": int(len(t)),
        "auc_cover(-1)": round(roc_auc_score(t.long, -t.c1), 4),
        "auc_photo_2": round(roc_auc_score(t.long, -t.c2), 4),
        "auc_photo_3": round(roc_auc_score(t.long, -t.c3), 4),
        "auc_best_photo_appeal": round(roc_auc_score(t.long, -t.best_appeal), 4),
        "share_cover_is_already_best": round(float((t.best_idx == 1).mean()), 3),
        "mean_appeal_gain_if_best_used_as_cover": round(float((t.best_appeal - t.c1).mean()), 2),
    }
    # bootstrap CI for AUC(cover) - AUC(photo 2), resampling pets
    rng = np.random.default_rng(SEED)
    diffs = []
    arr = t[["long", "c1", "c2"]].values
    for _ in range(500):
        s = arr[rng.integers(0, len(arr), len(arr))]
        diffs.append(roc_auc_score(s[:, 0], -s[:, 1]) - roc_auc_score(s[:, 0], -s[:, 2]))
    res["cover_photo_test"]["auc_diff_cover_minus_photo2_95ci"] = [round(float(np.percentile(diffs, q)), 4) for q in (2.5, 50, 97.5)]

# ---------- overlap check ----------
A = z["emb"]
sims = []
for i in range(0, len(Eq), 1000):
    sims.append((Eq[i:i + 1000] @ A.T).max(1))
mx = np.concatenate(sims)
res["overlap_check"] = {"paw_images_with_near_duplicate_in_adoption(cos>=0.97)": int((mx >= 0.97).sum()),
                        "max_cosine_p99": round(float(np.percentile(mx, 99)), 4)}

(OUT / "appeal_v2.json").write_text(json.dumps(res, indent=2, ensure_ascii=False), encoding="utf-8")
json.dump(res, sys.stdout, indent=2, ensure_ascii=False)
