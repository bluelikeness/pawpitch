"""Week-2: long-stay risk model v2 — deployable features, monotone constraints, nested isotonic calibration.

Changes vs week-1 baseline:
- Drops Google NL sentiment (paid API at serving time) and TF-IDF SVD (no gain under group CV).
- Monotone constraints on actionable features so the suggestion engine never says "fewer photos = better".
- Isotonic calibration fitted on inner group-CV OOF predictions of each outer training fold (no leakage).
- Within-rescuer fixed-effects check of actionable features (reduces shelter-level confounding).
Outputs: outputs/longstay_v2.json, models/longstay_v2/ (final model, PCA, calibrator).
"""
import json
import pickle
import sys
from pathlib import Path

import lightgbm as lgb
import numpy as np
import pandas as pd
from sklearn.decomposition import PCA
from sklearn.isotonic import IsotonicRegression
from sklearn.metrics import average_precision_score, brier_score_loss, roc_auc_score
from sklearn.model_selection import GroupKFold

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "data" / "petfinder-adoption-prediction"
OUT = ROOT / "outputs"
MOD = ROOT / "models" / "longstay_v2"
MOD.mkdir(parents=True, exist_ok=True)
SEED = 42
N_PCA = 16

df = pd.read_csv(DATA / "train" / "train.csv")
y = (df.AdoptionSpeed == 4).astype(int).values
groups = df.RescuerID.values
desc = df.Description.fillna("")

CAT = ["Type", "Breed1", "Breed2", "Gender", "Color1", "Color2", "Color3", "State"]
# actionable features and the sign of their allowed effect on risk (-1: more => lower risk)
# has_name / desc_words are NOT constrained: the within-rescuer fixed-effects check (below) flips their sign,
# so their pooled association is likely shelter-level confounding. The coach does not suggest them.
ACTIONABLE = {"PhotoAmt": -1, "VideoAmt": -1, "has_name": 0, "desc_words": 0, "Fee": 1}


def build_tab(d):
    dsc = d.Description.fillna("")
    return pd.DataFrame({
        "Type": d.Type, "Age": d.Age, "Breed1": d.Breed1, "Breed2": d.Breed2, "Gender": d.Gender,
        "Color1": d.Color1, "Color2": d.Color2, "Color3": d.Color3, "MaturitySize": d.MaturitySize,
        "FurLength": d.FurLength, "Vaccinated": d.Vaccinated, "Dewormed": d.Dewormed,
        "Sterilized": d.Sterilized, "Health": d.Health, "Quantity": d.Quantity, "Fee": d.Fee,
        "State": d.State, "VideoAmt": d.VideoAmt, "PhotoAmt": d.PhotoAmt,
        "has_name": d.Name.notna().astype(int),
        "pure_breed": ((d.Breed1 != 307) & (d.Breed2 == 0)).astype(int),
        "desc_words": dsc.str.split().str.len(),
        "rescuer_listings": d.RescuerListings,
    })


df["RescuerListings"] = df.RescuerID.map(df.RescuerID.value_counts())
TAB = build_tab(df)

z = np.load(OUT / "emb_adopt_first_q.npz")
emb_map = dict(zip([s.rsplit("-", 1)[0] for s in z["ids"]], z["emb"]))
IMG = np.stack([emb_map.get(p, np.full(512, np.nan, dtype=np.float32)) for p in df.PetID])
HAS_IMG = ~np.isnan(IMG).any(1)


def _sent(pid):
    f = DATA / "train_sentiment" / f"{pid}.json"
    if not f.exists():
        return (np.nan, np.nan)
    s = json.loads(f.read_text(encoding="utf-8")).get("documentSentiment", {})
    return (s.get("score", np.nan), s.get("magnitude", np.nan))


SENT = pd.DataFrame([_sent(p) for p in df.PetID], columns=["sent_score", "sent_magnitude"])

PARAMS = dict(n_estimators=600, learning_rate=0.03, num_leaves=31, min_child_samples=30, subsample=0.8,
              subsample_freq=1, colsample_bytree=0.8, random_state=SEED, verbose=-1)


def make_X(idx, pca=None, use_img=True, use_sent=False, cats=None):
    X = TAB.iloc[idx].copy().reset_index(drop=True)
    for c in CAT:
        X[c] = pd.Categorical(X[c], categories=cats[c]) if cats else X[c].astype("category")
    if use_sent:
        X["sent_score"], X["sent_magnitude"] = SENT.sent_score.values[idx], SENT.sent_magnitude.values[idx]
    if use_img:
        P = pca.transform(np.nan_to_num(IMG[idx]))
        P[~HAS_IMG[idx]] = np.nan
        for i in range(N_PCA):
            X[f"img{i}"] = P[:, i]
    return X


def fit(idx, use_img=True, use_sent=False, monotone=True):
    pca = PCA(N_PCA, random_state=SEED).fit(IMG[idx][HAS_IMG[idx]]) if use_img else None
    X = make_X(idx, pca, use_img, use_sent)
    cats = {c: X[c].cat.categories for c in CAT}
    # NB: LightGBM 4.7 segfaults if monotone_constraints_method is set without constraints -> pass both or neither
    mono = dict(monotone_constraints=[ACTIONABLE.get(c, 0) for c in X.columns],
                monotone_constraints_method="advanced") if monotone else {}
    m = lgb.LGBMClassifier(**PARAMS, **mono)
    m.fit(X, y[idx], categorical_feature=CAT)
    return m, pca, cats


def predict(model, pca, cats, idx, use_img=True, use_sent=False):
    return model.predict_proba(make_X(idx, pca, use_img, use_sent, cats))[:, 1]


def ece(p, t, bins=10):
    q = np.clip((p * bins).astype(int), 0, bins - 1)
    return float(sum(abs(p[q == b].mean() - t[q == b].mean()) * (q == b).mean() for b in range(bins) if (q == b).any()))


outer = list(GroupKFold(5).split(TAB, y, groups))
res = {"ablation_group_cv_auc": {}}

# ---- ablation (deployability) ----
for name, kw in {"tab": dict(use_img=False), "tab+sent": dict(use_img=False, use_sent=True),
                 "tab+img": dict(use_img=True), "tab+img+sent": dict(use_img=True, use_sent=True),
                 "tab+img (no monotone)": dict(use_img=True, monotone=False)}.items():
    oof = np.zeros(len(y))
    for tr, va in outer:
        m, pca, cats = fit(tr, **kw)
        oof[va] = predict(m, pca, cats, va, kw.get("use_img", True), kw.get("use_sent", False))
    res["ablation_group_cv_auc"][name] = round(roc_auc_score(y, oof), 4)

# ---- chosen model: tab+img, monotone; nested isotonic calibration ----
raw, cal = np.zeros(len(y)), np.zeros(len(y))
for tr, va in outer:
    inner_oof = np.zeros(len(tr))
    for itr, iva in GroupKFold(4).split(tr, y[tr], groups[tr]):
        m, pca, cats = fit(tr[itr])
        inner_oof[iva] = predict(m, pca, cats, tr[iva])
    iso = IsotonicRegression(out_of_bounds="clip", y_min=0.001, y_max=0.999).fit(inner_oof, y[tr])
    m, pca, cats = fit(tr)
    raw[va] = predict(m, pca, cats, va)
    cal[va] = iso.predict(raw[va])


def metrics(p):
    return {"roc_auc": round(roc_auc_score(y, p), 4), "pr_auc": round(average_precision_score(y, p), 4),
            "brier": round(brier_score_loss(y, p), 4), "ece": round(ece(p, y), 4)}


res["chosen"] = "tab+img, monotone"
res["raw"], res["calibrated"] = metrics(raw), metrics(cal)
res["brier_prior"] = round(brier_score_loss(y, np.full(len(y), y.mean())), 4)
dec = pd.qcut(cal, 10, labels=False, duplicates="drop")
res["reliability_deciles"] = [{"mean_pred": round(float(cal[dec == d].mean()), 3),
                               "actual": round(float(y[dec == d].mean()), 3), "n": int((dec == d).sum())}
                              for d in sorted(set(dec))]
res["top_decile_lift"] = round(float(y[dec == dec.max()].mean() / y.mean()), 2)

# ---- within-rescuer fixed-effects check (linear probability model, rescuers with >=2 listings) ----
fe = pd.DataFrame({"y": y, "rid": groups, "log_photos": np.log1p(df.PhotoAmt), "has_name": TAB.has_name,
                   "has_video": (df.VideoAmt > 0).astype(int), "paid_fee": (df.Fee > 0).astype(int),
                   "log_desc_words": np.log1p(TAB.desc_words), "age_m": df.Age, "is_dog": (df.Type == 1).astype(int)})
fe = fe[fe.rid.map(fe.rid.value_counts()) >= 2]
cols = ["log_photos", "has_name", "has_video", "paid_fee", "log_desc_words", "age_m", "is_dog"]
dm = fe[cols + ["y"]] - fe.groupby("rid")[cols + ["y"]].transform("mean")
beta, *_ = np.linalg.lstsq(dm[cols].values, dm.y.values, rcond=None)
pooled, *_ = np.linalg.lstsq(np.c_[np.ones(len(fe)), fe[cols].values], fe.y.values, rcond=None)
res["fixed_effects_check"] = {"n_pets": int(len(fe)), "n_rescuers": int(fe.rid.nunique()),
                              "within_rescuer_coef": dict(zip(cols, np.round(beta, 4).tolist())),
                              "pooled_coef": dict(zip(cols, np.round(pooled[1:], 4).tolist()))}

# ---- final model on all data + calibrator from full OOF ----
all_idx = np.arange(len(y))
m, pca, cats = fit(all_idx)
iso_full = IsotonicRegression(out_of_bounds="clip", y_min=0.001, y_max=0.999).fit(raw, y)
m.booster_.save_model(str(MOD / "lgb.txt"))
with open(MOD / "artifacts.pkl", "wb") as f:
    pickle.dump({"pca": pca, "cats": cats, "iso": iso_full, "columns": list(make_X(all_idx[:5], pca, cats=cats).columns),
                 "actionable": ACTIONABLE, "n_pca": N_PCA}, f)
np.save(OUT / "longstay_v2_oof_cal.npy", cal)

(OUT / "longstay_v2.json").write_text(json.dumps(res, indent=2, ensure_ascii=False), encoding="utf-8")
json.dump(res, sys.stdout, indent=2, ensure_ascii=False)
