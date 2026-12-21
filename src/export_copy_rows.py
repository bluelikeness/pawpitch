"""Export form-like rows from the starter data for the card-copy rule test (web/test/card_copy.mjs).
Local only: writes to a path given on the command line (use a scratch folder, not site/ or docs/).
Risk level = out-of-fold calibrated long-stay risk (outputs/longstay_v2_oof_cal.npy, same row order as train.csv),
banded like web/copy.mjs riskBand (>=0.4 high, >=0.2 mid).
Usage: python -I src/export_copy_rows.py <out.json>
"""
import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
D = ROOT / "data" / "petfinder-adoption-prediction"
df = pd.read_csv(D / "train" / "train.csv")
risk = np.load(ROOT / "outputs" / "longstay_v2_oof_cal.npy")
assert len(risk) == len(df)
states = dict(pd.read_csv(D / "state_labels.csv")[["StateID", "StateName"]].values)
cols = ["Type", "Age", "Gender", "Quantity", "Vaccinated", "Dewormed", "Sterilized", "Health", "Fee"]
rows = df[cols].astype(int).to_dict("records")
for r, name, st, p in zip(rows, df.Name, df.State, risk):
    r["Name"] = name if isinstance(name, str) else ""
    r["StateName"] = states.get(st, "")
    r["risk_level"] = "high" if p >= 0.4 else "mid" if p >= 0.2 else "low"
Path(sys.argv[1]).write_text(json.dumps(rows, ensure_ascii=False), encoding="utf-8")
print(len(rows), "rows")
