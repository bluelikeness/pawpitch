"""Robustness: redo the external validation excluding adoption pets with any photo that near-duplicates a
Pawpularity training photo (cosine >= 0.97). Appends results to outputs/appeal_v2.json."""
import json
import pickle
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.metrics import roc_auc_score

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "outputs"
paw = np.load(OUT / "emb_paw_q.npz")["emb"]
z = np.load(OUT / "emb_adopt_all_q.npz")
ids, A = z["ids"], z["emb"]
mx = np.concatenate([(A[i:i + 2000] @ paw.T).max(1) for i in range(0, len(A), 2000)])
pets = pd.Series([s.rsplit("-", 1)[0] for s in ids])
dup_pets = set(pets[mx >= 0.97])

model = pickle.load(open(ROOT / "models" / "appeal_v2" / "appeal.pkl", "rb"))
is_cover = np.array([s.endswith("-1") for s in ids])
cover = pd.Series(model.predict(A[is_cover]), index=pets[is_cover].values, name="cover_appeal")
ad = pd.read_csv(ROOT / "data" / "petfinder-adoption-prediction" / "train" / "train.csv").set_index("PetID")
d = ad.join(cover, how="inner")
d["long"] = (d.AdoptionSpeed == 4).astype(int)
clean = d[~d.index.isin(dup_pets)]
res = {"pets_with_near_duplicate_photo": len(dup_pets),
       "auc_all": round(roc_auc_score(d.long, -d.cover_appeal), 4),
       "auc_excluding_overlap": round(roc_auc_score(clean.long, -clean.cover_appeal), 4),
       "n_excluding_overlap": int(len(clean)),
       "long_stay_by_quintile_excluding_overlap": clean.groupby(
           pd.qcut(clean.cover_appeal, 5, labels=["Q1 low", "Q2", "Q3", "Q4", "Q5 high"]), observed=True).long.mean().round(3).to_dict()}
r = json.loads((OUT / "appeal_v2.json").read_text(encoding="utf-8"))
r["overlap_robustness"] = res
(OUT / "appeal_v2.json").write_text(json.dumps(r, indent=2, ensure_ascii=False), encoding="utf-8")
print(json.dumps(res, indent=2, ensure_ascii=False))
