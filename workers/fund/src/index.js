// PawPitch fundraising backend (design: docs/fundraising-flow.md). Deployed 2026-12-21 with event collection on and
// simulated payments (team decision). Local tests: node workers/fund/test/e2e.mjs, node workers/fund/test/sim_e2e.mjs
//
//   GET  /api/health                  lets the coach page know a backend exists (same origin only)
//   POST /api/campaigns               create a campaign page from the coach (multipart: meta JSON + up to 2 JPEGs)
//   DELETE /api/campaigns/:cid        rescuer deletes their page (edit token)
//   GET  /p/:cid/:arm                 campaign page = the tracked share link (arm = card variant A-s/A-o/B-s/B-o)
//   GET  /img/:cid/:cover             campaign photo (also the link-preview image)
//   POST /api/view                    signed view proof from the page script -> counts one human open
//   POST /api/checkout                start a Stripe Checkout session (test mode only)
//   POST /stripe/webhook              Stripe -> payment confirmed (signature verified, idempotent)
//   GET/POST /sim/checkout/:id        simulated checkout (PAYMENTS_MODE=simulated, public demo without a Stripe account)
//   GET  /api/c/:cid                  raised total for the page
//   POST /e                           coach-page events (same schema check as week 5)
//   GET  /arms                        bandit posterior per risk band and arm
//   cron                              close campaigns older than RETENTION_DAYS (photos + text deleted), recompute
//                                     posterior, expire stale sessions, delete day-old visitor keys
import { validate, SCHEMA_VERSION } from "../../../web/events.mjs";
import { classifyRequest, checkViewProof, makeViewToken, visitorKey } from "./bot.mjs";
import { checkoutParams, createCheckoutSession, verifyWebhook, signPayload, amountBucket, MIN_AMOUNT, MAX_AMOUNT, CURRENCY } from "./stripe.mjs";
import { campaignPage, endedPage, simCheckoutPage, simMessagePage, PAGE_CSP, SIM_CSP } from "./page.mjs";
import { posteriorFromCounts, COUNTS_SQL, REWARD_WINDOW_S, REWARD_CAP, LOOKBACK_S } from "./bandit.mjs";
import { withRetry, isTransient, readText } from "./resilience.mjs";

const COLS = ["v", "type", "cid", "ts", "risk_band", "layout", "cover", "copy", "size", "channel", "outcome",
  "n_suggestions", "n_photos", "amount_bucket"];
const ARM_RE = "[AB]-[so]";
const CID_RE = "[a-z2-9]{8}";
const armFields = (arm) => ({ layout: arm[0], cover: arm.endsWith("-s") ? "suggested" : "original" });
const nowS = () => Math.floor(Date.now() / 1000);
const minuteTs = () => Math.floor(Date.now() / 60000) * 60;
const SEC_HEADERS = { "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };
const json = (o, status = 200, h = {}) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...SEC_HEADERS, ...h } });
const enc = new TextEncoder();
const simulated = (env) => env.PAYMENTS_MODE === "simulated";
const SIM_RE = "cs_sim_[0-9a-f]{24}";
const SIM_TTL_S = 3600; // a test payment screen is valid for an hour, like an open Stripe session
// Retention (week 8, team decision 2026-12-21): a campaign page closes RETENTION_DAYS after it was created; its photos
// and text are deleted then. Anonymous counts and donation records stay. The page itself also checks the date, so it
// closes on time even if the hourly job is late.
const retentionS = (env) => (Number(env.RETENTION_DAYS) || 90) * 86400;
const endsTs = (env, c) => c.created_ts + retentionS(env);
const isEnded = (env, c, now = nowS()) => c.status === "ended" || now >= endsTs(env, c);
const EXPIRE_BATCH = 40;   // campaigns per statement (D1 allows 100 bound parameters)
const EXPIRE_ROUNDS = 5;   // per hourly run -> up to 200 campaigns/hour
const BODY_MAX = { json: 2048, webhook: 65536, campaign: 300 * 1024 };
const sha256 = async (s) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");

function sameSite(req, env, url) {
  const o = req.headers.get("origin");
  return Boolean(o) && (o === url.origin || (env.ALLOWED_ORIGINS || "").split(",").includes(o));
}
const clientIp = (req) => req.headers.get("cf-connecting-ip") || "local";
const ua = (req) => req.headers.get("user-agent") || "";

function checkEvent(e) { const err = validate(e); if (err) throw new Error(`event schema: ${err}`); return COLS.map((k) => e[k] ?? null); }
// INSERT of one event that only happens when `guardSql` (a NOT EXISTS / EXISTS clause) holds. Used inside atomic
// batches so that repeating the batch (retry, duplicate webhook) never logs the event twice.
const eventIf = (env, e, guardSql, ...guardArgs) => env.DB.prepare(
  `INSERT INTO events (${COLS.join(",")}) SELECT ${COLS.map(() => "?").join(",")} WHERE ${guardSql}`).bind(...checkEvent(e), ...guardArgs);
async function bumpHit(env, cid, arm, cls, reason) {
  await env.DB.prepare(`INSERT INTO hits (cid, arm, day, cls, reason, n) VALUES (?, ?, ?, ?, ?, 1)
    ON CONFLICT (cid, arm, day, cls, reason) DO UPDATE SET n = n + 1`).bind(cid, arm, Math.floor(Date.now() / 86400000), cls, reason).run();
}
// returns true if the bucket is still under the limit (and counts this request)
async function rateOk(env, bucket, limit) {
  const r = await env.DB.prepare(`INSERT INTO rl (bucket, n, ts) VALUES (?, 1, ?) ON CONFLICT (bucket) DO UPDATE SET n = n + 1 RETURNING n`)
    .bind(bucket, nowS()).first();
  return r.n <= limit;
}
async function totals(env, cid) {
  const r = await env.DB.prepare("SELECT COALESCE(SUM(amount_rm), 0) AS raised, COUNT(*) AS donors FROM donations WHERE cid = ? AND status = 'paid'")
    .bind(cid).first();
  return { raised: r.raised, donors: r.donors };
}

async function jsonBody(req) {
  const b = await readText(req, BODY_MAX.json);
  if (b.tooLarge) return json({ error: "too large" }, 413);
  try { const o = JSON.parse(b.text); if (o && typeof o === "object" && !Array.isArray(o)) return o; } catch {}
  return json({ error: "json" }, 400);
}

// ---------- campaign creation / deletion ----------
const LIMITS = { name: 40, facts: 120, message: 240 };
const PHOTO_MAX = 128 * 1024; // week 8: the coach uploads <= 100 KB, 800 px JPEGs (storage is most of the cost)
async function createCampaign(req, env, url) {
  if (!sameSite(req, env, url)) return json({ error: "origin" }, 403);
  // Prototype gate: only holders of the creator code can publish pages (production: PetFinder.my rescuer login).
  if (!env.CREATOR_CODE || req.headers.get("x-creator-code") !== env.CREATOR_CODE) return json({ error: "creator code required" }, 401);
  if (!(await rateOk(env, `cc|${Math.floor(nowS() / 3600)}|${(await visitorKey(env.LINK_SECRET, clientIp(req), ua(req))).key}`, 10)))
    return json({ error: "too many campaigns this hour" }, 429);
  if (Number(req.headers.get("content-length") || 0) > BODY_MAX.campaign) return json({ error: "photos too large" }, 413);
  let form;
  try { form = await req.formData(); } catch { return json({ error: "form" }, 400); }
  let m;
  try { m = JSON.parse(form.get("meta") || ""); } catch { return json({ error: "meta" }, 400); }
  if (!new RegExp(`^${CID_RE}$`).test(m.cid || "")) return json({ error: "cid" }, 400);
  for (const [k, n] of Object.entries(LIMITS)) {
    if (typeof (m[k] ?? "") !== "string" || (m[k] ?? "").length > n) return json({ error: `${k} too long` }, 400);
  }
  if (!m.name?.trim()) return json({ error: "name required" }, 400);
  if (!["low", "mid", "high"].includes(m.risk_band)) return json({ error: "risk_band" }, 400);
  const goal = Number(m.goal_rm);
  if (!Number.isInteger(goal) || goal < 50 || goal > 20000) return json({ error: "goal" }, 400);
  let target = null;
  if (m.target) {
    let u; try { u = new URL(m.target); } catch { return json({ error: "target" }, 400); }
    if (u.protocol !== "https:" || !env.REDIRECT_HOSTS.split(",").includes(u.hostname)) return json({ error: "target host" }, 400);
    target = u.href;
  }
  const photos = [];
  for (const cover of ["suggested", "original"]) {
    const f = form.get(`photo_${cover}`);
    if (!f || typeof f === "string") continue;
    if (f.size > PHOTO_MAX) return json({ error: `photo_${cover} too large` }, 413);
    const bytes = new Uint8Array(await f.arrayBuffer());
    if (!(bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)) return json({ error: `photo_${cover} must be JPEG` }, 400);
    photos.push([cover, bytes]);
  }
  if (!photos.length) return json({ error: "photo required" }, 400);
  // Store each distinct photo once (week 7: photos are most of the storage cost). If only one photo was sent, or the
  // suggested cover is the current cover, it is kept as "original" and serves both variants (see image()).
  const same = photos.length === 2 && photos[0][1].length === photos[1][1].length && photos[0][1].every((x, i) => x === photos[1][1][i]);
  if (photos.length === 1 || same) photos.splice(0, photos.length, ["original", photos[0][1]]);
  const token = [...crypto.getRandomValues(new Uint8Array(18))].map((b) => b.toString(16).padStart(2, "0")).join("");
  // Week 8: campaign row and photos in one atomic batch (before, a failure between the two left a page with no photo).
  if (await env.DB.prepare("SELECT 1 FROM campaigns WHERE cid = ?").bind(m.cid).first()) return json({ error: "cid taken" }, 409);
  const created = nowS();
  try {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO campaigns (cid, name, facts, message, target, goal_rm, risk_band, edit_hash, created_ts)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(m.cid, m.name.trim(), m.facts || "", m.message || "", target, goal, m.risk_band, await sha256(token), created),
      ...photos.map(([cover, b]) => env.DB.prepare("INSERT INTO photos (cid, cover, bytes) VALUES (?, ?, ?)").bind(m.cid, cover, b)),
    ]);
  } catch (e) {
    if (/UNIQUE|constraint/i.test(e.message)) return json({ error: "cid taken" }, 409); // two creates raced
    throw e;
  }
  const links = Object.fromEntries(["A-s", "A-o", "B-s", "B-o"].map((a) => [a, `${url.origin}/p/${m.cid}/${a}`]));
  return json({ cid: m.cid, edit_token: token, links, ends_ts: created + retentionS(env) }, 201);
}

async function deleteCampaign(req, env, url, cid) {
  if (!sameSite(req, env, url)) return json({ error: "origin" }, 403);
  const row = await env.DB.prepare("SELECT edit_hash FROM campaigns WHERE cid = ?").bind(cid).first();
  if (!row || row.edit_hash !== (await sha256(req.headers.get("x-edit-token") || ""))) return json({ error: "not found" }, 404);
  // Page content and photos go; anonymous counts stay (they contain no content). Paid donations stay for accounting.
  await env.DB.batch([env.DB.prepare("DELETE FROM photos WHERE cid = ?").bind(cid),
    env.DB.prepare("UPDATE campaigns SET name = '[deleted]', facts = '', message = '', target = NULL, status = 'deleted' WHERE cid = ?").bind(cid)]);
  return json({ deleted: cid });
}

// ---------- campaign page (the tracked share link) ----------
async function page(req, env, url, cid, arm) {
  const c = await env.DB.prepare("SELECT * FROM campaigns WHERE cid = ? AND status != 'deleted'").bind(cid).first();
  if (!c) return new Response("This campaign does not exist or was removed.", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", ...SEC_HEADERS } });
  if (isEnded(env, c)) {
    const t = await totals(env, cid);
    return new Response(req.method === "HEAD" ? null : endedPage({ raised: t.raised, donors: t.donors, endedTs: Math.min(endsTs(env, c), nowS()) }),
      { status: 410, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": PAGE_CSP, ...SEC_HEADERS } });
  }
  const verdict = classifyRequest({ method: req.method, ua: ua(req), headers: Object.fromEntries(req.headers) });
  if (verdict.bot) await bumpHit(env, cid, arm, "bot", verdict.reason); // people are counted by the view proof, not here
  const t = await totals(env, cid);
  const q = url.searchParams;
  const flash = q.get("paid") === "1" ? "Thank you! Your test donation is being confirmed." : q.get("cancelled") === "1" ? "Payment cancelled — nothing was charged." : "";
  const html = campaignPage({ c, arm, origin: url.origin, vt: await makeViewToken(env.LINK_SECRET, cid, arm), raised: t.raised, donors: t.donors,
    testMode: true, simulated: simulated(env), flash, endsTs: endsTs(env, c) });
  return new Response(req.method === "HEAD" ? null : html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
    "content-security-policy": PAGE_CSP, ...SEC_HEADERS } });
}

async function image(env, cid, cover) {
  const now = nowS();
  const r = await env.DB.prepare(`SELECT p.bytes, c.created_ts FROM photos p JOIN campaigns c ON c.cid = p.cid
    WHERE p.cid = ? AND p.cover IN (?, 'original') AND c.status = 'open' AND c.created_ts > ? ORDER BY p.cover = ? DESC LIMIT 1`)
    .bind(cid, cover, now - retentionS(env), cover).first();
  if (!r) return new Response("Not found", { status: 404, headers: { "cache-control": "no-store", ...SEC_HEADERS } });
  // browsers and link previews may keep the photo for a day at most, and never past the page's closing time
  const maxAge = Math.max(0, Math.min(86400, r.created_ts + retentionS(env) - now));
  return new Response(new Uint8Array(r.bytes), { headers: { "content-type": "image/jpeg", "cache-control": `public, max-age=${maxAge}`, ...SEC_HEADERS } });
}

async function view(req, env, url) {
  if (!sameSite(req, env, url)) return json({ error: "origin" }, 403);
  const p = await jsonBody(req); if (p instanceof Response) return p;
  if (!new RegExp(`^${CID_RE}$`).test(p.cid || "") || !new RegExp(`^${ARM_RE}$`).test(p.arm || "")) return json({ error: "ids" }, 400);
  const v = classifyRequest({ method: "GET", ua: ua(req), headers: { accept: "text/html", "accept-language": req.headers.get("accept-language") } });
  if (v.bot) { await bumpHit(env, p.cid, p.arm, "bot", `view_${v.reason}`); return new Response(null, { status: 204 }); }
  const proof = await checkViewProof(env.LINK_SECRET, p);
  if (!proof.ok) { await bumpHit(env, p.cid, p.arm, "rejected", proof.reason); return new Response(null, { status: 204 }); }
  const vk = await visitorKey(env.LINK_SECRET, clientIp(req), ua(req));
  // week 8: the open and the "seen today" mark are written together, so a retry can neither lose nor double an open
  const e = { v: SCHEMA_VERSION, type: "link_open", cid: p.cid, ts: minuteTs(), ...armFields(p.arm) };
  const rs = await withRetry(() => env.DB.batch([
    eventIf(env, e, "NOT EXISTS (SELECT 1 FROM seen WHERE day = ? AND cid = ? AND vkey = ?)", vk.day, p.cid, vk.key),
    env.DB.prepare("INSERT OR IGNORE INTO seen (day, cid, vkey) VALUES (?, ?, ?)").bind(vk.day, p.cid, vk.key)]));
  if (!rs[1].meta.changes) await bumpHit(env, p.cid, p.arm, "repeat", "same_visitor_today");
  return new Response(null, { status: 204 });
}

// ---------- Stripe ----------
async function checkout(req, env, url) {
  if (!sameSite(req, env, url)) return json({ error: "origin" }, 403);
  const p = await jsonBody(req); if (p instanceof Response) return p;
  if (!new RegExp(`^${CID_RE}$`).test(p.cid || "") || !new RegExp(`^${ARM_RE}$`).test(p.arm || "")) return json({ error: "ids" }, 400);
  const amount = Number(p.amount);
  if (!Number.isInteger(amount) || amount < MIN_AMOUNT || amount > MAX_AMOUNT) return json({ error: `Amount must be RM ${MIN_AMOUNT}–${MAX_AMOUNT}.` }, 400);
  const c = await env.DB.prepare("SELECT cid, name, status, created_ts FROM campaigns WHERE cid = ?").bind(p.cid).first();
  if (!c || c.status !== "open" || isEnded(env, c)) return json({ error: "This campaign has ended and is not taking donations." }, 410);
  if (classifyRequest({ method: "GET", ua: ua(req), headers: { accept: "text/html", "accept-language": req.headers.get("accept-language") } }).bot)
    return json({ error: "Please open this page in a normal browser to donate." }, 403);
  const proof = await checkViewProof(env.LINK_SECRET, { ...p, visible_ms: Math.max(Number(p.visible_ms) || 0, 0) });
  // a quick donor (under 1.5 s on the page) is fine here; forged, expired (30 min) or webdriver tokens are not
  if (!proof.ok && proof.reason !== "too_fast" && proof.reason !== "not_visible") return json({ error: "Please reload the page and try again." }, 403);
  const vk = await visitorKey(env.LINK_SECRET, clientIp(req), ua(req));
  const hour = Math.floor(nowS() / 3600);
  if (!(await rateOk(env, `co|${hour}|${vk.key}`, 5)) || !(await rateOk(env, `cc|${hour}|${p.cid}`, 60)))
    return json({ error: "Too many attempts. Please try again later." }, 429);
  let s;
  if (simulated(env)) {
    const id = `cs_sim_${[...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
    s = { id, url: `${url.origin}/sim/checkout/${id}` };
  } else try {
    s = await createCheckoutSession(env, checkoutParams({ cid: p.cid, arm: p.arm, amount, petName: c.name, origin: url.origin }),
      await sha256(`${vk.key}|${p.cid}|${amount}|${Math.floor(nowS() / 60)}`));
  } catch (e) { console.log("checkout error", e.message); return json({ error: "Payments are not available right now. Please try again in a minute." }, 502); }
  // week 8: donation row + click event in one batch, safe to retry (the same Stripe session id is never stored twice).
  // If this still fails, the donor can pay anyway: the webhook recognises our session from its metadata (see webhook()).
  const click = { v: SCHEMA_VERSION, type: "donate_click", cid: p.cid, ts: minuteTs(), ...armFields(p.arm), amount_bucket: amountBucket(amount) };
  try {
    await withRetry(() => env.DB.batch([
      eventIf(env, click, "NOT EXISTS (SELECT 1 FROM donations WHERE session_id = ?)", s.id),
      env.DB.prepare("INSERT OR IGNORE INTO donations (session_id, cid, arm, amount_rm, status, created_ts) VALUES (?, ?, ?, ?, 'open', ?)")
        .bind(s.id, p.cid, p.arm, amount, nowS())]));
  } catch (e) { console.log("checkout record failed (webhook will recover it)", e.message); }
  return json({ url: s.url });
}

async function webhook(req, env) {
  const b = await readText(req, BODY_MAX.webhook);
  if (b.tooLarge) return json({ error: "too large" }, 413);
  const raw = b.text;
  const ok = await verifyWebhook(env.STRIPE_WEBHOOK_SECRET, req.headers.get("stripe-signature"), raw);
  if (!ok.ok) return json({ error: `signature: ${ok.reason}` }, 400);
  let ev; try { ev = JSON.parse(raw); } catch { return json({ error: "json" }, 400); }
  if (ev.livemode) return json({ error: "live events refused" }, 400);
  if (typeof ev.id !== "string" || typeof ev.type !== "string") return json({ error: "event" }, 400);
  if (await env.DB.prepare("SELECT 1 FROM stripe_events WHERE id = ?").bind(ev.id).first()) return json({ received: true, duplicate: true });
  // Week 8: everything an event changes is ONE atomic batch, and the event id is marked processed inside that same
  // batch. Before, the id was marked first; a failure after that made Stripe's retry look like a duplicate and the
  // payment was lost. Now a failure rolls everything back, we answer 500, and Stripe's retry does the work.
  const mark = env.DB.prepare("INSERT OR IGNORE INTO stripe_events (id, type, received_ts) VALUES (?, ?, ?)").bind(ev.id, ev.type, nowS());
  const done = async (o) => { await withRetry(() => mark.run()); return json({ received: true, ...o }); };
  const s = ev.data?.object || {};
  const paid = (ev.type === "checkout.session.completed" && s.payment_status === "paid") || ev.type === "checkout.session.async_payment_succeeded";
  const closed = ev.type === "checkout.session.expired" || ev.type === "checkout.session.async_payment_failed";
  if (typeof s.id !== "string" || (!paid && !closed)) return done({ ignored: "event type" });
  const steps = [];
  let d = await env.DB.prepare("SELECT cid, arm FROM donations WHERE session_id = ?").bind(s.id).first();
  let recovered = false;
  if (!d) {
    // A session we created but could not record (D1 failed right after Stripe answered): recognise it by its metadata.
    const cid = s.metadata?.cid, arm = s.metadata?.arm;
    const ours = paid && new RegExp(`^${CID_RE}$`).test(cid || "") && new RegExp(`^${ARM_RE}$`).test(arm || "")
      && (await env.DB.prepare("SELECT 1 FROM campaigns WHERE cid = ?").bind(cid).first());
    if (!ours) return done({ ignored: "unknown session" }); // e.g. another app on the same Stripe account
    d = { cid, arm }; recovered = true;
    steps.push(env.DB.prepare("INSERT OR IGNORE INTO donations (session_id, cid, arm, amount_rm, status, created_ts) VALUES (?, ?, ?, 0, 'open', ?)")
      .bind(s.id, cid, arm, Number(s.created) || nowS()));
  }
  if (paid) {
    const rm = Math.round(Number(s.amount_total) / 100); // Stripe's amount is the truth, not the requested one
    if (s.metadata?.cid !== d.cid || s.currency !== CURRENCY || !Number.isFinite(rm) || rm <= 0) return done({ ignored: "mismatch" });
    const e = { v: SCHEMA_VERSION, type: "donation", cid: d.cid, ts: minuteTs(), ...armFields(d.arm), amount_bucket: amountBucket(rm) };
    steps.push(eventIf(env, e, "EXISTS (SELECT 1 FROM donations WHERE session_id = ? AND status != 'paid')", s.id),
      env.DB.prepare("UPDATE donations SET status = 'paid', amount_rm = ?, paid_ts = ? WHERE session_id = ? AND status != 'paid'").bind(rm, nowS(), s.id));
  } else {
    steps.push(env.DB.prepare("UPDATE donations SET status = ? WHERE session_id = ? AND status = 'open'")
      .bind(ev.type.endsWith("expired") ? "expired" : "failed", s.id));
  }
  steps.push(mark);
  await withRetry(() => env.DB.batch(steps));
  return json({ received: true, ...(recovered ? { recovered: true } : {}) });
}

// ---------- simulated checkout (no Stripe account; team decision) ----------
// The screen stands in for Stripe's hosted page. "Pay" builds the event Stripe would send (checkout.session.completed),
// signs it with the webhook secret and hands it to webhook(): signature check, idempotency, amount checks and the
// atomic batch are the same code a real Stripe payment goes through. Only sessions this Worker opened can be paid.
// Referrer-Policy is "same-origin" here (not "no-referrer"): with no-referrer Chrome sends "Origin: null" on the form
// POST, which the same-site check must refuse. Sec-Fetch-Site is accepted as well (found in the public check).
const simHtml = (html, status = 200) => new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store", "content-security-policy": SIM_CSP, ...SEC_HEADERS, "referrer-policy": "same-origin" } });
async function simSession(env, id) {
  return env.DB.prepare(`SELECT d.session_id, d.cid, d.arm, d.amount_rm, d.status, d.created_ts, c.name FROM donations d
    JOIN campaigns c ON c.cid = d.cid WHERE d.session_id = ?`).bind(id).first();
}
async function simCheckout(req, env, url, id) {
  if (!simulated(env)) return new Response("Not found", { status: 404 });
  const d = await simSession(env, id);
  if (!d) return simHtml(simMessagePage("This test payment does not exist."), 404);
  const back = `/p/${d.cid}/${d.arm}`;
  if (d.status !== "open" || nowS() - d.created_ts > SIM_TTL_S)
    return simHtml(simMessagePage(d.status === "paid" ? "This test payment is already complete. Thank you!" : "This test payment has expired.", back), 410);
  if (req.method === "GET") return simHtml(simCheckoutPage({ id, name: d.name, amount: d.amount_rm, back }));
  const sfs = req.headers.get("sec-fetch-site");
  if (!(sameSite(req, env, url) || (sfs === "same-origin" && [null, "null"].includes(req.headers.get("origin")))) || (sfs && sfs !== "same-origin"))
    return simHtml(simMessagePage("Please use the payment button on the campaign page."), 403);
  const b = await readText(req, 1024);
  const action = new URLSearchParams(b.text || "").get("action");
  if (action !== "pay" && action !== "cancel") return simHtml(simMessagePage("Unknown action.", back), 400);
  const t = nowS();
  const ev = { id: `evt_${id}`, object: "event", livemode: false, created: t,
    type: action === "pay" ? "checkout.session.completed" : "checkout.session.expired",
    data: { object: { id, object: "checkout.session", livemode: false, created: d.created_ts, client_reference_id: d.cid,
      payment_status: action === "pay" ? "paid" : "unpaid", amount_total: d.amount_rm * 100, currency: CURRENCY,
      metadata: { cid: d.cid, arm: d.arm } } } };
  const raw = JSON.stringify(ev);
  const sig = `t=${t},v1=${await signPayload(env.STRIPE_WEBHOOK_SECRET, t, raw)}`;
  const r = await webhook(new Request(`${url.origin}/stripe/webhook`, { method: "POST", headers: { "stripe-signature": sig, "content-type": "application/json" }, body: raw }), env);
  if (!r.ok) return simHtml(simMessagePage("Could not record the test payment. Please try again.", back), 503);
  return Response.redirect(`${url.origin}${back}?${action === "pay" ? `paid=1&s=${id}` : "cancelled=1"}`, 303);
}

// ---------- coach-page events and bandit (as in week 5, now same-origin) ----------
async function postEvents(req, env, url) {
  if (!sameSite(req, env, url)) return json({ error: "origin" }, 403);
  const rb = await readText(req, 8000);
  if (rb.tooLarge) return json({ error: "too large" }, 413);
  const body = rb.text;
  let evs; try { evs = JSON.parse(body); } catch { return json({ error: "json" }, 400); }
  if (!Array.isArray(evs) || evs.length === 0 || evs.length > 20) return json({ error: "batch" }, 400);
  const SERVER_ONLY = new Set(["link_open", "donate_click", "donation"]);
  const good = evs.filter((e) => e && !SERVER_ONLY.has(e.type) && !validate(e) && Math.abs(e.ts - nowS()) <= 86400);
  if (!good.length) return json({ stored: 0 }, 202);
  const cid = good[0].cid;
  const n = (await env.DB.prepare("SELECT COUNT(*) n FROM events WHERE cid = ?").bind(cid).first()).n;
  if (n + good.length > Number(env.MAX_EVENTS_PER_CAMPAIGN)) return json({ error: "limit" }, 429);
  const ins = env.DB.prepare(`INSERT INTO events (${COLS.join(",")}) VALUES (${COLS.map(() => "?").join(",")})`);
  const mine = good.filter((e) => e.cid === cid);
  await env.DB.batch(mine.map((e) => ins.bind(...COLS.map((k) => e[k] ?? null))));
  return json({ stored: mine.length }, 202);
}

// Incremental (week 7): each run reads only the shares whose 48 h reward window closed since the last run
// (watermark in bandit_state), adds them to the running totals in arm_stats, and recomputes the Beta parameters
// from those totals. A missed run is caught up by the next one; the first run looks back LOOKBACK_S.
export async function recomputeArms(env, now = nowS()) {
  const hi = now - REWARD_WINDOW_S;
  const wm = await env.DB.prepare("SELECT v FROM bandit_state WHERE k = 'watermark'").first();
  const lo = wm ? wm.v : hi - LOOKBACK_S;
  if (hi <= lo) return null;
  const { results: inc } = await env.DB.prepare(COUNTS_SQL).bind(REWARD_WINDOW_S, hi, lo, REWARD_CAP).all();
  const { results: old } = await env.DB.prepare("SELECT risk_band, arm, shares, opened FROM arm_stats").all();
  const tot = new Map(old.map((r) => [`${r.risk_band}|${r.arm}`, { risk_band: r.risk_band, arm: r.arm, shares: r.shares, opened: r.opened }]));
  for (const r of inc) {
    const t = tot.get(`${r.risk_band}|${r.arm}`) || { risk_band: r.risk_band, arm: r.arm, shares: 0, opened: 0 };
    t.shares += r.shares; t.opened = +(t.opened + r.opened).toFixed(6); tot.set(`${r.risk_band}|${r.arm}`, t);
  }
  const counts = [...tot.values()].filter((t) => t.shares > 0);
  const post = posteriorFromCounts(counts);
  const up = env.DB.prepare(`INSERT INTO arm_stats VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (risk_band, arm) DO UPDATE SET shares = excluded.shares, opened = excluded.opened, a = excluded.a, b = excluded.b, updated_ts = excluded.updated_ts`);
  const rows = [];
  for (const [band, arms] of Object.entries(post)) for (const [k, p] of Object.entries(arms)) {
    const arm = `${k.split("|")[0]}-${k.split("|")[1][0]}`;
    const t = tot.get(`${band}|${arm}`);
    rows.push(up.bind(band, arm, t?.shares || 0, t?.opened || 0, p.a, p.b, now));
  }
  rows.push(env.DB.prepare("INSERT INTO bandit_state (k, v) VALUES ('watermark', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").bind(hi));
  await env.DB.batch(rows);
  return post;
}

async function arms(env) {
  const { results } = await env.DB.prepare("SELECT * FROM arm_stats").all();
  const out = {};
  for (const r of results) {
    const [layout, cv] = r.arm.split("-");
    (out[r.risk_band] ||= {})[`${layout}|${cv === "s" ? "suggested" : "original"}`] = { a: r.a, b: r.b, shares: r.shares };
  }
  return json(out, 200, { "cache-control": "public, max-age=600" });
}

async function housekeeping(env, now = nowS()) {
  const day = Math.floor(now / 86400);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM seen WHERE day < ?").bind(day - 1),
    env.DB.prepare("DELETE FROM rl WHERE ts < ?").bind(now - 2 * 86400),
    env.DB.prepare("UPDATE donations SET status = 'expired' WHERE status = 'open' AND created_ts < ?").bind(now - 86400),
  ]);
  return { ok: true };
}

// Retention (week 8): close campaigns whose time is up. Deletes their photos and text in one atomic batch per group.
// Idempotent (only status = 'open' rows are touched), so a retry or an overlapping run is harmless.
// Donation records and anonymous counts are kept: a payment that completes after closing is still recorded.
export async function expireCampaigns(env, now = nowS()) {
  let ended = 0;
  for (let round = 0; round < EXPIRE_ROUNDS; round++) {
    const { results } = await env.DB.prepare("SELECT cid FROM campaigns WHERE status = 'open' AND created_ts <= ? LIMIT ?")
      .bind(now - retentionS(env), EXPIRE_BATCH).all();
    if (!results.length) break;
    const ids = results.map((r) => r.cid), qs = ids.map(() => "?").join(",");
    await withRetry(() => env.DB.batch([
      env.DB.prepare(`DELETE FROM photos WHERE cid IN (${qs})`).bind(...ids),
      env.DB.prepare(`UPDATE campaigns SET name = '', facts = '', message = '', target = NULL, status = 'ended' WHERE status = 'open' AND cid IN (${qs})`).bind(...ids),
    ]));
    ended += ids.length;
    if (ids.length < EXPIRE_BATCH) break;
  }
  return { ended };
}

// The hourly job. Each part runs on its own: one failing (after retries) does not stop the others, and the next hour
// catches up (expiry and the bandit watermark both resume where they stopped).
export async function cron(env, now = nowS()) {
  const out = {};
  for (const [name, job] of [["expire", () => expireCampaigns(env, now)], ["bandit", () => recomputeArms(env, now)],
    ["housekeeping", () => housekeeping(env, now)]]) {
    try { const r = await withRetry(job); out[name] = name === "bandit" ? { ok: true, updated: Boolean(r) } : r; }
    catch (e) { console.log(`cron ${name} failed: ${e.message}`); out[name] = { error: e.message }; }
  }
  return out;
}

// ---- test-only D1 metering (env.METER === "1", set only in local .dev.vars) ----
// D1 bills rows read / rows written. Each response gets "x-d1: <reads>,<writes>,<queries>" so the synthetic traffic
// test can measure real per-request usage. first() is routed through all() because first() hides the meta.
function meteredDB(db, u) {
  const rows = (meta) => { if (meta) { u.r += meta.rows_read || 0; u.w += meta.rows_written || 0; } };
  const add = (meta) => { u.q++; rows(meta); };
  const wrap = (st) => ({
    __raw: st,
    bind: (...a) => wrap(st.bind(...a)),
    run: async () => { const r = await st.run(); add(r.meta); return r; },
    all: async () => { const r = await st.all(); add(r.meta); return r; },
    first: async (col) => { const r = await st.all(); add(r.meta); const row = r.results[0]; return row === undefined ? null : col ? row[col] : row; },
  });
  return { prepare: (sql) => wrap(db.prepare(sql)),
    batch: async (sts) => { const rs = await db.batch(sts.map((x) => x.__raw)); u.q++; rs.forEach((r) => rows(r.meta)); return rs; } };
}

export default {
  async fetch(req, env) {
    if (env.METER !== "1") return route(req, env);
    const u = { r: 0, w: 0, q: 0 };
    const menv = Object.assign(Object.create(env), { DB: meteredDB(env.DB, u) });
    const url = new URL(req.url);
    if (url.pathname === "/__meter/cron") { // run the hourly job synchronously and report its usage
      const now = Number(url.searchParams.get("now")) || undefined;
      const jobs = await cron(menv, now);
      return json({ reads: u.r, writes: u.w, queries: u.q, jobs });
    }
    if (url.pathname === "/__meter/size") { // database size as D1 reports it (meta.size_after); PRAGMA is not allowed in D1
      const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM photos").run();
      return json({ bytes: r.meta.size_after ?? null, photos: r.results[0].n });
    }
    const res = await route(req, menv);
    const out = new Response(res.body, res);
    out.headers.set("x-d1", `${u.r},${u.w},${u.q}`);
    return out;
  },
  async scheduled(_evt, env) { await cron(env); },
};

async function route(req, env) {
  {
    const url = new URL(req.url);
    const path = url.pathname, M = req.method;
    let m;
    try {
      const missing = ["LINK_SECRET", "CREATOR_CODE", ...(simulated(env) ? ["STRIPE_WEBHOOK_SECRET"] : [])].filter((k) => !env[k]);
      if (M === "GET" && path === "/api/health") {
        return missing.length ? json({ ok: false, missing }, 503)
          : json({ ok: true, test_mode: true, creator_code_required: true, payments: simulated(env) ? "simulated" : Boolean(env.STRIPE_SECRET_KEY), events: true, retention_days: retentionS(env) / 86400 });
      }
      // a missing secret must fail loudly, not sign view tokens with an empty key
      if (missing.length && /^\/(api|p|stripe|sim)\//.test(path)) return json({ error: "server not configured" }, 503);
      if (M === "POST" && path === "/api/campaigns") return await createCampaign(req, env, url);
      if (M === "DELETE" && (m = path.match(new RegExp(`^/api/campaigns/(${CID_RE})$`)))) return await deleteCampaign(req, env, url, m[1]);
      if ((M === "GET" || M === "HEAD") && (m = path.match(new RegExp(`^/p/(${CID_RE})/(${ARM_RE})$`)))) return await page(req, env, url, m[1], m[2]);
      if (M === "GET" && (m = path.match(new RegExp(`^/img/(${CID_RE})/(suggested|original)$`)))) return await image(env, m[1], m[2]);
      if (M === "POST" && path === "/api/view") return await view(req, env, url);
      if (M === "POST" && path === "/api/checkout") return await checkout(req, env, url);
      if (M === "POST" && path === "/stripe/webhook") return await webhook(req, env);
      if ((M === "GET" || M === "POST") && (m = path.match(new RegExp(`^/sim/checkout/(${SIM_RE})$`)))) return await simCheckout(req, env, url, m[1]);
      if (M === "GET" && (m = path.match(new RegExp(`^/api/c/(${CID_RE})$`)))) {
        const t = await totals(env, m[1]);
        const c = await env.DB.prepare("SELECT goal_rm, status, created_ts FROM campaigns WHERE cid = ? AND status != 'deleted'").bind(m[1]).first();
        return c ? json({ raised_rm: t.raised, donors: t.donors, goal_rm: c.goal_rm, ends_ts: endsTs(env, c), ended: isEnded(env, c) }) : json({ error: "not found" }, 404);
      }
      if (M === "POST" && path === "/e") return await postEvents(req, env, url);
      if (M === "GET" && path === "/arms") return await arms(env);
      if (env.ASSETS && M === "GET" && (path === "/" || path === "/index.html")) {
        // mark the coach page so it knows a backend exists (the static public demo has no mark and makes no probe)
        const r = await env.ASSETS.fetch(req);
        return new HTMLRewriter().on("html", { element(e) { e.setAttribute("data-backend", "1"); } }).transform(r);
      }
      if (env.ASSETS) return env.ASSETS.fetch(req); // coach page (site/) when run together
      return new Response("Not found", { status: 404 });
    } catch (e) {
      console.log("error", M, path, e.message);
      // a database hiccup that survived the retries: tell the client to try again (Stripe retries webhooks on 5xx)
      if (isTransient(e)) return json({ error: "Busy, please try again." }, 503, { "retry-after": "5" });
      return json({ error: "server error" }, 500);
    }
  }
}
