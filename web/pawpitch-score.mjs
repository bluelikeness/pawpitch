// PawPitch in-browser scoring: long-stay risk, photo appeal, and calibrated coach suggestions.
// Zero dependencies; runs in browsers and Node >= 18. Input embeddings come from the quantized CLIP ViT-B/32
// vision model (Xenova/clip-vit-base-patch32, onnx/vision_model_quantized.onnx), L2-normalised.
// Mirrors src/coach.py (Coach.suggest with calibration); parity is checked by web/test/parity.mjs.

const FIELDS = ["Type", "Age", "Breed1", "Breed2", "Gender", "Color1", "Color2", "Color3", "MaturitySize", "FurLength",
  "Vaccinated", "Dewormed", "Sterilized", "Health", "Quantity", "Fee", "State", "VideoAmt", "PhotoAmt"];

export function createScorer(model) {
  const L = model.longstay;
  const col = Object.fromEntries(L.columns.map((c, i) => [c, i]));
  const catIndex = Object.fromEntries(Object.entries(L.categorical).map(([c, vals]) => [c, new Map(vals.map((v, i) => [v, i]))]));
  const nPca = L.pca_components.length;
  const trees = L.trees.map((t) => ({ ...t, ts: t.t.map((x) => (Array.isArray(x) ? new Set(x) : x)) }));

  function pca(e) {
    const out = new Float64Array(nPca);
    for (let k = 0; k < nPca; k++) {
      const comp = L.pca_components[k];
      let s = 0;
      for (let j = 0; j < comp.length; j++) s += (e[j] - L.pca_mean[j]) * comp[j];
      out[k] = s;
    }
    return out;
  }

  function features(pet, coverEmb) {
    const x = new Float64Array(L.columns.length).fill(NaN);
    for (const f of FIELDS) x[col[f]] = Number(pet[f]);
    for (const [c, m] of Object.entries(catIndex)) {
      const code = m.get(Number(pet[c]));
      x[col[c]] = code === undefined ? NaN : code; // unseen category -> missing, as pandas.Categorical does
    }
    const desc = (pet.Description || "").trim();
    x[col.has_name] = pet.Name ? 1 : 0;
    x[col.pure_breed] = Number(pet.Breed1) !== 307 && Number(pet.Breed2) === 0 ? 1 : 0;
    x[col.desc_words] = desc ? desc.split(/\s+/).length : 0;
    x[col.rescuer_listings] = pet.RescuerListings ?? 1;
    if (coverEmb) pca(coverEmb).forEach((v, k) => (x[col[`img${k}`]] = v));
    return x;
  }

  // LightGBM decision rules (tree.h NumericalDecision / CategoricalDecision)
  function treeOutput(t, x) {
    let n = 0;
    while (n >= 0) {
      let v = x[t.f[n]];
      const miss = t.m[n];
      let goLeft;
      if (t.c[n]) {
        if (Number.isNaN(v)) {
          if (miss === 2) { n = t.r[n]; continue; }
          v = 0;
        }
        const iv = Math.trunc(v);
        goLeft = iv >= 0 && t.ts[n].has(iv);
      } else {
        if (Number.isNaN(v) && miss !== 2) v = 0;
        if ((miss === 1 && Math.abs(v) <= 1e-35) || (miss === 2 && Number.isNaN(v))) goLeft = t.d[n] === 1;
        else goLeft = v <= t.ts[n];
      }
      n = goLeft ? t.l[n] : t.r[n];
    }
    return t.v[-n - 1];
  }

  function rawScore(x) {
    let s = 0;
    for (const t of trees) s += treeOutput(t, x);
    return s;
  }

  function isotonic(p) {
    const X = L.iso_x, Y = L.iso_y;
    if (p <= X[0]) return Y[0];
    if (p >= X[X.length - 1]) return Y[Y.length - 1];
    let lo = 0, hi = X.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (X[mid] <= p) lo = mid; else hi = mid; }
    return X[hi] === X[lo] ? Y[lo] : Y[lo] + ((p - X[lo]) * (Y[hi] - Y[lo])) / (X[hi] - X[lo]);
  }

  const risk = (pet, coverEmb) => isotonic(1 / (1 + Math.exp(-rawScore(features(pet, coverEmb)))));

  function appeal(e) {
    let s = model.appeal.b;
    for (let j = 0; j < e.length; j++) s += model.appeal.w[j] * e[j];
    return s;
  }

  // Calibrated coach (same rules as Coach.suggest(calibrated=True))
  function suggest(pet, photoEmbs = []) {
    const C = model.coach, cal = C.calibration;
    const cover = photoEmbs[0] || null;
    const base = risk(pet, cover);
    const edits = [];
    if (pet.PhotoAmt < C.target_photos) edits.push({ key: "photos", from: pet.PhotoAmt, to: C.target_photos, pet: { ...pet, PhotoAmt: C.target_photos }, cover });
    if (photoEmbs.length >= 2) {
      const ap = photoEmbs.map(appeal);
      const b = ap.indexOf(Math.max(...ap));
      if (b !== 0) edits.push({ key: "cover", from: 1, to: b + 1, appealFrom: ap[0], appealTo: ap[b], pet, cover: photoEmbs[b] });
    }
    if (pet.VideoAmt === 0) edits.push({ key: "video", from: 0, to: 1, pet: { ...pet, VideoAmt: 1 }, cover });
    if (pet.Fee > 0) edits.push({ key: "fee", from: pet.Fee, to: 0, pet: { ...pet, Fee: 0 }, cover });
    const out = [];
    for (const e of edits) {
      const raw = 100 * (base - risk(e.pet, e.cover));
      if (raw < C.min_gain_pp) continue;
      const c = cal[e.key];
      const { pet: _p, cover: _c, ...info } = e;
      // display rule (week 4): within-rescuer FE estimate for this pet's edit size, with its 90% interval
      const size = e.key === "photos" ? Math.log1p(C.target_photos) - Math.log1p(pet.PhotoAmt)
        : e.key === "cover" ? (e.appealTo - e.appealFrom) / 10 : 1;
      out.push({ ...info, raw_delta_pp: raw, delta_pp: 100 * c.fe.per_unit * size,
        range_pp: [100 * c.fe.lo * size, 100 * c.fe.hi * size], uncertain: c.uncertain });
    }
    out.sort((a, b) => (a.uncertain - b.uncertain) || (b.delta_pp - a.delta_pp));
    // additive, as in the within-rescuer linear model the shown numbers come from
    const sure = out.filter((o) => !o.uncertain).reduce((s, o) => s + o.delta_pp, 0);
    return { risk: base, suggestions: out, combined_risk: Math.max(base - sure / 100, 0.01), combined_delta_pp: sure };
  }

  // Headline risk after the rescuer follows a numeric suggestion (week 11).
  // The plain model risk moves a lot when the cover or fee changes (74% -> 56% for one cover swap), because the
  // cross-rescuer model also picks up who takes good photos. The coach only claims the within-rescuer estimate
  // (about 2 pts for that swap), so for the two estimated levers we show:
  //   risk(listing with the original cover and fee) - within-rescuer estimate for each lever applied.
  // origin = { fee, cover } as the rescuer first entered them (cover = embedding of the original cover photo).
  // Everything else (age, breed, description, number of photos, ...) still moves the risk through the model.
  function assess(pet, photoEmbs = [], origin = {}) {
    const s = suggest(pet, photoEmbs);
    const cal = model.coach.calibration;
    const cover = photoEmbs[0] || null;
    const oFee = Number(origin.fee) > 0 ? Number(origin.fee) : Number(pet.Fee);
    const oCover = origin.cover && photoEmbs.includes(origin.cover) ? origin.cover : cover;
    const applied = [];
    const add = (key, size) => {
      const c = cal[key].fe, a = 100 * c.lo * size, b = 100 * c.hi * size;
      applied.push({ key, delta_pp: 100 * c.per_unit * size, range_pp: [Math.min(a, b), Math.max(a, b)] });
    };
    if (oFee > 0 && Number(pet.Fee) === 0) add("fee", 1);
    if (cover && oCover && cover !== oCover) add("cover", (appeal(cover) - appeal(oCover)) / 10);
    if (!applied.length) return { ...s, model_risk: s.risk, start_risk: s.risk, applied, risk_range: null };
    const start = risk({ ...pet, Fee: oFee }, oCover);
    const sum = (f) => applied.reduce((t, o) => t + f(o), 0) / 100;
    const shown = Math.min(Math.max(start - sum((o) => o.delta_pp), 0.01), 0.99);
    const range = [Math.max(start - sum((o) => o.range_pp[1]), 0.01), Math.min(Math.max(start - sum((o) => o.range_pp[0]), 0.01), 0.99)];
    const sure = s.suggestions.filter((o) => !o.uncertain).reduce((t, o) => t + o.delta_pp, 0);
    return { ...s, model_risk: s.risk, risk: shown, start_risk: start, applied, risk_range: range,
      combined_risk: Math.max(shown - sure / 100, 0.01), combined_delta_pp: sure };
  }

  return { features, rawScore, risk, appeal, suggest, assess };
}
