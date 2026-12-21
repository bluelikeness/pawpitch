"""Week-1 baseline: long-stay risk from PetFinder Adoption Prediction data.

Target A (product): long_stay = AdoptionSpeed == 4 (not adopted within 100 days). Metric: ROC AUC, PR AUC.
Target B (reference): 5-class AdoptionSpeed, metric quadratic weighted kappa (QWK), for comparison with the
original 2019 competition.

Validation: 5-fold GroupKFold by RescuerID (a rescuer's pets never appear in both train and valid),
plus StratifiedKFold for reference to show how much leakage inflates scores.
"""
import json
import sys
from pathlib import Path

import lightgbm as lgb
import numpy as np
import pandas as pd
from sklearn.decomposition import TruncatedSVD
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import average_precision_score, cohen_kappa_score, roc_auc_score
from sklearn.model_selection import GroupKFold, StratifiedKFold
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "data" / "petfinder-adoption-prediction"
OUT = ROOT / "outputs"
OUT.mkdir(exist_ok=True)
SEED = 42

df = pd.read_csv(DATA / "train" / "train.csv")
y_bin = (df.AdoptionSpeed == 4).astype(int).values
y_cls = df.AdoptionSpeed.values
groups = df.RescuerID.values

# ---------- features ----------
desc = df.Description.fillna("")
rescuer_count = df.RescuerID.map(df.RescuerID.value_counts())  # how many listings this rescuer posted (no label used)
base = pd.DataFrame({
    "Type": df.Type, "Age": df.Age, "Breed1": df.Breed1, "Breed2": df.Breed2, "Gender": df.Gender,
    "Color1": df.Color1, "Color2": df.Color2, "Color3": df.Color3, "MaturitySize": df.MaturitySize,
    "FurLength": df.FurLength, "Vaccinated": df.Vaccinated, "Dewormed": df.Dewormed,
    "Sterilized": df.Sterilized, "Health": df.Health, "Quantity": df.Quantity, "Fee": df.Fee,
    "State": df.State, "VideoAmt": df.VideoAmt, "PhotoAmt": df.PhotoAmt,
    "has_name": df.Name.notna().astype(int),
    "pure_breed": ((df.Breed1 != 307) & (df.Breed2 == 0)).astype(int),
    "desc_words": desc.str.split().str.len(),
    "desc_chars": desc.str.len(),
    "rescuer_listings": rescuer_count,
})
CAT = ["Type", "Breed1", "Breed2", "Gender", "Color1", "Color2", "Color3", "State"]

# optional extras: description sentiment (Google NL JSON shipped with the data) and first-photo CLIP embedding
def _sent(pid):
    f = DATA / "train_sentiment" / f"{pid}.json"
    if not f.exists():
        return (np.nan, np.nan)
    d = json.loads(f.read_text(encoding="utf-8")).get("documentSentiment", {})
    return (d.get("score", np.nan), d.get("magnitude", np.nan))

SENT = pd.DataFrame([_sent(p) for p in df.PetID], columns=["sent_score", "sent_magnitude"]) \
    if (DATA / "train_sentiment").exists() else None
EMB_FILE = OUT / "emb_adopt_first_q.npz"
IMG = None
if EMB_FILE.exists():
    z = np.load(EMB_FILE)
    m = dict(zip([s.rsplit("-", 1)[0] for s in z["ids"]], z["emb"]))
    IMG = np.stack([m.get(p, np.full(512, np.nan, dtype=np.float32)) for p in df.PetID])


def text_svd(train_idx, valid_idx, n=16):
    """TF-IDF + SVD fitted on the training fold only."""
    vec = TfidfVectorizer(min_df=3, max_features=20000, ngram_range=(1, 2), sublinear_tf=True)
    Xtr = vec.fit_transform(desc.iloc[train_idx])
    Xva = vec.transform(desc.iloc[valid_idx])
    svd = TruncatedSVD(n_components=n, random_state=SEED)
    return svd.fit_transform(Xtr), svd.transform(Xva)


def qwk_from_regression(pred, y):
    """Map continuous predictions to 5 classes matching the training class distribution, then QWK."""
    dist = np.bincount(y, minlength=5) / len(y)
    cuts = np.quantile(pred, np.cumsum(dist)[:-1])
    return cohen_kappa_score(y, np.digitize(pred, cuts), weights="quadratic")


def run_cv(splitter_name):
    if splitter_name == "group":
        splits = list(GroupKFold(n_splits=5).split(base, y_bin, groups))
    else:
        splits = list(StratifiedKFold(n_splits=5, shuffle=True, random_state=SEED).split(base, y_bin))

    oof = {k: np.zeros(len(df)) for k in ["prior", "logreg", "lgb_tab", "lgb_tab_text"]}
    oof_reg = np.zeros(len(df))
    for tr, va in splits:
        # 1) prior: predict training positive rate
        oof["prior"][va] = y_bin[tr].mean()
        # 2) logistic regression on numeric features (one-hot-free, simple)
        num = base.drop(columns=CAT)
        lr = make_pipeline(StandardScaler(), LogisticRegression(max_iter=2000))
        lr.fit(num.iloc[tr], y_bin[tr])
        oof["logreg"][va] = lr.predict_proba(num.iloc[va])[:, 1]
        # 3) LightGBM tabular
        params = dict(n_estimators=600, learning_rate=0.03, num_leaves=31, min_child_samples=30,
                      subsample=0.8, subsample_freq=1, colsample_bytree=0.8, random_state=SEED, verbose=-1)
        Xtr, Xva = base.iloc[tr].copy(), base.iloc[va].copy()
        for c in CAT:
            Xtr[c] = Xtr[c].astype("category")
            Xva[c] = pd.Categorical(Xva[c], categories=Xtr[c].cat.categories)
        m = lgb.LGBMClassifier(**params).fit(Xtr, y_bin[tr], categorical_feature=CAT)
        oof["lgb_tab"][va] = m.predict_proba(Xva)[:, 1]
        # 4) LightGBM tabular + description TF-IDF SVD
        str_, sva = text_svd(tr, va)
        for i in range(str_.shape[1]):
            Xtr[f"svd{i}"], Xva[f"svd{i}"] = str_[:, i], sva[:, i]
        m2 = lgb.LGBMClassifier(**params).fit(Xtr, y_bin[tr], categorical_feature=CAT)
        oof["lgb_tab_text"][va] = m2.predict_proba(Xva)[:, 1]
        # 4b) + sentiment + first-photo CLIP PCA (fitted on train fold), if available
        if SENT is not None and IMG is not None:
            from sklearn.decomposition import PCA
            Xtr3, Xva3 = Xtr.copy(), Xva.copy()
            for c in SENT.columns:
                Xtr3[c], Xva3[c] = SENT[c].values[tr], SENT[c].values[va]
            ok = ~np.isnan(IMG[tr]).any(1)
            pca = PCA(16, random_state=SEED).fit(IMG[tr][ok])
            fill = lambda A: pca.transform(np.nan_to_num(A, nan=0.0))
            ptr, pva = fill(IMG[tr]), fill(IMG[va])
            ptr[np.isnan(IMG[tr]).any(1)] = np.nan
            pva[np.isnan(IMG[va]).any(1)] = np.nan
            for i in range(16):
                Xtr3[f"img{i}"], Xva3[f"img{i}"] = ptr[:, i], pva[:, i]
            m3 = lgb.LGBMClassifier(**params).fit(Xtr3, y_bin[tr], categorical_feature=CAT)
            oof.setdefault("lgb_tab_text_sent_img", np.zeros(len(df)))[va] = m3.predict_proba(Xva3)[:, 1]
        # 5) 5-class reference: regression on AdoptionSpeed with same features
        r = lgb.LGBMRegressor(**params).fit(Xtr, y_cls[tr], categorical_feature=CAT)
        oof_reg[va] = r.predict(Xva)
        last_model, last_cols = m2, Xtr.columns

    res = {k: {"roc_auc": round(roc_auc_score(y_bin, v), 4) if k != "prior" else 0.5,
               "pr_auc": round(average_precision_score(y_bin, v), 4)} for k, v in oof.items()}
    res["qwk_5class_lgb"] = round(qwk_from_regression(oof_reg, y_cls), 4)
    return res, oof["lgb_tab_text"], last_model, last_cols


results = {"n": int(len(df)), "positive_rate_long_stay": round(float(y_bin.mean()), 4)}
results["group_cv"], oof_best, model, cols = run_cv("group")
results["stratified_cv"], _, _, _ = run_cv("strat")

# error analysis on group-CV OOF predictions
ea = df.assign(p=oof_best, y=y_bin)
ea["bucket"] = pd.qcut(ea.p, 5, labels=["Q1 low", "Q2", "Q3", "Q4", "Q5 high"])
results["calibration_by_quintile"] = ea.groupby("bucket", observed=True).agg(
    mean_pred=("p", "mean"), actual_rate=("y", "mean"), n=("y", "size")).round(3).reset_index().to_dict("records")
results["auc_by_type"] = {("dog" if t == 1 else "cat"): round(roc_auc_score(g.y, g.p), 4) for t, g in ea.groupby("Type")}
ea["age_band"] = pd.cut(ea.Age, [-1, 3, 12, 36, 1000], labels=["<=3m", "4-12m", "1-3y", ">3y"])
results["auc_by_age"] = {str(a): round(roc_auc_score(g.y, g.p), 4) for a, g in ea.groupby("age_band", observed=True)}
imp = pd.Series(model.booster_.feature_importance("gain"), index=cols).sort_values(ascending=False)
results["top_features_gain"] = (imp / imp.sum()).head(12).round(3).to_dict()

(OUT / "baseline_adoption.json").write_text(json.dumps(results, indent=2, ensure_ascii=False), encoding="utf-8")
json.dump(results, sys.stdout, indent=2, ensure_ascii=False)
