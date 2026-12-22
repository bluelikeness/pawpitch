// Week 11: the headline risk after following a suggestion must move by the suggestion's own estimate, not by the
// larger cross-rescuer model jump (before: 74% -> 56% for a cover swap the coach called "about 2 pts").
// Usage: node web/test/risk_display.mjs [model.json] [fixture.json]   (fixture: outputs/web_parity_fixture.json, local only)
import { readFileSync, writeFileSync } from "node:fs";
import { createScorer } from "../pawpitch-score.mjs";
import { describe, appliedLine } from "../copy.mjs";

const root = new URL("../../", import.meta.url);
const model = JSON.parse(readFileSync(process.argv[2] || new URL("web/model/pawpitch-model.json", root), "utf8"));
const cases = JSON.parse(readFileSync(process.argv[3] || new URL("outputs/web_parity_fixture.json", root), "utf8"));
const S = createScorer(model);
const eps = 1e-9;
const fails = [];
const check = (ok, what) => { if (!ok) fails.push(what); };
const stat = { cases: 0, cover_cases: 0, fee_cases: 0, both_cases: 0, other_edit_cases: 0,
  max_model_jump_pp: 0, clamped_at_1pct: 0, max_shown_vs_promised_pp: 0, max_shown_vs_display_pts: 0 };

for (const [i, c] of cases.entries()) {
  stat.cases++;
  const embs = c.photo_embs.map((e) => Float64Array.from(e));
  const pet = { ...c.pet, Fee: c.pet.Fee > 0 ? c.pet.Fee : 150 }; // every case gets a fee so the fee lever is tested
  const origin = { fee: pet.Fee, cover: embs[0] || null };

  // 1. nothing changed: headline = plain model risk
  const a0 = S.assess(pet, embs, origin);
  const s0 = S.suggest(pet, embs);
  check(Math.abs(a0.risk - s0.risk) < eps && a0.applied.length === 0, `${i}: unchanged listing moved`);

  const cov = a0.suggestions.find((o) => o.key === "cover");
  const fee = a0.suggestions.find((o) => o.key === "fee");
  const reorder = (k) => [embs[k], ...embs.filter((_, j) => j !== k)];

  // 2. follow the cover suggestion (the app's button): drop = the suggestion's delta, inside its range
  if (cov) {
    stat.cover_cases++;
    const e2 = reorder(cov.to - 1);
    const a = S.assess(pet, e2, origin);
    const drop = 100 * (a0.risk - a.risk);
    if (a.risk === 0.01) stat.clamped_at_1pct++;
    stat.max_model_jump_pp = Math.max(stat.max_model_jump_pp, 100 * (a0.risk - a.model_risk));
    if (a.risk > 0.01) stat.max_shown_vs_promised_pp = Math.max(stat.max_shown_vs_promised_pp, Math.abs(drop - cov.delta_pp));
    check(Math.abs(drop - cov.delta_pp) < 1e-6 || a.risk === 0.01, `${i}: cover drop ${drop} vs promised ${cov.delta_pp}`);
    check(a.risk_range[0] <= a.risk + eps && a.risk <= a.risk_range[1] + eps, `${i}: cover risk outside its range`);
    check(!a.suggestions.some((o) => o.key === "cover"), `${i}: cover still suggested after applying it`);
    // what the screen says: rounded numbers must agree with the suggestion text (±1 pt rounding)
    const shownPts = Math.round(100 * a0.risk) - Math.round(100 * a.risk);
    const text = describe(cov).body.match(/About (\d+) pts/);
    if (text && a.risk > 0.01) stat.max_shown_vs_display_pts = Math.max(stat.max_shown_vs_display_pts, Math.abs(shownPts - Number(text[1])));
    check(appliedLine(a.start_risk, a.risk, a.risk_range, a.applied)?.includes("new cover photo"), `${i}: no applied line`);
  }
  // 3. waive the fee
  if (fee) {
    stat.fee_cases++;
    const a = S.assess({ ...pet, Fee: 0 }, embs, origin);
    check(Math.abs(100 * (a0.risk - a.risk) - fee.delta_pp) < 1e-6 || a.risk === 0.01, `${i}: fee drop vs promised`);
  }
  // 4. both: lands exactly on the "could drop to about X%" line promised before any change
  if (cov && fee) {
    stat.both_cases++;
    const a = S.assess({ ...pet, Fee: 0 }, reorder(cov.to - 1), origin);
    check(Math.abs(a.risk - a0.combined_risk) < 1e-6 || a.risk === 0.01, `${i}: both changes ${a.risk} vs combined ${a0.combined_risk}`);
  }
  // 5. an unrelated edit after the cover swap still moves the risk through the model (age +12 months)
  if (cov) {
    stat.other_edit_cases++;
    const older = { ...pet, Age: pet.Age + 12 };
    const a = S.assess(older, reorder(cov.to - 1), origin);
    const expect = S.risk(older, embs[0]) - cov.delta_pp / 100;
    check(Math.abs(a.risk - Math.min(Math.max(expect, 0.01), 0.99)) < 1e-6, `${i}: other edit not passed through`);
  }
  // 6. original cover removed -> no lever is claimed
  if (embs.length >= 2) {
    const a = S.assess(pet, embs.slice(1), origin);
    check(a.applied.length === 0 && Math.abs(a.risk - a.model_risk) < eps, `${i}: removed cover still treated as a lever`);
  }
}
const r = { ...stat, failures: fails.length, first_failures: fails.slice(0, 10), ok: fails.length === 0 };
writeFileSync(new URL("outputs/risk_display_check.json", root), JSON.stringify(r, null, 1));
console.log(JSON.stringify(r, null, 1));
process.exit(r.ok ? 0 : 1);
