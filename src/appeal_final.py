"""Week 3: pick the final photo-appeal head for in-browser use.

The browser already downloads the quantized CLIP encoder (89 MB); the head must add little on top.
Candidates (all on quantized CLIP embeddings, same 5 folds as appeal_v2.py):
  - Ridge (alpha grid)                 : 512 weights, ~2 KB
  - Nystroem RBF features + Ridge      : m x 512 landmark matrix, m in {256, 1024}
  - SVR C=20 (week-2 choice)           : 9,301 support vectors x 512 (~19 MB float32) -- numbers reused from appeal_v2.json
Criteria: Pawpularity CV RMSE / Spearman, external AUC on adoption covers, agreement with SVR on
"which photo should be the cover" (the coach's actual job), head size, CPU latency.
Writes outputs/appeal_final.json and models/appeal_final/head.pkl (chosen head).
"""
import json
import pickle
import time
from pathlib import Path

import numpy as np
import pandas as pd
from scipy.stats import spearmanr
from sklearn.kernel_approximation import Nystroem
from sklearn.linear_model import Ridge
from sklearn.metrics import mean_squared_error, roc_auc_score
from sklearn.model_selection import StratifiedKFold
from sklearn.pipeline import make_pipeline

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "outputs"
MOD = ROOT / "models" / "appeal_final"
MOD.mkdir(parents=True, exist_ok=True)
SEED = 42

paw = pd.read_csv(ROOT / "data" / "petfinder-pawpularity-score" / "train.csv")
y = paw.Pawpularity.values.astype(float)
folds = list(StratifiedKFold(5, shuffle=True, random_state=SEED).split(paw, pd.qcut(y, 10, labels=False)))
rmse = lambda a, b: float(np.sqrt(mean_squared_error(a, b)))
z = np.load(OUT / "emb_paw_q.npz")
m = dict(zip(z["ids"], z["emb"]))
E = np.stack([m[i] for i in paw.Id]).astype(np.float32)
del z, m
gamma = 1.0 / (E.shape[1] * E.var())  # sklearn SVR gamma='scale'


def heads():
    h = {f"ridge_a{a}": (lambda a=a: Ridge(alpha=a)) for a in (1, 3, 10, 30)}
    for n in (256, 1024):
        for a in (1, 3):
            h[f"nys{n}_ridge_a{a}"] = (lambda n=n, a=a: make_pipeline(
                Nystroem(gamma=gamma, n_components=n, random_state=SEED), Ridge(alpha=a)))
    return h


res = {"cv": {}, "gamma": float(gamma)}
for k, mk in heads().items():
    oof = np.zeros(len(y))
    for tr, va in folds:
        oof[va] = mk().fit(E[tr], y[tr]).predict(E[va])
    res["cv"][k] = {"rmse": round(rmse(y, oof), 3), "spearman": round(float(spearmanr(y, oof)[0]), 4)}
    print(k, res["cv"][k], flush=True)
prev = json.loads((OUT / "appeal_v2.json").read_text(encoding="utf-8"))["head_comparison"]["q_svr_C20"]
res["cv"]["svr_C20 (week 2)"] = prev

best_ridge = min((k for k in res["cv"] if k.startswith("ridge")), key=lambda k: res["cv"][k]["rmse"])
best_nys = min((k for k in res["cv"] if k.startswith("nys")), key=lambda k: res["cv"][k]["rmse"])
H = heads()
final = {best_ridge: H[best_ridge]().fit(E, y), best_nys: H[best_nys]().fit(E, y)}
with open(ROOT / "models" / "appeal_v2" / "appeal.pkl", "rb") as f:
    final["svr_C20"] = pickle.load(f)
del E

# ---------- adoption photos: external AUC + cover-choice agreement ----------
ad = pd.read_csv(ROOT / "data" / "petfinder-adoption-prediction" / "train" / "train.csv")
ad["long"] = (ad.AdoptionSpeed == 4).astype(int)
z = np.load(OUT / "emb_adopt_all_q.npz")
ids, A = z["ids"], z["emb"].astype(np.float32)
del z
ph = pd.DataFrame({"PetID": [s.rsplit("-", 1)[0] for s in ids], "n": [int(s.rsplit("-", 1)[1]) for s in ids]})
multi_mask = ph.PetID.map(ph.PetID.value_counts()).values >= 2
preds, sizes, lat = {}, {}, {}
for k, mdl in final.items():
    t0 = time.time()
    # SVR is slow on 58k photos: score covers + photos of multi-photo pets only (= every photo the coach compares)
    p = np.full(len(ph), np.nan)
    sel = (ph.n.values == 1) | multi_mask
    for i in np.array_split(np.where(sel)[0], 20):
        p[i] = mdl.predict(A[i])
    preds[k] = p
    print(k, "scored", f"{time.time() - t0:.0f}s", flush=True)
    six = A[:6]
    t0 = time.perf_counter()
    for _ in range(20):
        mdl.predict(six)
    lat[k] = round((time.perf_counter() - t0) / 20 * 1000, 2)
    if k.startswith("ridge"):
        sizes[k] = 4 * (512 + 1)
    elif k.startswith("nys"):
        n = mdl[0].components_.shape[0]
        sizes[k] = 4 * (n * 512 + n + 1)
    else:
        sizes[k] = 4 * (mdl.support_vectors_.size + mdl.dual_coef_.size + 1)

res["external_and_cover"] = {}
for k, p in preds.items():
    d = ph.assign(appeal=p).dropna()
    cov = d[d.n == 1].set_index("PetID").appeal
    t = ad.set_index("PetID").join(cov.rename("c"), how="inner")
    mm = d[d.PetID.map(d.PetID.value_counts()) >= 2]
    best_idx = mm.loc[mm.groupby("PetID").appeal.idxmax()].set_index("PetID").n
    res["external_and_cover"][k] = {
        "external_auc_cover": round(roc_auc_score(t.long, -t.c), 4),
        "share_cover_already_best": round(float((best_idx == 1).mean()), 3),
        "head_bytes_float32": int(sizes[k]),
        "cpu_ms_per_6_photos": lat[k],
    }
# agreement with SVR on which photo becomes cover
ref = ph.assign(appeal=preds["svr_C20"])[multi_mask]
ref_best = ref.loc[ref.groupby("PetID").appeal.idxmax()].set_index("PetID").n
for k in preds:
    if k == "svr_C20":
        continue
    o = ph.assign(appeal=preds[k])[multi_mask]
    ob = o.loc[o.groupby("PetID").appeal.idxmax()].set_index("PetID").n
    res["external_and_cover"][k]["best_photo_agrees_with_svr"] = round(float((ob == ref_best.loc[ob.index]).mean()), 3)
    res["external_and_cover"][k]["photo_score_spearman_vs_svr"] = round(float(spearmanr(preds[k][multi_mask], ref.appeal)[0]), 4)

# Decision rule: smallest head whose external AUC is within 0.005 of SVR and CV RMSE within 0.25.
svr = res["external_and_cover"]["svr_C20"]
order = sorted([k for k in preds if k != "svr_C20"], key=lambda k: sizes[k])
chosen = next((k for k in order if res["external_and_cover"][k]["external_auc_cover"] >= svr["external_auc_cover"] - 0.005
               and res["cv"][k]["rmse"] <= res["cv"]["svr_C20 (week 2)"]["rmse"] + 0.25), "svr_C20")
res["chosen"] = chosen
with open(MOD / "head.pkl", "wb") as f:
    pickle.dump({"name": chosen, "model": final[chosen]}, f)
(OUT / "appeal_final.json").write_text(json.dumps(res, indent=2), encoding="utf-8")
print(json.dumps(res, indent=2))
