// Week 7: which reward should the bandit learn from? Same reach model as the synthetic traffic test:
// a shared card is seen by 5-40 people, each opens it with p = base(band) + lift(arm), 90% of openers pass the view proof.
//   "any_open"  : week-6 reward, 1 if the share got >= 1 counted open
//   "capped_10" : week-7 reward, min(counted opens, 10) / 10 as a fractional Beta update
// Assumptions are made up; only the comparison matters. Usage: node workers/fund/test/bandit_reward_sim.mjs
import fs from "node:fs";
import { chooseArm } from "../../../web/events.mjs";
import { posteriorFromCounts } from "../src/bandit.mjs";

const BANDS = { low: 0.3, mid: 0.4, high: 0.3 }, BASE = { low: 0.35, mid: 0.25, high: 0.15 };
const LIFT = { "A-s": 0.06, "B-s": 0.04, "A-o": 0.02, "B-o": 0 }, PASS = 0.9, BATCH = 25, REPS = 200;
function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }
function run(T, policy, seed) {
  Math.random = rng(seed);
  const counts = {}; let post = null, opens = 0, best = 0;
  for (let t = 0; t < T; t++) {
    if (t % BATCH === 0 && policy !== "uniform")
      post = posteriorFromCounts(Object.entries(counts).map(([k, v]) => { const [risk_band, arm] = k.split("|"); return { risk_band, arm, ...v }; }));
    const u = Math.random(), band = u < 0.3 ? "low" : u < 0.7 ? "mid" : "high";
    const a = chooseArm(policy === "uniform" ? null : post, band), arm = `${a.layout}-${a.cover[0]}`;
    const reach = 5 + Math.floor(Math.random() * 36);
    let n = 0;
    for (let i = 0; i < reach; i++) if (Math.random() < BASE[band] + LIFT[arm]) { opens++; if (Math.random() < PASS) n++; }
    best += arm === "A-s";
    const r = policy === "any_open" ? (n > 0 ? 1 : 0) : Math.min(n, 10) / 10;
    const c = (counts[`${band}|${arm}`] ||= { shares: 0, opened: 0 }); c.shares++; c.opened += r;
  }
  return { opens, best: best / T };
}
const out = { assumptions: { BANDS, BASE, LIFT, reach: [5, 40], PASS, BATCH, REPS }, results: {} };
for (const T of [300, 1000, 3000]) {
  const r = {};
  for (const p of ["uniform", "any_open", "capped_10"]) {
    let o = 0, b = 0;
    for (let i = 0; i < REPS; i++) { const x = run(T, p, 9000 + i); o += x.opens / REPS; b += x.best / REPS; }
    r[p] = { people_opens: Math.round(o), best_arm_share: +b.toFixed(2) };
  }
  for (const p of ["any_open", "capped_10"]) r[p].gain_vs_uniform_pct = +(100 * (r[p].people_opens / r.uniform.people_opens - 1)).toFixed(1);
  out.results[T] = r;
}
fs.writeFileSync(new URL("../../../outputs/bandit_reward_sim_week7.json", import.meta.url), JSON.stringify(out, null, 1));
console.log(JSON.stringify(out.results));
