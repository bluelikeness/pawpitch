"""Week-1 baseline: photo appeal (Pawpularity, 1-100) from the PetFinder Pawpularity data.

Models (5-fold CV, folds stratified on binned target):
  prior        predict training mean
  flags_ridge  Ridge on the 12 human-labelled composition flags
  clip_ridge   Ridge on CLIP ViT-B/32 image embeddings (onnxruntime)
  clip_svr     SVR (RBF) on CLIP embeddings
  clip+flags   Ridge on embeddings + flags
Metrics: RMSE (original competition metric), Spearman, and top-vs-bottom-quintile separation.
"""
import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd
from scipy.stats import spearmanr
from sklearn.linear_model import Ridge
from sklearn.metrics import mean_squared_error
from sklearn.model_selection import StratifiedKFold
from sklearn.svm import SVR

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "data" / "petfinder-pawpularity-score"
OUT = ROOT / "outputs"
SEED = 42

df = pd.read_csv(DATA / "train.csv")
FLAGS = [c for c in df.columns if c not in ("Id", "Pawpularity")]
y = df.Pawpularity.values.astype(float)


def load_emb(name):
    z = np.load(OUT / name)
    m = dict(zip(z["ids"], z["emb"]))
    return np.stack([m[i] for i in df.Id])


rmse = lambda a, b: float(np.sqrt(mean_squared_error(a, b)))
folds = list(StratifiedKFold(5, shuffle=True, random_state=SEED).split(df, pd.qcut(y, 10, labels=False)))


def cv(make, X):
    oof = np.zeros(len(y))
    for tr, va in folds:
        oof[va] = make().fit(X[tr], y[tr]).predict(X[va])
    return oof


def summarise(p):
    q = pd.qcut(p, 5, labels=False, duplicates="drop")
    return {"rmse": round(rmse(y, p), 3), "spearman": round(float(spearmanr(y, p)[0]), 4),
            "actual_mean_top_quintile": round(float(y[q == q.max()].mean()), 2),
            "actual_mean_bottom_quintile": round(float(y[q == 0].mean()), 2)}


F = df[FLAGS].values.astype(float)
oofs = {"prior": np.full(len(y), np.nan)}
for tr, va in folds:
    oofs["prior"][va] = y[tr].mean()
oofs["flags_ridge"] = cv(lambda: Ridge(1.0), F)

res = {"n": int(len(y)), "target_mean": round(float(y.mean()), 2), "target_std": round(float(y.std()), 2)}
for emb_file, tag in [("emb_paw_q.npz", "q"), ("emb_paw_fp32.npz", "fp32")]:
    if not (OUT / emb_file).exists():
        continue
    E = load_emb(emb_file)
    oofs[f"clip_{tag}_ridge"] = cv(lambda: Ridge(10.0), E)
    oofs[f"clip_{tag}_svr"] = cv(lambda: SVR(C=20.0, epsilon=1.0), E)
    oofs[f"clip_{tag}+flags_ridge"] = cv(lambda: Ridge(10.0), np.hstack([E, F]))

res["cv"] = {k: summarise(v) for k, v in oofs.items()}

# error analysis on best model
best = min((k for k in oofs if k != "prior"), key=lambda k: rmse(y, oofs[k]))
p = oofs[best]
band = pd.cut(y, [0, 20, 40, 60, 80, 100], labels=["1-20", "21-40", "41-60", "61-80", "81-100"])
ea = pd.DataFrame({"y": y, "p": p, "band": band})
res["best_model"] = best
res["error_by_true_band"] = ea.groupby("band", observed=True).apply(
    lambda g: pd.Series({"n": len(g), "mean_pred": round(g.p.mean(), 1), "rmse": round(rmse(g.y, g.p), 1)}),
    include_groups=False).reset_index().to_dict("records")
res["flag_effect_on_target"] = {f: round(float(y[df[f] == 1].mean() - y[df[f] == 0].mean()), 2) for f in FLAGS}

(OUT / "baseline_pawpularity.json").write_text(json.dumps(res, indent=2, ensure_ascii=False), encoding="utf-8")
json.dump(res, sys.stdout, indent=2, ensure_ascii=False)
