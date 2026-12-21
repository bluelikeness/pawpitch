// Week 8 storage soak: does deleting photos at retention actually keep the database from growing?
// Three "generations" of campaigns are created; between them every open campaign is aged past 90 days and the hourly
// job closes it. If SQLite reuses the freed pages, the database stays near one generation's size instead of tripling.
// Photos are random bytes behind a JPEG header (incompressible, like real JPEGs; no competition data).
// Usage: node workers/fund/test/retention_soak.mjs [campaigns per generation, default 60]  -> outputs/fund_retention_soak.json
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { start, stop, d1, BASE, SECRETS, DIR } from "./harness.mjs";

const ROOT = path.resolve(DIR, "../..");
const N = Number(process.argv[2]) || 60;
const ua = (i) => `Mozilla/5.0 (Linux; Android 13; SM-A${100 + (i % 900)}F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.${i}.0 Mobile Safari/537.36`;
const jpeg = (kb) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(kb * 1024 - 4)]);
const cidOf = (g, i) => `s${"abcdefgh"[g]}${String(i).padStart(5, "0").replace(/[01]/g, (d) => (d === "0" ? "z" : "y"))}x`.slice(0, 8);

async function dbSize() {
  const r = await (await fetch(`${BASE}/__meter/size`)).json();
  if (!Number.isFinite(r.bytes)) throw new Error(`no size: ${JSON.stringify(r)}`);
  return { mb: +(r.bytes / 1048576).toFixed(2), photo_rows: r.photos };
}

let seq = 0;
async function generation(g) {
  let photoBytes = 0;
  for (let i = 0; i < N; i++) {
    const two = i % 2 === 0; // half the campaigns keep two different photos (suggested != current), half one
    const f = new FormData();
    f.set("meta", JSON.stringify({ cid: cidOf(g, i), name: `Pet ${g}-${i}`, facts: "Cat · 1 yr", message: "Soak test.", goal_rm: 300, risk_band: "mid" }));
    const a = jpeg(100); f.set("photo_original", new Blob([a], { type: "image/jpeg" }), "o.jpg"); photoBytes += a.length;
    if (two) { const b = jpeg(100); f.set("photo_suggested", new Blob([b], { type: "image/jpeg" }), "s.jpg"); photoBytes += b.length; }
    const r = await fetch(`${BASE}/api/campaigns`, { method: "POST", body: f,
      headers: { origin: BASE, "x-creator-code": SECRETS.CREATOR_CODE, "user-agent": ua(seq++), accept: "text/html", "accept-language": "en" } });
    if (r.status !== 201) throw new Error(`create ${cidOf(g, i)}: ${r.status} ${await r.text()}`);
  }
  return +(photoBytes / 1048576).toFixed(2);
}

const h = await start();
const out = { campaigns_per_generation: N, steps: [] };
try {
  out.steps.push({ step: "empty", ...(await dbSize()) });
  for (let g = 0; g < 3; g++) {
    const mb = await generation(g);
    out.steps.push({ step: `generation ${g + 1} created`, photos_mb: mb, ...(await dbSize()) });
    d1(`UPDATE campaigns SET created_ts = created_ts - ${91 * 86400} WHERE status = 'open'`);
    const j = await (await fetch(`${BASE}/__meter/cron`)).json();
    out.steps.push({ step: `generation ${g + 1} closed by the hourly job`, ended: j.jobs.expire.ended, cron_reads: j.reads, cron_writes: j.writes, ...(await dbSize()) });
  }
  const left = d1("SELECT COUNT(*) n FROM photos")[0].n;
  const one = out.steps[1].mb - out.steps[0].mb, final = out.steps.at(-2).mb - out.steps[0].mb;
  out.photos_left = left;
  out.growth_ratio_after_3_generations = +(final / one).toFixed(2); // 1.0 = no growth beyond one generation; 3.0 = no reuse
  out.ok = left === 0 && out.growth_ratio_after_3_generations < 1.3;
  console.table(out.steps);
  console.log(`photos left: ${left}; database after 3 generations = ${out.growth_ratio_after_3_generations}x one generation -> ${out.ok ? "OK" : "FAIL"}`);
} catch (e) {
  out.error = String(e.stack || e); console.log(out.error);
} finally { stop(h); }
fs.writeFileSync(path.join(ROOT, "outputs/fund_retention_soak.json"), JSON.stringify(out, null, 1));
process.exit(out.ok ? 0 : 1);
