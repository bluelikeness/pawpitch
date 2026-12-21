"""PawPitch coach engine (prototype): "what change lowers long-stay risk, and by how much?"

Given one pet profile (+ optional CLIP embeddings of its candidate photos) it:
  1. scores calibrated long-stay risk with the long-stay v2 model,
  2. tries counterfactual edits on ACTIONABLE fields only (photo count, cover photo, video, fee) — the ones whose
     direction survives a within-rescuer fixed-effects check,
  3. returns edits ranked by risk reduction (percentage points), plus the combined effect.
Non-actionable or confounded fields (age, breed, sterilisation status, rescuer size) are never suggested.
Effects are model-based associations (monotone-constrained, checked against a within-rescuer fixed-effects
analysis), not proven causal effects; the UI must word them as "listings like this tend to...".

CLI demo: python -I src/coach.py  -> evaluates suggestions over the whole adoption train set.
"""
import json
import pickle
from pathlib import Path

import lightgbm as lgb
import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
MOD = ROOT / "models"
CAT = ["Type", "Breed1", "Breed2", "Gender", "Color1", "Color2", "Color3", "State"]
MIN_GAIN_PP = 0.5        # hide suggestions that change risk by less than this


class Coach:
    def __init__(self, calibrated=True):
        self.booster = lgb.Booster(model_file=str(MOD / "longstay_v2" / "lgb.txt"))
        with open(MOD / "longstay_v2" / "artifacts.pkl", "rb") as f:
            a = pickle.load(f)
        self.pca, self.cats, self.iso, self.columns, self.n_pca = a["pca"], a["cats"], a["iso"], a["columns"], a["n_pca"]
        head = MOD / "appeal_final" / "head.pkl"   # week 3: browser-sized head; falls back to the week-2 SVR
        if head.exists():
            with open(head, "rb") as f:
                self.appeal_model = pickle.load(f)["model"]
        else:
            with open(MOD / "appeal_v2" / "appeal.pkl", "rb") as f:
                self.appeal_model = pickle.load(f)
        # week 3: shrink factors toward within-rescuer evidence (coach_calibration.py); None = raw model deltas
        cal = MOD / "coach" / "effect_calibration.json"
        self.cal = json.loads(cal.read_text(encoding="utf-8")) if calibrated and cal.exists() else None

    # ---------- features ----------
    def _row(self, pet, cover_emb):
        desc = pet.get("Description") or ""
        r = {k: pet[k] for k in ["Type", "Age", "Breed1", "Breed2", "Gender", "Color1", "Color2", "Color3",
                                 "MaturitySize", "FurLength", "Vaccinated", "Dewormed", "Sterilized", "Health",
                                 "Quantity", "Fee", "State", "VideoAmt", "PhotoAmt"]}
        r["has_name"] = int(bool(pet.get("Name")))
        r["pure_breed"] = int(pet["Breed1"] != 307 and pet["Breed2"] == 0)
        r["desc_words"] = pet.get("desc_words_override", len(desc.split()))
        r["rescuer_listings"] = pet.get("RescuerListings", 1)
        p = self.pca.transform(cover_emb[None])[0] if cover_emb is not None else np.full(self.n_pca, np.nan)
        for i in range(self.n_pca):
            r[f"img{i}"] = p[i]
        return r

    def _frame(self, rows):
        X = pd.DataFrame(rows)[self.columns]
        for c in CAT:
            X[c] = pd.Categorical(X[c], categories=self.cats[c])
        return X

    def risk_many(self, rows):
        raw = self.booster.predict(self._frame(rows))
        return self.iso.predict(raw)

    def appeal(self, embs):
        return self.appeal_model.predict(np.atleast_2d(embs))

    # ---------- suggestions ----------
    def suggest(self, pet, photo_embs=None):
        """pet: dict of raw adoption-data fields; photo_embs: list of CLIP embeddings, index 0 = current cover."""
        photo_embs = list(photo_embs) if photo_embs is not None and len(photo_embs) else []
        cover = photo_embs[0] if photo_embs else None
        base_row = self._row(pet, cover)
        edits = []  # (key, label, modified_pet, modified_cover)
        cover_gap = 0.0

        n = pet["PhotoAmt"]
        target = 6 if n < 6 else None
        if target:
            edits.append(("photos", f"사진을 {int(n)}장에서 {target}장으로 늘리기", {**pet, "PhotoAmt": target}, cover))
        if len(photo_embs) >= 2:
            ap = self.appeal(np.stack(photo_embs))
            b = int(np.argmax(ap))
            if b != 0:
                edits.append(("cover", f"대표 사진을 {b + 1}번째 사진으로 바꾸기 (매력도 {ap[0]:.0f}→{ap[b]:.0f})",
                              pet, photo_embs[b]))
                cover_gap = float(ap[b] - ap[0])
        # Name / description edits are deliberately NOT suggested: their association reverses sign within
        # rescuers (fixed-effects check in longstay_v2.py), so the pooled effect is likely confounding.
        if pet["VideoAmt"] == 0:
            edits.append(("video", "짧은 영상 1개 추가", {**pet, "VideoAmt": 1}, cover))
        if pet["Fee"] > 0:
            edits.append(("fee", f"입양비 {int(pet['Fee'])}→0 (모금으로 비용 보전)", {**pet, "Fee": 0}, cover))

        rows = [base_row] + [self._row(p, c) for _, _, p, c in edits]
        # combined: apply every edit together
        comb_pet, comb_cover = dict(pet), cover
        for key, _, p, c in edits:
            if key == "cover":
                comb_cover = c
            else:
                # copy only the field this edit changed (copying all of p would undo earlier edits)
                comb_pet.update({k: v for k, v in p.items() if k in ("PhotoAmt", "VideoAmt", "Fee") and v != pet[k]})
        rows.append(self._row(comb_pet, comb_cover))
        r = self.risk_many(rows)
        base, combined = float(r[0]), float(r[-1])
        out = []
        for (k, lab, _, _), nr in zip(edits, r[1:-1]):
            raw = 100 * (base - float(nr))
            o = {"key": k, "action": lab, "raw_delta_pp": round(raw, 1), "_raw": raw}
            if self.cal is None:
                o.update(new_risk=round(float(nr), 3), delta_pp=round(raw, 1))
            else:
                # week 4 display rule: the within-rescuer (FE) estimate for this pet's edit, with its 90% interval.
                # (k x model delta, the week-3 rule, could show 20+ pt effects for single pets.)
                c = self.cal[k]
                size = {"photos": float(np.log1p(6) - np.log1p(pet["PhotoAmt"])), "video": 1.0, "fee": 1.0,
                        "cover": cover_gap / 10.0 if k == "cover" else 0.0}[k]
                fe = c["fe"]
                o.update(delta_pp=round(100 * fe["per_unit"] * size, 1),
                         range_pp=[round(100 * fe["lo"] * size, 1), round(100 * fe["hi"] * size, 1)], uncertain=c["uncertain"])
            out.append(o)
        if self.cal is None:
            out = sorted([{k: v for k, v in o.items() if k != "_raw"} for o in out if o["_raw"] >= MIN_GAIN_PP],
                         key=lambda o: -o["delta_pp"])
            return {"risk": round(base, 3), "suggestions": out,
                    "combined_risk": round(combined, 3), "combined_delta_pp": round(100 * (base - combined), 1)}
        # calibrated: keep edits whose raw model effect is material; uncertain ones go last and carry no number
        out = [{k: v for k, v in o.items() if k != "_raw"} for o in out if o["_raw"] >= MIN_GAIN_PP]
        out.sort(key=lambda o: (o["uncertain"], -o["delta_pp"]))
        # additive, as in the within-rescuer linear model the shown numbers come from (week 4: the earlier cap at the
        # ML model's joint effect made the total smaller than a single suggestion for ~19% of pets)
        sure = sum(o["delta_pp"] for o in out if not o["uncertain"])
        return {"risk": round(base, 3), "suggestions": out,
                "combined_risk": round(max(base - sure / 100, 0.01), 3), "combined_delta_pp": round(sure, 1),
                "combined_raw_delta_pp": round(100 * (base - combined), 1)}


def _demo():
    """Run the coach over every pet in the adoption train set (using all its photos) and summarise."""
    data = ROOT / "data" / "petfinder-adoption-prediction" / "train" / "train.csv"
    ad = pd.read_csv(data)
    ad["RescuerListings"] = ad.RescuerID.map(ad.RescuerID.value_counts())
    zf = ROOT / "outputs" / ("emb_adopt_all_q.npz" if (ROOT / "outputs" / "emb_adopt_all_q.npz").exists() else "emb_adopt_first_q.npz")
    z = np.load(zf)
    ids, E = z["ids"], z["emb"]  # load once: indexing z["emb"] inside the loop re-decompresses the whole array
    by_pet = {}
    for i, s in enumerate(ids):
        pid, k = s.rsplit("-", 1)
        by_pet.setdefault(pid, []).append((int(k), E[i]))
    coach = Coach()
    recs = []
    for pet in ad.to_dict("records"):
        embs = [e for _, e in sorted(by_pet.get(pet["PetID"], []), key=lambda t: t[0])]
        pet["Name"] = pet["Name"] if isinstance(pet["Name"], str) else None
        pet["Description"] = pet["Description"] if isinstance(pet["Description"], str) else ""
        s = coach.suggest(pet, embs)
        recs.append({"PetID": pet["PetID"], "risk": s["risk"], "combined_risk": s["combined_risk"],
                     "n_sugg": len(s["suggestions"]), **{f"d_{o['key']}": o["delta_pp"] for o in s["suggestions"]},
                     **{f"r_{o['key']}": o["raw_delta_pp"] for o in s["suggestions"]}})
    r = pd.DataFrame(recs)
    hi = r[r.risk >= r.risk.quantile(0.8)]
    summary = {
        "source_embeddings": zf.name,
        "n_pets": int(len(r)),
        "share_with_any_suggestion": round(float((r.n_sugg > 0).mean()), 3),
        "mean_risk": round(float(r.risk.mean()), 3),
        "mean_combined_risk": round(float(r.combined_risk.mean()), 3),
        "high_risk_top20pct": {"n": int(len(hi)), "mean_risk": round(float(hi.risk.mean()), 3),
                               "mean_combined_risk": round(float(hi.combined_risk.mean()), 3)},
        "calibrated": coach.cal is not None,
        "per_action": {c[2:]: {"share_suggested": round(float(r[c].notna().mean()), 3),
                               "median_delta_pp": round(float(r[c].median()), 1),
                               "median_raw_delta_pp": round(float(r["r_" + c[2:]].median()), 1)}
                       for c in r.columns if c.startswith("d_")},
    }
    # one worked example: a high-risk pet with several suggestions
    ex_id = hi.sort_values("n_sugg", ascending=False).PetID.iloc[0]
    pet = ad[ad.PetID == ex_id].iloc[0].to_dict()
    pet["Name"] = pet["Name"] if isinstance(pet["Name"], str) else None
    pet["Description"] = pet["Description"] if isinstance(pet["Description"], str) else ""
    embs = [e for _, e in sorted(by_pet.get(ex_id, []), key=lambda t: t[0])]
    summary["example"] = {"PetID": ex_id, "Age_months": int(pet["Age"]), "PhotoAmt": int(pet["PhotoAmt"]),
                          **coach.suggest(pet, embs)}
    (ROOT / "outputs" / "coach_demo.json").write_text(json.dumps(summary, indent=2, ensure_ascii=False), encoding="utf-8")
    print(json.dumps(summary, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    _demo()
