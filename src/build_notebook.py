"""Build notebooks/pawpitch_models.ipynb (self-contained, runs on Kaggle or locally)."""
from pathlib import Path

import nbformat as nbf

ROOT = Path(__file__).resolve().parents[1]
nb = nbf.v4.new_notebook()
C = []
md = lambda s: C.append(nbf.v4.new_markdown_cell(s.strip()))
code = lambda s: C.append(nbf.v4.new_code_cell(s.strip()))

md("""
# PawPitch — models behind a fundraising campaign coach

PawPitch helps shelters and rescuers decide **which pets to fundraise for first** and **how to improve each
campaign** (cover photo, fee; photo count and video as softer hints) before sharing it. Two models do the work:

| Model | Data | Label used as proxy | Role in the product |
|---|---|---|---|
| Long-stay risk | PetFinder Adoption Prediction (14,993 profiles) | `AdoptionSpeed == 4` (not adopted within 100 days) | prioritise pets that need help; "what to change" suggestions |
| Photo appeal | PetFinder Pawpularity (9,912 photos) | Pawpularity (page-view based) | rank candidate photos; pick the cover |

**No donation outcomes exist in the starter data.** Both labels measure *attention*, used here as a proxy for
fundraising pull. The live system closes this gap with a bandit that learns from real share/donation events;
section 6 simulates that loop, section 7 puts expected funds next to operating cost.

**Contents.** 1 Data · 2 CLIP image features · 3 Photo appeal · 4 Long-stay risk (validation, calibration, error
analysis) · 5 Coach effect sizes vs. a within-rescuer comparison · 6 Bandit loop simulation · 7 Funds vs. cost per
1,000 users · 8 How the notebook maps to the live system · 9 Limitations.

Design constraints from the brief: models must do real work and run cheaply. All image features come from a
**quantized CLIP ViT-B/32 ONNX model (89 MB)** that also runs in the browser via onnxruntime-web, and the
heads are classical (LightGBM, Ridge), so serving needs no GPU or paid API.
""")

code("""
# Kaggle images ship without onnxruntime: install it (free, from PyPI; needs Internet on)
import importlib.util, subprocess, sys
if importlib.util.find_spec('onnxruntime') is None:
    subprocess.run([sys.executable, '-m', 'pip', 'install', '-q', 'onnxruntime'], check=True)
""")

code("""
import os
for v in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS"):
    os.environ.setdefault(v, "4")  # cap threads: lower peak memory on small machines
import gc, json, time, urllib.request
from pathlib import Path
import numpy as np, pandas as pd
import lightgbm as lgb
import onnxruntime as ort
from PIL import Image
from concurrent.futures import ThreadPoolExecutor
from scipy.stats import spearmanr
from sklearn.decomposition import PCA
from sklearn.isotonic import IsotonicRegression
from sklearn.metrics import roc_auc_score, average_precision_score, brier_score_loss, mean_squared_error
from sklearn.model_selection import GroupKFold, StratifiedKFold
from sklearn.linear_model import LogisticRegression, Ridge
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler
from sklearn.svm import SVR
SEED = 42

# Paths: Kaggle input mount or local project folder
# Kaggle mount layout has changed over time, so locate the folder holding both datasets
_hits = sorted(Path('/kaggle/input').glob('*/petfinder-adoption-prediction')) + sorted(Path('/kaggle/input').glob('*/*/petfinder-adoption-prediction')) if Path('/kaggle/input').exists() else []
if _hits:
    # cache in /tmp, not /kaggle/working: kernel outputs become public with the notebook, embeddings are competition-derived
    DATA, WORK = _hits[0].parent, Path('/tmp/pawpitch')
else:
    PROJ = Path.cwd().parent if Path.cwd().name == 'notebooks' else Path.cwd()
    DATA, WORK = PROJ / 'data', PROJ / 'outputs'
WORK.mkdir(parents=True, exist_ok=True)
ADOPT, PAW = DATA / 'petfinder-adoption-prediction', DATA / 'petfinder-pawpularity-score'
print(DATA)
""")

md("## 1. Data")
code("""
ad = pd.read_csv(ADOPT / 'train' / 'train.csv')
paw = pd.read_csv(PAW / 'train.csv')
ad['long_stay'] = (ad.AdoptionSpeed == 4).astype(int)
ad['RescuerListings'] = ad.RescuerID.map(ad.RescuerID.value_counts())
print('adoption', ad.shape, '| pawpularity', paw.shape)
print('long-stay rate:', round(ad.long_stay.mean(), 3), '| rescuers:', ad.RescuerID.nunique())
print('Pawpularity mean/std:', round(paw.Pawpularity.mean(), 1), round(paw.Pawpularity.std(), 1))
""")

md("""
### What drives long stays? (descriptive, not causal)
Note `Sterilized`: sterilised pets stay longer, but they are also older — a confounder. The coach therefore
only suggests **actionable** changes whose direction survives a within-rescuer check (photo count, cover photo, video, fee).
""")
code("""
def rate(col, bins=None, labels=None):
    g = pd.cut(ad[col], bins, labels=labels) if bins else ad[col]
    return ad.groupby(g, observed=True).long_stay.agg(['mean', 'size']).round(3)
display(rate('Age', [-1, 3, 12, 36, 1000], ['<=3m', '4-12m', '1-3y', '>3y']))
display(rate('PhotoAmt', [-1, 0, 1, 3, 5, 100], ['0', '1', '2-3', '4-5', '6+']))
display(rate('RescuerListings', [0, 1, 5, 20, 100, 10000], ['1', '2-5', '6-20', '21-100', '100+']))
display(rate('Sterilized'))
""")

md("""
## 2. Image features: quantized CLIP ViT-B/32 (ONNX, CPU)
Same model file the web app loads in the browser. Embeddings are cached in the working directory.
""")
code("""
MODEL_DIR = WORK / 'clip-b32'; MODEL_DIR.mkdir(exist_ok=True)
onnx_path = MODEL_DIR / 'vision_model_quantized.onnx'
if not onnx_path.exists():
    urllib.request.urlretrieve('https://huggingface.co/Xenova/clip-vit-base-patch32/resolve/main/onnx/vision_model_quantized.onnx', onnx_path)
MEAN = np.array([0.48145466, 0.4578275, 0.40821073], np.float32); STD = np.array([0.26862954, 0.26130258, 0.27577711], np.float32)

def prep(p):
    try: im = Image.open(p).convert('RGB')
    except Exception: return None
    w, h = im.size; s = 224 / min(w, h)
    im = im.resize((max(224, round(w * s)), max(224, round(h * s))), Image.BICUBIC); w, h = im.size
    l, t = (w - 224) // 2, (h - 224) // 2
    a = np.asarray(im.crop((l, t, l + 224, t + 224)), np.float32) / 255.
    return ((a - MEAN) / STD).transpose(2, 0, 1)

def embed(files, cache):
    cache = WORK / cache
    if cache.exists():
        z = np.load(cache); return dict(zip(z['ids'], z['emb']))
    sess = ort.InferenceSession(str(onnx_path), providers=['CPUExecutionProvider'])
    ids, out = [], []
    with ThreadPoolExecutor(4) as pool:
        for i in range(0, len(files), 32):
            ch = files[i:i + 32]; arr = list(pool.map(prep, ch))
            keep = [(f, a) for f, a in zip(ch, arr) if a is not None]
            e = sess.run(None, {'pixel_values': np.stack([a for _, a in keep])})[0]
            out.append(e / np.linalg.norm(e, axis=1, keepdims=True)); ids += [f.stem for f, _ in keep]
    np.savez_compressed(cache, ids=np.array(ids), emb=np.concatenate(out).astype(np.float32))
    return dict(zip(ids, np.concatenate(out)))

t0 = time.time()
paw_emb = embed(sorted((PAW / 'train').glob('*.jpg')), 'emb_paw_q.npz')
all_emb = embed(sorted((ADOPT / 'train_images').glob('*.jpg')), 'emb_adopt_all_q.npz')  # every photo: the coach compares them
cover_emb = {k: v for k, v in all_emb.items() if k.endswith('-1')}
print(len(paw_emb), len(all_emb), len(cover_emb), f'{time.time() - t0:.0f}s')
""")

md("""
## 3. Photo appeal model (Pawpularity)
5-fold CV, folds stratified on binned target. Baselines: predict the mean; Ridge on the 12 human-labelled
composition flags. **Deployed head: Ridge (alpha=3) on CLIP embeddings — 512 weights (2 KB)**, chosen over an RBF
SVR (9,301 support vectors, 19 MB) because it is as accurate and small enough to ship to the browser
(head comparison incl. Nystroem features: `src/appeal_final.py`).
""")
code("""
y_p = paw.Pawpularity.values.astype(float)
E = np.stack([paw_emb[i] for i in paw.Id]); FL = paw.drop(columns=['Id', 'Pawpularity']).values.astype(float)
pfolds = list(StratifiedKFold(5, shuffle=True, random_state=SEED).split(paw, pd.qcut(y_p, 10, labels=False)))
rmse = lambda a, b: float(np.sqrt(mean_squared_error(a, b)))
def cvp(make, X):
    o = np.zeros(len(y_p))
    for tr, va in pfolds: o[va] = make().fit(X[tr], y_p[tr]).predict(X[va])
    return o

APPEAL_ALPHA = 3.0  # Ridge alpha grid (1, 3, 10, 30) in src/appeal_final.py
po = {'mean': np.full(len(y_p), y_p.mean()), 'flags_ridge': cvp(lambda: Ridge(1.0), FL),
      'clip_ridge_a3 (deployed, 2 KB)': cvp(lambda: Ridge(APPEAL_ALPHA), E),
      'clip_svr_C20 (19 MB, not deployed)': cvp(lambda: SVR(C=20, epsilon=1.0), E)}
def top_bottom(p):
    q = pd.qcut(p, 5, labels=False, duplicates='drop'); return round(y_p[q == q.max()].mean(), 1), round(y_p[q == 0].mean(), 1)
pd.DataFrame({k: {'RMSE': round(rmse(y_p, v), 2), 'Spearman': round(spearmanr(y_p, v)[0], 3) if k != 'mean' else '-',
                  'actual mean (pred top 20% / bottom 20%)': top_bottom(v) if k != 'mean' else '-'} for k, v in po.items()}).T
""")
md("""
**Error analysis.** Predictions shrink toward the mean: very popular photos (81-100) are predicted far lower.
The model is used for *ranking* candidate photos, where it separates well (top vs bottom quintile).
""")
code("""
band = pd.cut(y_p, [0, 20, 40, 60, 80, 100])
pd.DataFrame({'y': y_p, 'p': po['clip_ridge_a3 (deployed, 2 KB)'], 'band': band}).groupby('band', observed=True).apply(
    lambda g: pd.Series({'n': len(g), 'mean_pred': g.p.mean(), 'rmse': rmse(g.y, g.p)}), include_groups=False).round(1)
""")
md("### External validation: does photo appeal (trained on page views) predict adoption on a different dataset?")
code("""
appeal_model = Ridge(APPEAL_ALPHA).fit(E, y_p)
ids = [p for p in ad.PetID if f'{p}-1' in cover_emb]
ca = pd.Series(appeal_model.predict(np.stack([cover_emb[f'{p}-1'] for p in ids])), index=ids, name='cover_appeal')
d = ad.set_index('PetID').join(ca, how='inner')
print('AUC (long stay) from cover appeal alone:', round(roc_auc_score(d.long_stay, -d.cover_appeal), 3))
d.groupby(pd.qcut(d.cover_appeal, 5, labels=['Q1 low', 'Q2', 'Q3', 'Q4', 'Q5 high']), observed=True).long_stay.mean().round(3)
""")

code("""
# free photo-appeal arrays before the long-stay section (keeps peak memory low)
del paw_emb, E, FL, po, d, ca
_ = gc.collect()
""")

md("""
## 4. Long-stay risk model
* Features available at serving time only (no paid sentiment API): tabular profile, description length,
  rescuer listing count, 16 PCA components of the cover-photo CLIP embedding.
* **Validation: GroupKFold by RescuerID** — a rescuer's pets never appear in both train and validation.
  A random split inflates AUC by ~0.05 (shown below).
* Monotone constraints on actionable fields (more photos/video: risk can only go down;
  higher fee: risk can only go up) so suggestions are never self-contradictory.
* Probabilities calibrated with isotonic regression fitted on *inner* group-CV predictions (nested).
""")
code("""
CAT = ['Type', 'Breed1', 'Breed2', 'Gender', 'Color1', 'Color2', 'Color3', 'State']
ACTIONABLE = {'PhotoAmt': -1, 'VideoAmt': -1, 'has_name': 0, 'desc_words': 0, 'Fee': 1}
y = ad.long_stay.values; groups = ad.RescuerID.values
TAB = pd.DataFrame({c: ad[c] for c in ['Type', 'Age', 'Breed1', 'Breed2', 'Gender', 'Color1', 'Color2', 'Color3',
      'MaturitySize', 'FurLength', 'Vaccinated', 'Dewormed', 'Sterilized', 'Health', 'Quantity', 'Fee', 'State',
      'VideoAmt', 'PhotoAmt']})
TAB['has_name'] = ad.Name.notna().astype(int)
TAB['pure_breed'] = ((ad.Breed1 != 307) & (ad.Breed2 == 0)).astype(int)
TAB['desc_words'] = ad.Description.fillna('').str.split().str.len()
TAB['rescuer_listings'] = ad.RescuerListings
IMG = np.stack([cover_emb.get(f'{p}-1', np.full(512, np.nan, np.float32)) for p in ad.PetID]); HAS = ~np.isnan(IMG).any(1)
P = dict(n_estimators=600, learning_rate=0.03, num_leaves=31, min_child_samples=30, subsample=0.8, subsample_freq=1,
         colsample_bytree=0.8, random_state=SEED, verbose=-1, n_jobs=4)

def make_X(tab, img, pca=None, cats=None):
    X = tab.copy().reset_index(drop=True)
    for c in CAT: X[c] = pd.Categorical(X[c], categories=cats[c]) if cats else X[c].astype('category')
    if pca is not None:
        Z = pca.transform(np.nan_to_num(img)); Z[np.isnan(img).any(1)] = np.nan
        for i in range(16): X[f'img{i}'] = Z[:, i]
    return X
class Model:
    def __init__(self, idx, img=True, mono=True):
        self.pca = PCA(16, random_state=SEED).fit(IMG[idx][HAS[idx]]) if img else None
        X = make_X(TAB.iloc[idx], IMG[idx], self.pca); self.cats = {c: X[c].cat.categories for c in CAT}
        # LightGBM 4.7 crashes if monotone_constraints_method is set without constraints: pass both or neither
        mk = dict(monotone_constraints=[ACTIONABLE.get(c, 0) for c in X.columns], monotone_constraints_method='advanced') if mono else {}
        self.m = lgb.LGBMClassifier(**P, **mk).fit(X, y[idx], categorical_feature=CAT)
    def predict_frame(self, tab, img):
        return self.m.predict_proba(make_X(tab, img, self.pca, self.cats))[:, 1]
    def __call__(self, j):
        return self.predict_frame(TAB.iloc[j], IMG[j])
fit = Model

def oof_auc(splits, **kw):
    o = np.zeros(len(y))
    for tr, va in splits: o[va] = fit(tr, **kw)(va)
    return o
gsplit = list(GroupKFold(5).split(TAB, y, groups))
ssplit = list(StratifiedKFold(5, shuffle=True, random_state=SEED).split(TAB, y))
lr = np.zeros(len(y)); num = TAB.drop(columns=CAT)
for tr, va in gsplit:
    lr[va] = make_pipeline(StandardScaler(), LogisticRegression(max_iter=2000)).fit(num.iloc[tr], y[tr]).predict_proba(num.iloc[va])[:, 1]
rows = {'logistic regression (group CV)': lr,
        'LightGBM tabular (group CV)': oof_auc(gsplit, img=False),
        'LightGBM tabular + cover photo (group CV)': oof_auc(gsplit),
        'LightGBM tabular + cover photo (random split, leaky)': oof_auc(ssplit)}
pd.DataFrame({k: {'ROC AUC': round(roc_auc_score(y, v), 4), 'PR AUC': round(average_precision_score(y, v), 4)} for k, v in rows.items()}).T
""")
md("### Nested isotonic calibration")
code("""
raw, cal = np.zeros(len(y)), np.zeros(len(y))
for tr, va in gsplit:
    inner = np.zeros(len(tr))
    for itr, iva in GroupKFold(4).split(tr, y[tr], groups[tr]): inner[iva] = fit(tr[itr])(tr[iva])
    iso = IsotonicRegression(out_of_bounds='clip', y_min=0.001, y_max=0.999).fit(inner, y[tr])
    raw[va] = fit(tr)(va); cal[va] = iso.predict(raw[va])
def ece(p, t, b=10):
    q = np.clip((p * b).astype(int), 0, b - 1)
    return sum(abs(p[q == k].mean() - t[q == k].mean()) * (q == k).mean() for k in range(b) if (q == k).any())
display(pd.DataFrame({n: {'AUC': roc_auc_score(y, p), 'Brier': brier_score_loss(y, p), 'ECE': ece(p, y)} for n, p in
                      {'raw': raw, 'calibrated': cal, 'prior': np.full(len(y), y.mean())}.items()}).T.round(4))
dec = pd.qcut(cal, 10, labels=False, duplicates='drop')
pd.DataFrame({'mean_pred': pd.Series(cal).groupby(dec).mean(), 'actual': pd.Series(y).groupby(dec).mean()}).round(3)
""")

md("""
### Error analysis: where is the risk model weaker?
Out-of-fold calibrated predictions (group CV), split by segments a rescuer would recognise. *AUC within a segment*
shows how well the model ranks pets inside it; *gap* = mean prediction − actual long-stay rate (calibration).
""")
code("""
seg = {'species': np.where(ad.Type == 1, 'dog', 'cat'),
       'age': pd.cut(ad.Age, [-1, 3, 12, 36, 10**4], labels=['0-3 m', '4-12 m', '1-3 y', '3+ y']).astype(str),
       'photos': pd.cut(ad.PhotoAmt, [-1, 0, 2, 5, 10**3], labels=['0', '1-2', '3-5', '6+']).astype(str),
       'rescuer listings': pd.cut(ad.RescuerListings, [0, 1, 5, 20, 10**6], labels=['1', '2-5', '6-20', '21+']).astype(str),
       'pets in listing': np.where(ad.Quantity > 1, '2+', '1')}
rows = []
for name, s in seg.items():
    for v in sorted(set(s)):
        m = np.asarray(s == v)
        rows.append({'segment': name, 'value': v, 'n': int(m.sum()), 'long-stay rate': y[m].mean(), 'mean prediction': cal[m].mean(),
                     'gap': cal[m].mean() - y[m].mean(), 'AUC within': roc_auc_score(y[m], cal[m]) if 0 < y[m].mean() < 1 else np.nan})
ERR = pd.DataFrame(rows).round(3)
# the pets the model is most wrong about: confident "will do well" but waited 100+ days
fn = (cal < 0.15) & (y == 1)
print(f'confident misses: {fn.sum()} pets predicted <15% that waited 100+ days ({fn.mean():.1%} of all pets)')
print('their profile vs everyone:', pd.DataFrame({'misses': TAB[fn][['Age', 'PhotoAmt', 'Fee', 'rescuer_listings']].median(),
      'all pets': TAB[['Age', 'PhotoAmt', 'Fee', 'rescuer_listings']].median()}).T.to_dict('index'))
ERR
""")
md("""
**Reading.** Ranking quality is similar across species and listing types (AUC 0.77–0.78) and calibration gaps stay
within ±2 pts for most segments. The model is weakest where data is thin or the cause is outside the listing:
listings with **no photo** (n=341: AUC about 0.70, under-predicted by about 4 pts), **one-off rescuers** (about 0.72)
and pets aged **4–12 months** (about 0.73). Confident misses (predicted <15% but waited 100+ days; about 2.5% of pets)
come mostly from larger rescuers (median listings 2–3× the typical pet's), i.e. the model leans on rescuer size.
(Exact figures shift slightly between environments, e.g. 2.4% on Kaggle vs 2.6% locally.) The product therefore shows the
risk as a band ("needs extra help") with the source line, not as a precise prediction.
""")

md("""
## 5. Coach effect sizes: calibrated against a within-rescuer comparison
The model's "what if" deltas mix the effect of an edit with **who** makes it (good rescuers post more photos *and*
place pets faster). For each edit we compare, on the same pets:
* the model's mean risk reduction, and
* the reduction implied by a **within-rescuer fixed-effects** linear probability model (rescuer means removed,
  rescuers with >= 2 listings). The cover-photo term is `cover appeal - mean appeal of that pet's photos`, controlling
  for the pet-level mean: "a better photo of the *same* pet", not "a cuter pet".

Diagnostic: `k = FE / model` (how much the model over- or under-states each edit). 90% intervals come from a
rescuer-cluster bootstrap. **Display rule:** the coach shows the within-rescuer estimate for *this pet's* edit
(e.g. its own cover-photo appeal gap) with its 90% interval; the ML model decides which edits apply and is used for
the overall risk. If the interval includes zero the suggestion is shown **without a number** ("may help").
""")
code("""
final = fit(np.arange(len(y)))
iso_full = IsotonicRegression(out_of_bounds='clip', y_min=0.001, y_max=0.999).fit(raw, y)
keys = list(all_emb)
app = appeal_model.predict(np.stack([all_emb[k] for k in keys]))
ph = pd.DataFrame({'PetID': [k.rsplit('-', 1)[0] for k in keys], 'n': [int(k.rsplit('-', 1)[1]) for k in keys], 'appeal': app})
g = ph.groupby('PetID'); best = ph.loc[g.appeal.idxmax()].set_index('PetID')
A = ad[['PetID']].join(pd.DataFrame({'cover_appeal': ph[ph.n == 1].set_index('PetID').appeal, 'mean_appeal': g.appeal.mean(),
                                     'n_img': g.size(), 'best_appeal': best.appeal, 'best_n': best.n}), on='PetID')
has_cover = A.cover_appeal.notna().values
EDITS = {'cover -> best photo': (has_cover & (A.n_img >= 2) & (A.best_n != 1)).values, 'fee -> 0': (TAB.Fee > 0).values,
         'photos -> 6': (TAB.PhotoAmt < 6).values, 'add a short video': (TAB.VideoAmt == 0).values}
risk_of = lambda t, im: iso_full.predict(final.predict_frame(t, im))
base_r = risk_of(TAB, IMG)
def edited(k):
    t, im = TAB.copy(), IMG.copy()
    if k.startswith('photos'): t['PhotoAmt'] = 6
    elif k.startswith('add'): t['VideoAmt'] = 1
    elif k.startswith('fee'): t['Fee'] = 0
    else:
        m = EDITS[k]; im[m] = np.stack([all_emb[f'{p}-{int(b)}'] for p, b in zip(ad.PetID[m], A.best_n[m])])
    return risk_of(t, im)
mdelta = {k: base_r - edited(k) for k in EDITS}

# within-rescuer FE + rescuer-cluster bootstrap (per-rescuer sufficient statistics)
cols = ['log_photos', 'has_video', 'paid_fee', 'cover_dev', 'mean_appeal', 'has_name', 'log_desc_words', 'age_m', 'is_dog']
fe = pd.DataFrame({'log_photos': np.log1p(TAB.PhotoAmt), 'has_video': (TAB.VideoAmt > 0).astype(int), 'paid_fee': (TAB.Fee > 0).astype(int),
                   'cover_dev': (A.cover_appeal - A.mean_appeal) / 10, 'mean_appeal': A.mean_appeal / 10, 'has_name': TAB.has_name,
                   'log_desc_words': np.log1p(TAB.desc_words), 'age_m': TAB.Age, 'is_dog': (TAB.Type == 1).astype(int), 'y': y, 'rid': groups})
in_fe = has_cover & (TAB.rescuer_listings >= 2).values
f = fe[in_fe]; dm = f[cols + ['y']] - f.groupby('rid')[cols + ['y']].transform('mean')
X, Y = dm[cols].values, dm.y.values
beta = np.linalg.lstsq(X, Y, rcond=None)[0]
codes, uniq = pd.factorize(f.rid.values); G = len(uniq)
XtX = np.zeros((G, len(cols), len(cols))); Xty = np.zeros((G, len(cols)))
np.add.at(XtX, codes, X[:, :, None] * X[:, None, :]); np.add.at(Xty, codes, X * Y[:, None])
rng = np.random.default_rng(SEED); boots = []
for _ in range(300):
    w = np.bincount(rng.integers(0, G, G), minlength=G).astype(float)
    boots.append(np.linalg.solve(np.tensordot(w, XtX, 1), w @ Xty))
boots = np.array(boots); col = {c: j for j, c in enumerate(cols)}

def implied(k, b):  # FE-implied mean risk reduction for edit k on the FE sample
    m = EDITS[k] & in_fe
    if k.startswith('photos'): return -b[..., col['log_photos']] * np.mean(np.log1p(6) - np.log1p(TAB.PhotoAmt.values[m]))
    if k.startswith('add'): return -b[..., col['has_video']]
    if k.startswith('fee'): return b[..., col['paid_fee']]
    return -b[..., col['cover_dev']] * np.mean((A.best_appeal.values[m] - A.cover_appeal.values[m]) / 10)
CAL, rows = {}, {}
for k in EDITS:
    mm = mdelta[k][EDITS[k] & in_fe].mean(); pt = implied(k, beta); lo, hi = np.percentile(implied(k, boots), [5, 95])
    CAL[k] = dict(k=float(np.clip(pt / mm, 0, 1)), k_lo=float(np.clip(lo / mm, 0, 1)), k_hi=float(np.clip(hi / mm, 0, 1)), uncertain=bool(lo <= 0))
    sign = 1.0 if k.startswith('fee') else -1.0
    cn = 'paid_fee' if k.startswith('fee') else 'has_video' if k.startswith('add') else 'log_photos' if k.startswith('photos') else 'cover_dev'
    CAL[k]['fe'] = (sign * beta[col[cn]], *np.percentile(sign * boots[:, col[cn]], [5, 95]))  # reduction per unit of edit
    rows[k] = {'pets': int((EDITS[k] & in_fe).sum()), 'model (pp)': 100 * mm, 'within-rescuer (pp)': 100 * pt,
               '90% CI (pp)': f'{100 * lo:.2f} .. {100 * hi:.2f}', 'k': CAL[k]['k'], 'show a number?': not CAL[k]['uncertain']}
print('FE sample:', len(f), 'pets,', G, 'rescuers')
pd.DataFrame(rows).T.round(3)
""")
md("""
**Reading.** Choosing a better cover photo and waiving the fee hold up within rescuers. The photo-count effect
largely disappears once rescuer and the pet's own photo appeal are held fixed, and the video estimate is too noisy;
the coach still lists those two, but without a number ("may help").
""")
code("""
MIN_GAIN_PP = 0.5
def coach(i):
    edits = [k for k in EDITS if EDITS[k][i]]
    raw_d = {k: 100 * mdelta[k][i] for k in edits}
    out = []
    for k in edits:
        if raw_d[k] < MIN_GAIN_PP: continue
        c = CAL[k]
        size = (np.log1p(6) - np.log1p(TAB.PhotoAmt.iat[i]) if k.startswith('photos') else
                (A.best_appeal.iat[i] - A.cover_appeal.iat[i]) / 10 if k.startswith('cover') else 1.0)
        pt, lo, hi = (100 * v * size for v in c['fe'])
        out.append({'suggestion': k, 'model (pp)': round(raw_d[k], 1),
                    'shown (pp)': '-' if c['uncertain'] else round(pt, 1),
                    'range (pp)': '-' if c['uncertain'] else f"{lo:.1f} .. {hi:.1f}",
                    'label': 'may help' if c['uncertain'] else 'estimated'})
    sure = sum(c['shown (pp)'] for c in out if c['label'] == 'estimated')  # additive, like the FE model behind the numbers
    return pd.DataFrame(out), base_r[i], max(base_r[i] - sure / 100, 0.01)

cand = np.where(EDITS['cover -> best photo'] & EDITS['fee -> 0'] & (A.n_img >= 3).values
                & (mdelta['cover -> best photo'] >= MIN_GAIN_PP / 100) & (mdelta['fee -> 0'] >= MIN_GAIN_PP / 100))[0]
i = int(cand[np.argmin(np.abs(base_r[cand] - 0.6))])  # a typical high-risk pet (~60%) with a fee and a better photo than its cover
tbl, r0, r1 = coach(i)
print(f'pet {ad.PetID.iat[i]}: risk {r0:.2f} -> about {r1:.2f} if the "estimated" suggestions are applied')
tbl
""")


md("""
## 6. Bandit loop: learning which card variant gets more human opens (simulation)
The live system shows each shared card in one of 4 variants (layout A/B × suggested/original cover photo). A share's
reward is the number of **bot-filtered human opens** within 48 h, capped at 10 and scaled to 0–1 (a fractional Beta
update); a cap keeps one viral share from dominating. Each risk band starts from the arm's pooled rate across the
*other* bands, worth at most 10 shares (partial pooling), then Thompson sampling picks the next variant.

No real share data exists yet, so the effect sizes below are **made up** (up to +6 pts open rate for the best
variant); the point is whether the loop finds the better variant and how much the reward definition matters.
This is a Python port of the Worker's code (`workers/fund/src/bandit.mjs`); the random numbers differ from the
JS simulation, so results match in direction and size, not to the digit.
""")
code("""
BAND_P = {'low': .3, 'mid': .4, 'high': .3}; BASE = {'low': .35, 'mid': .25, 'high': .15}
LIFT = {'A-s': .06, 'B-s': .04, 'A-o': .02, 'B-o': 0.}; ARMS = list(LIFT); PASS, BATCH, CAP, PRIOR = .9, 25, 10, 10

def posterior(counts):                       # counts[(band, arm)] = [shares, reward sum]
    pool = {}
    for (b, a), (sh, o) in counts.items():
        p = pool.setdefault(a, [0., 0.]); p[0] += sh; p[1] += o
    post = {}
    for b in BAND_P:
        for a, (ps, po) in pool.items():
            sh, o = counts.get((b, a), (0., 0.))
            rate, m = (po + 1) / (ps + 2), min(PRIOR, ps - sh)
            post[(b, a)] = (1 + m * rate + o, 1 + m * (1 - rate) + sh - o)
    return post

def simulate(T, policy, seed):
    rng = np.random.default_rng(seed); counts, post, opens, best = {}, {}, 0, 0
    bands = rng.choice(list(BAND_P), T, p=list(BAND_P.values()))
    for t in range(T):
        if policy != 'uniform' and t % BATCH == 0: post = posterior(counts)
        b = bands[t]
        if policy == 'uniform': arm = ARMS[rng.integers(4)]
        else: arm = ARMS[int(np.argmax([rng.beta(*post.get((b, a), (1, 1))) for a in ARMS]))]
        k = rng.binomial(5 + rng.integers(36), BASE[b] + LIFT[arm])   # people who open the shared link
        n = rng.binomial(k, PASS)                                      # ... and pass the 1.5 s view proof
        opens += k; best += arm == 'A-s'
        r = (n > 0) * 1. if policy == 'any_open' else min(n, CAP) / CAP
        c = counts.setdefault((b, arm), [0., 0.]); c[0] += 1; c[1] += r
    return opens, best / T

BANDIT = {}
for T in (1000, 3000):
    for pol in ('uniform', 'any_open', 'capped_10'):
        r = np.array([simulate(T, pol, 9000 + i) for i in range(60)])
        BANDIT[(T, pol)] = {'human opens': r[:, 0].mean(), 'share of cards on best variant': r[:, 1].mean()}
BANDIT = pd.DataFrame(BANDIT).T
for T in (1000, 3000):
    BANDIT.loc[(T, slice(None)), 'gain vs uniform'] = BANDIT.loc[(T, slice(None)), 'human opens'] / BANDIT.loc[(T, 'uniform'), 'human opens'] - 1
BANDIT.round(3)
""")
md("""
**Reading.** With the capped fractional reward the bandit puts more cards on the best variant (about 55% after
3,000 shares, vs 25% at random) and gains a few percent more human opens (about +6%); the "at least one open" reward saturates (most shares get one open) and
learns less. Gains are modest by design: we do not claim a large uplift. Without the bot filter, link-preview bots
open nearly every share and the reward carries no signal (week-6 simulation in the repo: +0.9% vs +4.1%).
""")

md("""
## 7. Expected funds vs. operating cost per 1,000 active users (per month)
**Assumptions, not measurements** — PawPitch has no live donation data yet. "Active user" = a rescuer or shelter that
uses the coach in a month. The *mid* funnel is the one used in the repo's synthetic traffic test; *low*/*high* halve
or double the uncertain steps. Costs come from the metered Cloudflare cost model in the repo
(`workers/fund/test/cost_model.mjs`): all model inference runs **in the user's browser**, so inference costs $0, and
the hosting free plan covers about 11,500 campaign pages a month with 90-day photo retention.
Donations pay a Stripe fee (Malaysian cards/FPX: 3% + RM 1) that comes out of the gift, not out of operating cost.
""")
code("""
AVG_GIFT, STAY, PAY, RM_PER_USD = 34.5, 0.9, 0.75, 4.4      # mean of the test's gift mix; RM/USD for display only
FREE_CAMPAIGNS, USD_PER_100K = 11535, 33.76                  # cost model, week-8 policy
reach_mid, open_mid = 22.5, .3 * .35 + .4 * .25 + .3 * .15
SC = {'low': (0.10, reach_mid, open_mid / 2, 0.025), 'mid': (0.30, reach_mid, open_mid, 0.05), 'high': (0.50, 2 * reach_mid, open_mid, 0.10)}
rows = {}
for k, (pub, reach, op, click) in SC.items():
    camp = 1000 * pub; gifts = camp * reach * op * STAY * click * PAY
    gross, fees = gifts * AVG_GIFT, gifts * (0.03 * AVG_GIFT + 1)
    rows[k] = {'campaign pages': camp, 'gifts': gifts, 'gross (RM)': gross, 'Stripe fees (RM)': fees, 'net to rescuers (RM)': gross - fees,
               'hosting + inference, free plan (USD)': 0.0 if camp <= FREE_CAMPAIGNS else camp * USD_PER_100K / 1e5,
               'same on a shared paid plan (USD)': camp * USD_PER_100K / 1e5}
FUNDS = pd.DataFrame(rows).T
FUNDS = FUNDS.round(2)
FUNDS['cost as % of net funds'] = (100 * FUNDS['same on a shared paid plan (USD)'] * RM_PER_USD / FUNDS['net to rescuers (RM)']).round(3)
FUNDS
""")
md("""
Even in the low case the hosting cost is a rounding error next to the funds; the real uncertainty is the funnel
itself (how many people a card reaches and how many give), which is exactly what the bandit and the event log are
built to measure once collection is switched on.
""")

md("""
## 8. How this notebook maps to the live system
| Notebook | In the product | Check |
|---|---|---|
| Quantized CLIP ViT-B/32 (§2) | same ONNX file runs in the browser (onnxruntime-web), photos never leave the device | browser vs Python cosine 0.986 mean on 20 photos |
| Photo appeal Ridge (§3, 2 KB) | ranks the user's photos, suggests the cover | exported to `pawpitch-model.json` |
| Long-stay risk LightGBM + isotonic (§4) | risk band; "what to change" suggestions | JS scorer vs Python: 300/300 identical |
| Within-rescuer calibration (§5) | numbers shown only for cover photo and fee; others "may help" | coach copy rules in the repo |
| Bandit (§6) | card variant per share, learned hourly from human opens | 87 API tests, synthetic traffic matches ground truth |
| Risk band | picks the default **share-card message style**; the message itself is filled from fixed templates and the form's facts (**no LLM**), and the rescuer can edit it | 2.5 M synthetic + 15k starter-data rows, 0 rule violations |
""")

md("""
## 9. Limitations
* **Proxy labels.** Adoption speed and page views measure attention, not donations. The product logs real
  share → click → donation events and learns from them with a bandit; until then, fundraising impact is estimated
  by simulation.
* **Associational effects.** Coach suggestions come from a predictive model with monotone constraints, calibrated
  against a within-rescuer comparison (section 5). Name and description length reverse sign within rescuers and are
  never suggested; photo count and video are shown without a number. This is not a randomised test.
* **Photo appeal regresses to the mean** (RMSE ≈ 18 vs 20.6 baseline); used for ranking only.
* **Bandit and funds are simulated.** Section 6 and 7 use made-up effect sizes and funnel rates; they test the
  machinery, not the size of the real effect. Real numbers need the event log switched on.
* **Bot filter is not perfect.** A bot that hides its automation flags and runs the page script is counted as a
  person (1 in 730 counted opens in the synthetic test).
* **Card message templates are English only** and say only what the rescuer entered; a Bahasa Malaysia version
  needs a native speaker's review.
* **Data use.** Competition data is used under the competition's non-commercial terms and is not redistributed
  by the app; the live demo uses synthetic or user-supplied photos.
""")

nb["cells"] = C
nb["metadata"]["kernelspec"] = {"name": "python3", "display_name": "Python 3", "language": "python"}
out = ROOT / "notebooks" / "pawpitch_models.ipynb"
out.parent.mkdir(exist_ok=True)
nbf.write(nb, out)
print("wrote", out)
