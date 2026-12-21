// Synthetic check of the week-6 bandit: does the bot filter matter, and does partial pooling across risk bands help?
// All rates are made up (no real traffic yet); only the comparison between policies is meaningful.
//  - Each share has a true chance that at least one PERSON opens it (depends on arm and risk band).
//  - Link-preview bots fetch most shared links no matter which card was shared (PREVIEW_RATE).
//  - Unfiltered reward = any request (person or bot). Filtered reward = person who passed the view proof
//    (HUMAN_PASS of real people pass; STEALTH of shares get a fake "human" open from a bot that runs scripts).
//  - The posterior is refreshed in batches (hourly cron), BATCH shares at a time, like the Worker.
// Usage: node workers/fund/test/bandit_sim.mjs -> outputs/bandit_sim_week6.json
import fs from "node:fs";
import { chooseArm } from "../../../web/events.mjs";
import { posteriorFromCounts } from "../src/bandit.mjs";

const ARMS = ["A-s", "A-o", "B-s", "B-o"];
const key = (a) => `${a.layout}-${a.cover[0]}`;
const BANDS = { low: 0.3, mid: 0.4, high: 0.3 };                  // share of traffic
const BASE = { low: 0.40, mid: 0.30, high: 0.20 };               // open rate of the worst arm per band
const LIFT = { "A-s": 0.08, "B-s": 0.05, "A-o": 0.03, "B-o": 0.0 }; // same ranking in every band
const PREVIEW_RATE = 0.85, HUMAN_PASS = 0.9, STEALTH = 0.02, BATCH = 25;

function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

function run(T, policy, seed) {
  Math.random = rng(seed);
  const counts = {}; // band|arm -> {shares, opened}
  let post = null, trueOpens = 0, best = 0;
  for (let t = 0; t < T; t++) {
    if (t % BATCH === 0 && policy !== "uniform") {
      const rows = Object.entries(counts).map(([k, v]) => { const [risk_band, arm] = k.split("|"); return { risk_band, arm, ...v }; });
      post = posteriorFromCounts(rows, { priorStrength: policy.includes("pooled") ? 10 : 0 });
    }
    const u = Math.random();
    const band = u < BANDS.low ? "low" : u < BANDS.low + BANDS.mid ? "mid" : "high";
    const arm = key(policy === "uniform" ? chooseArm(null, band) : chooseArm(post, band));
    const human = Math.random() < BASE[band] + LIFT[arm];
    const bot = Math.random() < PREVIEW_RATE;
    trueOpens += human; best += arm === "A-s";
    const reward = policy.startsWith("unfiltered") ? (human || bot) : ((human && Math.random() < HUMAN_PASS) || Math.random() < STEALTH);
    const c = (counts[`${band}|${arm}`] ||= { shares: 0, opened: 0 });
    c.shares++; c.opened += reward ? 1 : 0;
  }
  return { trueOpens, bestShare: best / T };
}

const POLICIES = ["uniform", "unfiltered", "filtered_independent", "filtered_pooled"];
const oracle = (T) => Math.round(T * Object.entries(BANDS).reduce((s, [b, w]) => s + w * (BASE[b] + LIFT["A-s"]), 0));
const out = { assumptions: { BANDS, BASE, LIFT, PREVIEW_RATE, HUMAN_PASS, STEALTH, BATCH, reps: 200 }, results: {} };
for (const T of [300, 1000, 3000]) {
  const r = {};
  for (const p of POLICIES) {
    let o = 0, b = 0;
    for (let i = 0; i < 200; i++) { const x = run(T, p, 7000 + i); o += x.trueOpens / 200; b += x.bestShare / 200; }
    r[p] = { human_opens: Math.round(o), best_arm_share: +b.toFixed(2) };
  }
  for (const p of POLICIES) r[p].gain_vs_uniform_pct = +(100 * (r[p].human_opens / r.uniform.human_opens - 1)).toFixed(1);
  r.oracle_human_opens = oracle(T);
  out.results[T] = r;
}
fs.writeFileSync(new URL("../../../outputs/bandit_sim_week6.json", import.meta.url), JSON.stringify(out, null, 1));
console.log(JSON.stringify(out.results, null, 1));
