// Parity check: web/pawpitch-score.mjs vs Python reference (src/export_web.py writes the fixture).
// Usage: node web/test/parity.mjs [model.json] [fixture.json]
import { readFileSync } from "node:fs";
import { createScorer } from "../pawpitch-score.mjs";

const root = new URL("../../", import.meta.url);
const model = JSON.parse(readFileSync(process.argv[2] || new URL("web/model/pawpitch-model.json", root), "utf8"));
const cases = JSON.parse(readFileSync(process.argv[3] || new URL("outputs/web_parity_fixture.json", root), "utf8"));
const S = createScorer(model);

let maxRaw = 0, maxRisk = 0, maxAppeal = 0, maxDelta = 0, sameKeys = 0, sameOrder = 0, maxComb = 0;
const t0 = performance.now();
for (const c of cases) {
  const embs = c.photo_embs;
  const x = S.features(c.pet, embs[0] || null);
  maxRaw = Math.max(maxRaw, Math.abs(S.rawScore(x) - c.expect.raw_score));
  const s = S.suggest(c.pet, embs);
  maxRisk = Math.max(maxRisk, Math.abs(s.risk - c.expect.risk));
  embs.forEach((e, i) => (maxAppeal = Math.max(maxAppeal, Math.abs(S.appeal(e) - c.expect.appeal[i]))));
  const jsKeys = s.suggestions.map((o) => o.key), pyKeys = c.expect.suggestions.map((o) => o[0]);
  if ([...jsKeys].sort().join() === [...pyKeys].sort().join()) sameKeys++;
  if (jsKeys.join() === pyKeys.join()) {
    sameOrder++;
    s.suggestions.forEach((o, i) => (maxDelta = Math.max(maxDelta, Math.abs(o.delta_pp - c.expect.suggestions[i][1]))));
  }
  maxComb = Math.max(maxComb, Math.abs(s.combined_risk - c.expect.combined_risk));
}
const ms = (performance.now() - t0) / cases.length;
const r = { cases: cases.length, max_abs_raw_score: maxRaw, max_abs_risk: maxRisk, max_abs_appeal: maxAppeal,
  same_suggestion_set: sameKeys, same_suggestion_order: sameOrder, max_abs_delta_pp: maxDelta, max_abs_combined_risk: maxComb,
  ms_per_pet: Number(ms.toFixed(2)) };
console.log(JSON.stringify(r, null, 2));
// Python side rounds risk to 3 decimals and delta to 0.1pp
const ok = maxRaw < 1e-6 && maxRisk <= 0.0006 && maxAppeal < 1e-3 && sameOrder === cases.length && maxDelta <= 0.06 && maxComb <= 0.0011;
console.log(ok ? "PARITY OK" : "PARITY FAIL");
process.exit(ok ? 0 : 1);
