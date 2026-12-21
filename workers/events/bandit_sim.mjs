// Synthetic check of the bandit policy in web/events.mjs (chooseArm, Thompson sampling, Beta-Bernoulli).
// True open rates are made up (no real data yet); the question is only how fast the policy finds the best arm
// and how many opens it gains over uniform assignment. Usage: node workers/events/bandit_sim.mjs
import { chooseArm } from "../../web/events.mjs";
const TRUE = { "A|suggested": 0.30, "A|original": 0.25, "B|suggested": 0.27, "B|original": 0.22 };
const best = Math.max(...Object.values(TRUE));
function run(T, policy, seed) {
  let s = seed; Math.random = () => ((s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296);
  const post = { mid: {} }, pulls = {};
  let opens = 0;
  for (let t = 0; t < T; t++) {
    const a = policy === "thompson" ? chooseArm(post, "mid") : chooseArm(null, "mid");
    const k = `${a.layout}|${a.cover}`;
    const r = Math.random() < TRUE[k] ? 1 : 0;
    opens += r; pulls[k] = (pulls[k] || 0) + 1;
    const p = (post.mid[k] ||= { a: 1, b: 1 }); p.a += r; p.b += 1 - r;
  }
  return { opens, bestShare: (pulls["A|suggested"] || 0) / T };
}
const out = {};
for (const T of [200, 500, 1000, 3000]) {
  const reps = 200, acc = { uniform: [0, 0], thompson: [0, 0] };
  for (let i = 0; i < reps; i++) for (const pol of ["uniform", "thompson"]) {
    const r = run(T, pol, 1000 + i); acc[pol][0] += r.opens / reps; acc[pol][1] += r.bestShare / reps;
  }
  out[T] = { uniform_opens: Math.round(acc.uniform[0]), thompson_opens: Math.round(acc.thompson[0]), oracle_opens: Math.round(best * T),
    thompson_best_arm_share: +acc.thompson[1].toFixed(2), gain_vs_uniform_pct: +(100 * (acc.thompson[0] / acc.uniform[0] - 1)).toFixed(1) };
}
console.log(JSON.stringify(out, null, 1));
