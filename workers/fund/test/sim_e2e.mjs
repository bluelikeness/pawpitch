// Simulated-payment mode (PAYMENTS_MODE=simulated, the public deployment: no Stripe account) against the local simulator.
// Usage: node workers/fund/test/sim_e2e.mjs   -> outputs/fund_sim_e2e.json. Nothing touches the cloud; no Stripe key is set.
import fs from "node:fs";
import path from "node:path";
import { start, stop, d1, BASE, SECRETS, DIR } from "./harness.mjs";

const ROOT = path.resolve(DIR, "../..");
const PHOTO = fs.readFileSync(path.join(ROOT, "outputs/perf_small.jpg")); // synthetic image
const BROWSER = { "user-agent": "Mozilla/5.0 (Linux; Android 13; SM-A145F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  accept: "text/html,application/xhtml+xml,*/*;q=0.8", "accept-language": "en-MY,en;q=0.9" };
const results = [];
const check = (name, ok, got) => { results.push({ name, ok: Boolean(ok), got }); console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : ` -> ${JSON.stringify(got)}`}`); };
const CID = "pawsim23";
const post = (p, body, h = {}) => fetch(BASE + p, { method: "POST", headers: { origin: BASE, ...BROWSER, ...h }, body, redirect: "manual" });
const postJson = (p, o, h = {}) => post(p, JSON.stringify(o), { "content-type": "application/json", ...h });
const form = (o) => post(o.path, new URLSearchParams({ action: o.action }).toString(), { "content-type": "application/x-www-form-urlencoded", ...(o.h || {}) });

const h = await start({ extra: { PAYMENTS_MODE: "simulated", STRIPE_SECRET_KEY: "", STRIPE_API_BASE: "http://127.0.0.1:9" } });
try {
  const health = await (await fetch(`${BASE}/api/health`)).json();
  check("health says payments are simulated and events are on", health.ok && health.payments === "simulated" && health.events === true, health);
  const f = new FormData();
  f.set("meta", JSON.stringify({ cid: CID, name: "Bella", facts: "Cat · 2 yrs", message: "Meet Bella.", goal_rm: 200, risk_band: "mid" }));
  f.set("photo_suggested", new Blob([PHOTO], { type: "image/jpeg" }), "s.jpg");
  check("create campaign", (await post("/api/campaigns", f, { "x-creator-code": SECRETS.CREATOR_CODE })).status === 201);
  const pg = await fetch(`${BASE}/p/${CID}/A-s`, { headers: BROWSER });
  const html = await pg.text();
  const vt = (html.match(/data-vt="([^"]+)"/) || [])[1];
  check("campaign page says donations are simulated and links the privacy notice",
    pg.status === 200 && html.includes("simulated test payments") && html.includes('href="/privacy.html"'));

  const co = await postJson("/api/checkout", { cid: CID, arm: "A-s", vt, amount: 25, visible_ms: 3000 });
  const cb = await co.json();
  check("checkout opens a test payment screen on this site (no Stripe call)", co.status === 200 && new RegExp(`^${BASE}/sim/checkout/cs_sim_[0-9a-f]{24}$`).test(cb.url), cb);
  const simPath = new URL(cb.url).pathname, id = simPath.split("/").pop();
  const scr = await fetch(BASE + simPath, { headers: BROWSER });
  const scrHtml = await scr.text();
  check("test payment screen: labelled, amount shown, form posts to itself",
    scr.status === 200 && scrHtml.includes("TEST PAYMENT SCREEN") && scrHtml.includes("Pay RM 25 (simulated)")
    && (scr.headers.get("content-security-policy") || "").includes("form-action 'self'"));
  check("pay from another site -> 403", (await form({ path: simPath, action: "pay", h: { origin: "https://evil.example" } })).status === 403);
  check("pay with Origin: null from a cross-site page -> 403", (await form({ path: simPath, action: "pay", h: { origin: "null", "sec-fetch-site": "cross-site" } })).status === 403);
  check("payment screen sends Referrer-Policy same-origin (so Chrome sends a real Origin)", scr.headers.get("referrer-policy") === "same-origin");
  check("unknown session -> 404", (await fetch(`${BASE}/sim/checkout/cs_sim_${"0".repeat(24)}`, { headers: BROWSER })).status === 404);
  // what Chrome actually sends from a no-referrer page: Origin null + Sec-Fetch-Site same-origin
  const pay = await form({ path: simPath, action: "pay", h: { origin: "null", "sec-fetch-site": "same-origin" } });
  check("pay -> 303 back to the page with paid=1", pay.status === 303 && pay.headers.get("location") === `${BASE}/p/${CID}/A-s?paid=1&s=${id}`,
    { status: pay.status, loc: pay.headers.get("location") });
  const t1 = await (await fetch(`${BASE}/api/c/${CID}`)).json();
  check("total updated at once (RM 25, 1 donor)", t1.raised_rm === 25 && t1.donors === 1, t1);
  const again = await form({ path: simPath, action: "pay" });
  const t2 = await (await fetch(`${BASE}/api/c/${CID}`)).json();
  check("paying the same screen twice counts once", again.status === 410 && t2.raised_rm === 25 && t2.donors === 1, { s: again.status, t2 });

  const co2 = await (await postJson("/api/checkout", { cid: CID, arm: "A-s", vt, amount: 10, visible_ms: 3000 })).json();
  const cancel = await form({ path: new URL(co2.url).pathname, action: "cancel" });
  const t3 = await (await fetch(`${BASE}/api/c/${CID}`)).json();
  check("cancel -> back with cancelled=1, nothing added", cancel.status === 303 && cancel.headers.get("location").endsWith("?cancelled=1") && t3.raised_rm === 25, t3);

  const sid3 = (await (await postJson("/api/checkout", { cid: CID, arm: "A-s", vt, amount: 50, visible_ms: 3000 })).json()).url.split("/").pop();
  d1(`UPDATE donations SET created_ts = created_ts - 7200 WHERE session_id = '${sid3}'`);
  check("a screen older than an hour has expired", (await form({ path: `/sim/checkout/${sid3}`, action: "pay" })).status === 410);

  const ev = d1(`SELECT type, layout, cover, amount_bucket FROM events WHERE cid = '${CID}' AND type IN ('donate_click','donation') ORDER BY type`);
  check("events: 3 donate clicks, 1 donation (A-s)", ev.filter((e) => e.type === "donate_click").length === 3
    && ev.filter((e) => e.type === "donation").length === 1 && ev.find((e) => e.type === "donation").layout === "A", ev);
  const forged = await fetch(`${BASE}/stripe/webhook`, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": "t=1,v1=00" },
    body: JSON.stringify({ id: "evt_x", type: "checkout.session.completed", data: { object: { id: "cs_sim_x" } } }) });
  check("a forged payment confirmation is refused", forged.status === 400);
  const home = await fetch(`${BASE}/`, { headers: BROWSER });
  const homeHtml = await home.text();
  check("coach page: backend mark + collection notice + privacy link", homeHtml.includes('data-backend="1"') && homeHtml.includes('id="collectNote"') && homeHtml.includes("privacy.html"));
  for (const p of ["/privacy.html", "/delete.html", "/fund/delete.js"]) check(`${p} is served`, (await fetch(BASE + p)).status === 200);
  const tok = (await (await post("/api/campaigns", (() => { const g = new FormData(); g.set("meta", JSON.stringify({ cid: "pawdel23", name: "Tom", goal_rm: 100, risk_band: "low" }));
    g.set("photo_suggested", new Blob([PHOTO], { type: "image/jpeg" }), "s.jpg"); return g; })(), { "x-creator-code": SECRETS.CREATOR_CODE })).json()).edit_token;
  const del = await fetch(`${BASE}/api/campaigns/pawdel23`, { method: "DELETE", headers: { origin: BASE, "x-edit-token": tok } });
  check("delete with the code works (as the delete page does)", del.status === 200 && (await fetch(`${BASE}/p/pawdel23/A-s`, { headers: BROWSER })).status === 404);
} catch (e) {
  check(`unexpected error: ${e.message}`, false, String(e.stack).slice(0, 500));
} finally {
  stop(h);
}
const pass = results.filter((r) => r.ok).length;
fs.writeFileSync(path.join(ROOT, "outputs/fund_sim_e2e.json"), JSON.stringify({ pass, fail: results.length - pass, results }, null, 1));
console.log(`pass=${pass} fail=${results.length - pass}`);
process.exit(results.length === pass ? 0 : 1);
