// Week 7 cost model. Inputs:
//   * per-request D1 rows read / written measured by the synthetic traffic test (outputs/traffic_week7.json)
//   * CPU time of the Worker's own code per request type, micro-benchmarked here in Node (same Web Crypto code)
//   * Cloudflare and Stripe list prices read on 2026-12-21 (sources in docs/week7-report.md)
// Usage: [WEEK=8] node workers/fund/test/cost_model.mjs -> outputs/cost_model_week<WEEK>.json
import fs from "node:fs";
import { classifyRequest, makeViewToken, checkViewProof, visitorKey } from "../src/bot.mjs";
import { verifyWebhook, signPayload, formEncode, checkoutParams } from "../src/stripe.mjs";
import { campaignPage } from "../src/page.mjs";

const T = JSON.parse(fs.readFileSync(new URL(`../../../outputs/traffic_week${process.env.WEEK || 7}.json`, import.meta.url), "utf8"));
const PRICE = { // USD
  workers_free_req_day: 100_000, workers_free_cpu_ms_per_req: 10,
  workers_paid_base: 5, workers_paid_req_incl: 10_000_000, workers_paid_req_per_m: 0.30, workers_paid_cpu_incl_ms: 30_000_000, workers_paid_cpu_per_m_ms: 0.02,
  d1_free_reads_day: 5_000_000, d1_free_writes_day: 100_000, d1_free_gb: 5,
  d1_paid_reads_incl: 25_000_000_000, d1_paid_reads_per_m: 0.001, d1_paid_writes_incl: 50_000_000, d1_paid_writes_per_m: 1.0, d1_paid_gb_incl: 5, d1_paid_gb_month: 0.75,
  stripe_my_card_pct: 0.03, stripe_my_card_fixed_rm: 1.0, stripe_my_grabpay_pct: 0.03, stripe_intl_card_extra_pct: 0.01,
};

// ---- 1. CPU micro-benchmark of the Worker's own work per request type (Node, this PC) ----
async function bench(fn, n = 2000) { for (let i = 0; i < 50; i++) await fn(); const t = performance.now(); for (let i = 0; i < n; i++) await fn(); return (performance.now() - t) / n; }
const H = { accept: "text/html", "accept-language": "en-MY" }, UA = "Mozilla/5.0 (Linux; Android 13; SM-A145F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const C = { cid: "abcd2345", name: "Milo", facts: "Dog · 2 yrs · Male · Selangor", message: "x".repeat(200), goal_rm: 500, status: "open", target: "https://www.petfinder.my/pet/1" };
const vt = await makeViewToken("s", "abcd2345", "A-s", Date.now() - 5000);
const raw = JSON.stringify({ id: "evt_1", type: "checkout.session.completed", data: { object: { id: "cs_test_1", amount_total: 2500 } } });
const ts = Math.floor(Date.now() / 1000), sig = await signPayload("whsec_x", ts, raw);
const cpu = {
  page: await bench(async () => { classifyRequest({ ua: UA, headers: H }); campaignPage({ c: C, arm: "A-s", origin: "https://x", vt: await makeViewToken("s", "abcd2345", "A-s"), raised: 100, donors: 3 }); }),
  view_proof: await bench(async () => { classifyRequest({ ua: UA, headers: H }); await checkViewProof("s", { cid: "abcd2345", arm: "A-s", vt, visible_ms: 2000 }); await visitorKey("s", "1.2.3.4", UA); }),
  checkout: await bench(async () => { classifyRequest({ ua: UA, headers: H }); await checkViewProof("s", { cid: "abcd2345", arm: "A-s", vt, visible_ms: 2000 }); await visitorKey("s", "1.2.3.4", UA); formEncode(checkoutParams({ cid: "abcd2345", arm: "A-s", amount: 25, petName: "Milo", origin: "https://x" })); }),
  webhook: await bench(async () => { await verifyWebhook("whsec_x", `t=${ts},v1=${sig}`, raw, ts); JSON.parse(raw); }),
};
// JSON/SQL plumbing, routing and D1 round-trip bookkeeping are not in the micro-benchmark; budget a flat 1 ms on top,
// and 3 ms for campaign creation (multipart parse of two ~300 KB JPEGs).
const CPU_MS = { page: cpu.page + 1, view_proof: cpu.view_proof + 1, checkout: cpu.checkout + 1, webhook: cpu.webhook + 1, image: 1, small: 1, create: 4 };

// ---- 2. per-campaign usage from the synthetic traffic (one shared card, reach 5-40 people) ----
const P = T.per_request, NC = T.n_campaigns;
const KIND = { // traffic kind -> [cpu class, worker request?]
  create_campaign: ["create", true], coach_events: ["small", true], page_person: ["page", true], page_person_revisit: ["page", true],
  page_preview_bot: ["page", true], page_crawler: ["page", true], page_stealth_bot: ["page", true], image: ["image", true], image_preview_bot: ["image", true],
  view_proof: ["view_proof", true], checkout: ["checkout", true], stripe_webhook: ["webhook", true], page_after_payment: ["small", true],
  asset_css: [null, false], asset_js: [null, false], asset_favicon: [null, false], cron: [null, false],
};
const per = { worker_req: 0, static_req: 0, reads: 0, writes: 0, cpu_ms: 0 };
for (const [k, u] of Object.entries(P)) {
  const [cls, worker] = KIND[k] || ["small", true];
  if (k === "cron") continue;
  if (!worker) { per.static_req += u.n / NC; continue; }
  per.worker_req += u.n / NC; per.reads += (u.reads_per_req * u.n) / NC; per.writes += (u.writes_per_req * u.n) / NC; per.cpu_ms += (CPU_MS[cls] * u.n) / NC;
}
// coach page itself (static, free) and its /arms fetch + 2-3 event beacons are in coach_events; add /arms (1 read per arm row)
per.worker_req += 1; per.reads += 12; per.cpu_ms += 1;
const CRON = { reads_per_hour: T.cron_usage_next_hour.reads, writes_per_hour: T.cron_usage_next_hour.writes };
// storage per campaign: JPEGs (browser re-encodes to <= 380 KB at 1080 px; assume 150 KB each; 2 photos when the
// suggested cover differs, 1 when it is the same) + rows (~120 B each)
const ROWS_KB = (T.storage.events + T.storage.hits + T.storage.donations + T.storage.campaigns) / NC * 0.12;
let STORE_KB = 2 * 150 + ROWS_KB;
const donationsPerCampaign = T.truth.paid / NC, rmPerCampaign = T.truth.paid_rm / NC;

function month(campaigns, { reach = 1, retentionMonths = 12, photoKb = 300 } = {}) {
  STORE_KB = photoKb + ROWS_KB;
  // reach scales everything after creation (visitors, bots, donations); creation and coach events do not scale
  const fixed = { req: 2 + 1, reads: P.create_campaign.reads_per_req + P.coach_events.reads_per_req + 12, writes: P.create_campaign.writes_per_req + P.coach_events.writes_per_req, cpu: CPU_MS.create + 2 };
  const v = (x, f) => campaigns * (f + (x - f) * reach);
  const req = v(per.worker_req, fixed.req), reads = v(per.reads, fixed.reads) + 720 * CRON.reads_per_hour, writes = v(per.writes, fixed.writes) + 720 * CRON.writes_per_hour;
  const cpu = v(per.cpu_ms, fixed.cpu), gb = (campaigns * retentionMonths * STORE_KB) / 1024 / 1024;
  const day = { req: req / 30, reads: reads / 30, writes: writes / 30 };
  const free_ok = { requests: day.req <= PRICE.workers_free_req_day, d1_reads: day.reads <= PRICE.d1_free_reads_day, d1_writes: day.writes <= PRICE.d1_free_writes_day, storage: gb <= PRICE.d1_free_gb };
  const paid = PRICE.workers_paid_base
    + Math.max(0, req - PRICE.workers_paid_req_incl) / 1e6 * PRICE.workers_paid_req_per_m
    + Math.max(0, cpu - PRICE.workers_paid_cpu_incl_ms) / 1e6 * PRICE.workers_paid_cpu_per_m_ms
    + Math.max(0, reads - PRICE.d1_paid_reads_incl) / 1e6 * PRICE.d1_paid_reads_per_m
    + Math.max(0, writes - PRICE.d1_paid_writes_incl) / 1e6 * PRICE.d1_paid_writes_per_m
    + Math.max(0, gb - PRICE.d1_paid_gb_incl) * PRICE.d1_paid_gb_month;
  const free = Object.values(free_ok).every(Boolean);
  return { campaigns, reach, worker_requests: Math.round(req), d1_reads: Math.round(reads), d1_writes: Math.round(writes), cpu_ms: Math.round(cpu),
    storage_gb_after_retention: +gb.toFixed(2), per_day: Object.fromEntries(Object.entries(day).map(([k, x]) => [k, Math.round(x)])), free_plan_fits: free, free_limits: free_ok,
    monthly_usd: free ? 0 : +paid.toFixed(2), paid_plan_usd_if_used: +paid.toFixed(2), usd_per_1000_campaigns: free ? 0 : +((paid / campaigns) * 1000).toFixed(2) };
}

const stripeFee = (rm, method = "card") => method === "grabpay" ? rm * PRICE.stripe_my_grabpay_pct : rm * PRICE.stripe_my_card_pct + PRICE.stripe_my_card_fixed_rm;
const out = {
  prices: PRICE,
  cpu_ms_measured_node: Object.fromEntries(Object.entries(cpu).map(([k, x]) => [k, +x.toFixed(3)])), cpu_ms_budgeted: Object.fromEntries(Object.entries(CPU_MS).map(([k, x]) => [k, +x.toFixed(2)])),
  per_campaign: { worker_requests: +per.worker_req.toFixed(1), static_requests_free: +per.static_req.toFixed(1), d1_reads: +per.reads.toFixed(1), d1_writes: +per.writes.toFixed(1),
    cpu_ms: +per.cpu_ms.toFixed(1), storage_kb: +STORE_KB.toFixed(0), donations: +donationsPerCampaign.toFixed(3), donated_rm: +rmPerCampaign.toFixed(2) },
  cron_steady: CRON,
  scenarios: [1_000, 10_000, 30_000, 100_000, 1_000_000].map((n) => month(n)),
  viral_10x_reach: [1_000, 10_000, 100_000].map((n) => month(n, { reach: 10 })),
  // photos kept 3 months (page closes) and 1.5 photos x 100 KB on average (dedupe + 800 px): storage options
  storage_options: [
    { label: "12 months, 2 x 150 KB (week 7)", r: { retentionMonths: 12, photoKb: 300 } },
    { label: "3 months, 2 x 150 KB", r: { retentionMonths: 3, photoKb: 300 } },
    { label: "3 months, 1.5 x 100 KB (week 8 policy: 90-day retention, 800 px <= 100 KB, dedupe)", r: { retentionMonths: 3, photoKb: 150 } },
  ].map(({ label, r }) => {
    let lo = 1, hi = 10_000_000; while (hi - lo > 1) { const m = Math.floor((lo + hi) / 2); if (month(m, r).free_plan_fits) lo = m; else hi = m; }
    return { label, free_plan_max_campaigns_per_month: lo, usd_at_100k: month(100_000, r).monthly_usd, usd_at_10k: month(10_000, r).monthly_usd };
  }),
  free_plan_max_campaigns_per_month: (() => { let lo = 1, hi = 10_000_000; while (hi - lo > 1) { const m = Math.floor((lo + hi) / 2); if (month(m).free_plan_fits) lo = m; else hi = m; } return lo; })(),
  stripe_fee_share: Object.fromEntries([5, 10, 25, 50, 100].map((rm) => [`RM${rm}`, { card_pct: +(100 * stripeFee(rm) / rm).toFixed(1), grabpay_pct: +(100 * stripeFee(rm, "grabpay") / rm).toFixed(1) }])),
};
fs.writeFileSync(new URL(`../../../outputs/cost_model_week${process.env.WEEK || 7}.json`, import.meta.url), JSON.stringify(out, null, 1));
console.log(JSON.stringify({ ...out, prices: undefined }, null, 1));
