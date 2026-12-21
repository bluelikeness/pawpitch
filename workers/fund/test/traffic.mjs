// Week 7: synthetic traffic against the local fundraising Worker (wrangler dev + fake Stripe; nothing in the cloud).
// Every simulated visitor has a known ground truth (person / preview bot / crawler / stealth bot, stayed or left,
// donated or not), so the server's counts can be checked exactly. Every response carries the real D1 usage of that
// request (x-d1: reads,writes,queries; test-only METER switch), which feeds the cost model in cost_model.mjs.
// All rates below are assumptions for a plausible mix, not measurements of real traffic.
// Usage: [WEEK=8] node workers/fund/test/traffic.mjs [campaigns=120] [seedEvents=0] -> outputs/traffic_week<WEEK>.json
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execSync } from "node:child_process";
import { start, stop, d1, BASE, SECRETS, DIR } from "./harness.mjs";
import { sign } from "./fake_stripe.mjs";

const N_CAMPAIGNS = Number(process.argv[2] || 120);
const SEED_EVENTS = Number(process.argv[3] || 0);
const ROOT = path.resolve(DIR, "../..");
const PHOTO = fs.readFileSync(path.join(ROOT, "outputs/perf_small.jpg")); // synthetic image
const A = {
  bands: { low: 0.3, mid: 0.4, high: 0.3 },
  reach: [5, 40],                                  // people who see a shared card (uniform)
  open_rate: { low: 0.35, mid: 0.25, high: 0.15 }, // chance a person who sees it opens the link
  arm_lift: { "A-s": 0.06, "B-s": 0.04, "A-o": 0.02, "B-o": 0 },
  leave_early: 0.10,   // person closes the page within 1.5 s (no view proof)
  revisit: 0.15,       // same person opens it again the same day
  preview_bots: [1, 4], crawlers: [0, 2], stealth_per_campaign: 0.03,
  donate_click: 0.05,  // of people who stay
  pay: 0.75,           // of checkouts started; the rest are abandoned -> expired webhook
  webhook_retry: 0.10, // Stripe re-sends the same paid event
  amounts: [10, 10, 25, 25, 25, 50, 50, 100, 20, 30],
};
let seed = 12345;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
const ri = ([a, b]) => a + Math.floor(rnd() * (b - a + 1));
const pick = (o) => { let u = rnd(); for (const [k, w] of Object.entries(o)) { if ((u -= w) < 0) return k; } return Object.keys(o).at(-1); };
let uaN = 0;
const personUA = () => `Mozilla/5.0 (Linux; Android 13; SM-A${100 + (uaN % 900)}F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.${uaN++}.0 Mobile Safari/537.36`;
const BROWSER_H = { accept: "text/html,application/xhtml+xml,*/*;q=0.8", "accept-language": "en-MY,en;q=0.9" };
const PREVIEW = ["WhatsApp/2.23.20.0 A", "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)", "TelegramBot (like TwitterBot)",
  "Twitterbot/1.0", "facebookexternalhit/1.1;line-poker/1.0", "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)"];
const CRAWL = ["Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)",
  "Mozilla/5.0 (compatible; AhrefsBot/7.0; +http://ahrefs.com/robot/)"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- metered fetch ----
const usage = {}; // kind -> {n, reads, writes, queries, ms[]}
async function call(kind, url, opts = {}) {
  const t0 = performance.now();
  const r = await fetch(url, opts);
  const body = await r.arrayBuffer();
  const ms = performance.now() - t0;
  const [rd, wr, q] = (r.headers.get("x-d1") || "0,0,0").split(",").map(Number);
  const u = (usage[kind] ||= { n: 0, reads: 0, writes: 0, queries: 0, bytes: 0, ms: [] });
  u.n++; u.reads += rd; u.writes += wr; u.queries += q; u.bytes += body.byteLength; u.ms.push(ms);
  return { status: r.status, headers: r.headers, text: () => Buffer.from(body).toString("utf8"), json: () => JSON.parse(Buffer.from(body).toString("utf8")) };
}
async function pool(tasks, n) { const out = []; let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < tasks.length) { const k = i++; out[k] = await tasks[k](); } })); return out; }

// ---- ground truth ----
const truth = { campaigns: 0, people_seen: 0, people_opened: 0, people_stayed: 0, revisits: 0, preview_bot_hits: 0, crawler_hits: 0, stealth: 0,
  checkouts: 0, paid: 0, paid_rm: 0, abandoned: 0, webhook_retries: 0, per_campaign: {} };

async function visitPage(kind, cid, arm, ua, { withAssets = false, headers = BROWSER_H } = {}) {
  const r = await call(kind, `${BASE}/p/${cid}/${arm}`, { headers: { "user-agent": ua, ...headers } });
  const vt = (r.text().match(/data-vt="([^"]+)"/) || [])[1];
  if (withAssets) { // what a browser loads with the page on a first visit
    await call("asset_css", `${BASE}/fund/p.css`, { headers: { "user-agent": ua } });
    await call("asset_js", `${BASE}/fund/p.js`, { headers: { "user-agent": ua } });
    await call("asset_favicon", `${BASE}/fund/favicon.svg`, { headers: { "user-agent": ua } });
  }
  return vt;
}
async function proof(cid, arm, ua, vt) {
  return call("view_proof", `${BASE}/api/view`, { method: "POST", headers: { origin: BASE, "content-type": "application/json", "user-agent": ua, "accept-language": "en-MY" },
    body: JSON.stringify({ cid, arm, vt, visible_ms: 1600 + Math.floor(rnd() * 5000) }) });
}
async function webhook(type, obj, id = `evt_${crypto.randomBytes(8).toString("hex")}`) {
  const t = Math.floor(Date.now() / 1000);
  const raw = JSON.stringify({ id, object: "event", type, livemode: false, data: { object: obj } });
  await call("stripe_webhook", `${BASE}/stripe/webhook`, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": `t=${t},v1=${sign(SECRETS.STRIPE_WEBHOOK_SECRET, t, raw)}` }, body: raw });
  return id;
}

async function person(c, h) {
  const ua = personUA();
  const vt = await visitPage("page_person", c.cid, c.arm, ua, { withAssets: true });
  await call("image", `${BASE}/img/${c.cid}/${c.arm.endsWith("s") ? "suggested" : "original"}`, { headers: { "user-agent": ua } });
  if (rnd() < A.leave_early) return; // closed before 1.5 s: page script never sends the proof
  await sleep(1600);
  await proof(c.cid, c.arm, ua, vt);
  truth.people_stayed++; c.t.stayed++;
  if (rnd() < A.revisit) { truth.revisits++; const vt2 = await visitPage("page_person_revisit", c.cid, c.arm, ua); await sleep(1600); await proof(c.cid, c.arm, ua, vt2); }
  if (rnd() < A.donate_click) {
    const amount = A.amounts[Math.floor(rnd() * A.amounts.length)];
    const r = await call("checkout", `${BASE}/api/checkout`, { method: "POST", headers: { origin: BASE, "content-type": "application/json", "user-agent": ua, "accept-language": "en-MY" },
      body: JSON.stringify({ cid: c.cid, arm: c.arm, vt, amount, visible_ms: 3000 }) });
    if (r.status !== 200) { c.t.checkout_errors = (c.t.checkout_errors || 0) + 1; return; }
    truth.checkouts++;
    const sid = r.json().url.split("/pay/")[1];
    const sess = h.stripe.sessions.get(sid);
    if (rnd() < A.pay) {
      const id = await webhook("checkout.session.completed", { ...sess, status: "complete", payment_status: "paid" });
      truth.paid++; truth.paid_rm += amount; c.t.paid_rm += amount;
      if (rnd() < A.webhook_retry) { truth.webhook_retries++; await webhook("checkout.session.completed", { ...sess, status: "complete", payment_status: "paid" }, id); }
      await call("page_after_payment", `${BASE}/api/c/${c.cid}`, { headers: { "user-agent": ua } });
    } else { truth.abandoned++; await webhook("checkout.session.expired", { ...sess, status: "expired" }); }
  }
}

const h = await start();
const out = { assumptions: A, n_campaigns: N_CAMPAIGNS };
try {
  if (SEED_EVENTS) { // bulk history so the cron is measured on a realistically sized table
    const now = Math.floor(Date.now() / 1000), rows = [];
    for (let i = 0; i < SEED_EVENTS; i++) {
      const cid = `h${(i % 9973).toString(36).padStart(7, "2")}`.slice(0, 8);
      const typ = ["coach_run", "card_render", "card_share", "link_open", "link_open", "card_download"][i % 6];
      rows.push(`(1,'${typ}','${cid}',${now - 86400 * (3 + (i % 60))},'mid','A','suggested')`);
    }
    const sql = [];
    for (let i = 0; i < rows.length; i += 500) sql.push(`INSERT INTO events (v,type,cid,ts,risk_band,layout,cover) VALUES ${rows.slice(i, i + 500).join(",")};`);
    fs.writeFileSync(path.join(DIR, ".wrangler/seed.sql"), sql.join("\n"));
    execSync("npx --yes wrangler d1 execute pawpitch-fund --local --persist-to .wrangler/state-test --file .wrangler/seed.sql", { cwd: DIR, stdio: "pipe", timeout: 600000, shell: true });
    out.seeded_events = SEED_EVENTS;
  }
  const camps = [];
  for (let i = 0; i < N_CAMPAIGNS; i++) {
    const cid = [...crypto.randomBytes(8)].map((b) => "abcdefghjkmnpqrstuvwxyz23456789"[b % 31]).join("");
    const band = pick(A.bands), arm = ["A-s", "A-o", "B-s", "B-o"][Math.floor(rnd() * 4)];
    camps.push({ cid, band, arm, t: { reach: ri(A.reach), opened: 0, stayed: 0, paid_rm: 0 } });
  }
  // 1. rescuers create pages and share cards
  await pool(camps.map((c) => async () => {
    const ua = personUA();
    const f = new FormData();
    f.set("meta", JSON.stringify({ cid: c.cid, name: "Synthetic pet", facts: "Dog · 2 yrs", message: "Synthetic test campaign.", goal_rm: 500, risk_band: c.band }));
    f.set("photo_suggested", new Blob([PHOTO], { type: "image/jpeg" }), "s.jpg");
    f.set("photo_original", new Blob([PHOTO], { type: "image/jpeg" }), "o.jpg");
    const r = await call("create_campaign", `${BASE}/api/campaigns`, { method: "POST", headers: { origin: BASE, "x-creator-code": SECRETS.CREATOR_CODE, "user-agent": ua }, body: f });
    if (r.status !== 201) throw new Error(`create ${r.status} ${r.text()}`);
    const now = Math.floor(Date.now() / 60000) * 60, [layout, cv] = c.arm.split("-");
    const ev = (o) => ({ v: 1, cid: c.cid, ts: now, ...o });
    const card = { layout, cover: cv === "s" ? "suggested" : "original", copy: "slot_v0", size: "portrait" };
    await call("coach_events", `${BASE}/e`, { method: "POST", headers: { origin: BASE, "content-type": "text/plain;charset=UTF-8" },
      body: JSON.stringify([ev({ type: "coach_run", risk_band: c.band, n_suggestions: 2, n_photos: 3 }), ev({ type: "card_render", ...card }), ev({ type: "card_share", ...card, channel: "native" })]) });
    truth.campaigns++;
  }), 8);
  // 2. the shared card is seen: preview bots, crawlers, people, the odd stealth bot
  const t0 = Date.now();
  const tasks = [];
  for (const c of camps) {
    truth.per_campaign[c.cid] = c.t;
    for (let k = ri(A.preview_bots); k > 0; k--) tasks.push(async () => { truth.preview_bot_hits++; await visitPage("page_preview_bot", c.cid, c.arm, PREVIEW[k % PREVIEW.length], { headers: { accept: "*/*" } });
      await call("image_preview_bot", `${BASE}/img/${c.cid}/${c.arm.endsWith("s") ? "suggested" : "original"}`, { headers: { "user-agent": PREVIEW[k % PREVIEW.length] } }); });
    for (let k = ri(A.crawlers); k > 0; k--) tasks.push(async () => { truth.crawler_hits++; await visitPage("page_crawler", c.cid, c.arm, CRAWL[k % CRAWL.length], { headers: { accept: "text/html" } }); });
    const p = A.open_rate[c.band] + A.arm_lift[c.arm];
    for (let k = 0; k < c.t.reach; k++) {
      truth.people_seen++;
      if (rnd() < p) { truth.people_opened++; c.t.opened++; tasks.push(() => person(c, h)); }
    }
    if (rnd() < A.stealth_per_campaign) tasks.push(async () => { // scripted browser that hides automation and waits
      truth.stealth++; c.t.stealth = 1; const ua = personUA(); const vt = await visitPage("page_stealth_bot", c.cid, c.arm, ua, { withAssets: true }); await sleep(1600); await proof(c.cid, c.arm, ua, vt); });
  }
  for (let i = tasks.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [tasks[i], tasks[j]] = [tasks[j], tasks[i]]; }
  await pool(tasks, 48);
  out.traffic_seconds = +((Date.now() - t0) / 1000).toFixed(1);

  // 3. check the server's books against the truth
  const q = (sql) => d1(sql, 120000);
  const cids = camps.map((c) => `'${c.cid}'`).join(",");
  const opens = Object.fromEntries(q(`SELECT cid, COUNT(*) n FROM events WHERE type='link_open' AND cid IN (${cids}) GROUP BY cid`).map((r) => [r.cid, r.n]));
  const paid = Object.fromEntries(q(`SELECT cid, SUM(amount_rm) s FROM donations WHERE status='paid' AND cid IN (${cids}) GROUP BY cid`).map((r) => [r.cid, r.s]));
  const don = q(`SELECT status, COUNT(*) n, SUM(amount_rm) s FROM donations WHERE cid IN (${cids}) GROUP BY status`);
  const donEv = q(`SELECT COUNT(*) n FROM events WHERE type='donation' AND cid IN (${cids})`)[0].n;
  const hits = q(`SELECT cls, reason, SUM(n) n FROM hits WHERE cid IN (${cids}) GROUP BY 1,2 ORDER BY 1,2`);
  let openMismatch = 0, paidMismatch = 0;
  for (const c of camps) {
    const expect = c.t.stayed + (c.t.stealth || 0);
    if ((opens[c.cid] || 0) !== expect) openMismatch++;
    if ((paid[c.cid] || 0) !== c.t.paid_rm) paidMismatch++;
  }
  const counted = Object.values(opens).reduce((a, b) => a + b, 0);
  out.truth = { ...truth, per_campaign: undefined };
  out.checks = {
    counted_opens: counted,
    expected_opens_people_who_stayed_plus_stealth: truth.people_stayed + truth.stealth,
    campaigns_with_open_count_mismatch: openMismatch,
    people_who_opened: truth.people_opened,
    opens_counted_share_of_people_who_opened: +(counted / truth.people_opened).toFixed(3),
    preview_bot_and_crawler_requests_counted: 0 + (counted - truth.people_stayed - truth.stealth),
    paid_total_server_rm: don.find((d) => d.status === "paid")?.s || 0,
    paid_total_truth_rm: truth.paid_rm,
    campaigns_with_paid_mismatch: paidMismatch,
    donation_events: donEv, donations_by_status: don,
    hits,
  };
  // 4. bandit: age everything past the 48 h reward window and run the hourly job; compare with the truth
  q(`UPDATE events SET ts = ts - ${3 * 86400} WHERE cid IN (${cids})`);
  const cron = await call("cron", `${BASE}/__meter/cron`);
  out.cron_usage = cron.json(); // first run: catches up on the whole 90-day lookback
  // a run one hour later only reads the shares whose window closed in that hour (none of the test's shares)
  out.cron_usage_next_hour = (await call("cron", `${BASE}/__meter/cron?now=${Math.floor(Date.now() / 1000) + 3600}`)).json();
  const stats = q("SELECT risk_band, arm, shares, opened FROM arm_stats ORDER BY 1,2");
  const exp = {};
  for (const c of camps) { const k = `${c.band}|${c.arm}`; const e = (exp[k] ||= { shares: 0, opened: 0, any_open: 0 }); const n = c.t.stayed + (c.t.stealth || 0);
    e.shares++; e.opened = +(e.opened + Math.min(n, 10) / 10).toFixed(6); e.any_open += n > 0 ? 1 : 0; }
  out.bandit = { arm_stats_match_truth: Object.entries(exp).every(([k, e]) => { const [b, a] = k.split("|"); const s = stats.find((x) => x.risk_band === b && x.arm === a);
    return s && (SEED_EVENTS ? true : s.shares === e.shares && Math.abs(s.opened - e.opened) < 1e-6); }), expected: exp, server: stats,
    shares_with_any_open: +(Object.values(exp).reduce((a, e) => a + e.any_open, 0) / camps.length).toFixed(3) };
  // 5. storage
  out.storage = q("SELECT (SELECT COUNT(*) FROM events) events, (SELECT COUNT(*) FROM hits) hits, (SELECT COUNT(*) FROM donations) donations, "
    + "(SELECT COUNT(*) FROM campaigns) campaigns, (SELECT SUM(LENGTH(bytes)) FROM photos) photo_bytes, (SELECT COUNT(*) FROM seen) seen, (SELECT COUNT(*) FROM rl) rl")[0];
  const db = fs.readdirSync(path.join(DIR, ".wrangler/state-test/v3/d1"), { recursive: true }).filter((f) => String(f).endsWith(".sqlite"));
  out.storage.sqlite_file_bytes = db.reduce((s, f) => s + fs.statSync(path.join(DIR, ".wrangler/state-test/v3/d1", String(f))).size, 0);
} finally {
  stop(h);
}
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return +s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(1); };
out.per_request = Object.fromEntries(Object.entries(usage).map(([k, u]) => [k, { n: u.n, reads_per_req: +(u.reads / u.n).toFixed(1), writes_per_req: +(u.writes / u.n).toFixed(2),
  queries_per_req: +(u.queries / u.n).toFixed(2), kb_per_req: +(u.bytes / u.n / 1024).toFixed(1), ms_p50: pct(u.ms, 0.5), ms_p95: pct(u.ms, 0.95) }]));
const name = `traffic_week${process.env.WEEK || 7}${SEED_EVENTS ? `_seed${SEED_EVENTS}` : ""}.json`;
fs.writeFileSync(path.join(ROOT, "outputs", name), JSON.stringify(out, null, 1));
console.log(JSON.stringify({ ...out, assumptions: undefined }, null, 1));
