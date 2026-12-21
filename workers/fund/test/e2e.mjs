// End-to-end test of the fundraising Worker against the local simulator and the fake Stripe server.
// Usage: node workers/fund/test/e2e.mjs   -> PASS/FAIL per case, writes outputs/fund_e2e.json. Nothing touches the cloud.
import fs from "node:fs";
import path from "node:path";
import { start, stop, d1, BASE, SECRETS, DIR } from "./harness.mjs";
import { sign } from "./fake_stripe.mjs";

const ROOT = path.resolve(DIR, "../..");
const PHOTO = fs.readFileSync(path.join(ROOT, "outputs/perf_small.jpg")); // synthetic image, not competition data
const ORIGIN = BASE;
const ua = (v) => `Mozilla/5.0 (Linux; Android 13; SM-A145F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Mobile Safari/537.36`;
const BROWSER = { "user-agent": ua(131), accept: "text/html,application/xhtml+xml,*/*;q=0.8", "accept-language": "en-MY,en;q=0.9" };
const results = [];
const check = (name, ok, got) => { results.push({ name, ok: Boolean(ok), got }); console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : ` -> ${JSON.stringify(got)}`}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CID = "pawtest2";
const NAME = 'Milo <b>"the brave"</b>';

function form(meta, photo = PHOTO) {
  const f = new FormData();
  f.set("meta", JSON.stringify(meta));
  if (photo) f.set("photo_suggested", new Blob([photo], { type: "image/jpeg" }), "s.jpg");
  return f;
}
const META = { cid: CID, name: NAME, facts: "Dog · 2 yrs · Male · Selangor", message: "Calm, loves walks.", target: "https://www.petfinder.my/pet/demo",
  goal_rm: 500, risk_band: "high" };
const post = (p, body, h = {}) => fetch(BASE + p, { method: "POST", headers: { origin: ORIGIN, ...BROWSER, ...h }, body });
const postJson = (p, obj, h = {}) => post(p, JSON.stringify(obj), { "content-type": "application/json", ...h });
async function pageToken(arm, headers = BROWSER) {
  const r = await fetch(`${BASE}/p/${CID}/${arm}`, { headers });
  const html = await r.text();
  return { r, html, vt: (html.match(/data-vt="([^"]+)"/) || [])[1] };
}
async function webhook(type, obj, { id, t = Math.floor(Date.now() / 1000), secret = SECRETS.STRIPE_WEBHOOK_SECRET } = {}) {
  const raw = JSON.stringify({ id: id || `evt_${Math.random().toString(16).slice(2)}`, object: "event", type, livemode: false, data: { object: obj } });
  const r = await fetch(`${BASE}/stripe/webhook`, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": `t=${t},v1=${sign(secret, t, raw)}` }, body: raw });
  return { status: r.status, body: await r.json().catch(() => null) };
}

const h = await start();
try {
  // --- campaign creation ---
  check("health", (await fetch(`${BASE}/api/health`)).status === 200);
  check("create without creator code -> 401", (await post("/api/campaigns", form(META))).status === 401);
  check("create from another site -> 403", (await post("/api/campaigns", form(META), { origin: "https://evil.example", "x-creator-code": SECRETS.CREATOR_CODE })).status === 403);
  const CC = { "x-creator-code": SECRETS.CREATOR_CODE };
  check("listing link on a foreign host -> 400", (await post("/api/campaigns", form({ ...META, target: "https://evil.example/x" }), CC)).status === 400);
  check("non-JPEG photo -> 400", (await post("/api/campaigns", form(META, Buffer.from("<svg onload=alert(1)>")), CC)).status === 400);
  check("message over 240 chars -> 400", (await post("/api/campaigns", form({ ...META, message: "x".repeat(241) }), CC)).status === 400);
  const cr = await post("/api/campaigns", form(META), CC);
  const created = await cr.json();
  check("create campaign -> 201 with 4 tracked links", cr.status === 201 && Object.keys(created.links || {}).length === 4, created);
  check("creation answer says when the page closes (90 days)", Math.abs(created.ends_ts - (Math.floor(Date.now() / 1000) + 90 * 86400)) < 120, created.ends_ts);
  check("same campaign id again -> 409", (await post("/api/campaigns", form(META), CC)).status === 409);

  // --- campaign page + bot filter at request level ---
  const A = await pageToken("A-s");
  check("page served to a browser", A.r.status === 200 && Boolean(A.vt));
  check("rescuer text is escaped (no HTML injection)", A.html.includes("Milo &lt;b&gt;&quot;the brave&quot;&lt;/b&gt;") && !A.html.includes("<b>\"the brave\""));
  check("page has strict CSP (no inline scripts)", (A.r.headers.get("content-security-policy") || "").includes("script-src 'self'") && !/<script>(?!<\/)/.test(A.html));
  check("link preview metadata present", A.html.includes('property="og:image"') && A.html.includes(`/img/${CID}/suggested`));
  const B = await pageToken("B-o");
  check("layout B page uses the original photo", B.html.includes('class="layout-B"') && B.html.includes(`/img/${CID}/original`));
  const wa = await fetch(`${BASE}/p/${CID}/A-s`, { headers: { "user-agent": "WhatsApp/2.23.20.0 A" } });
  check("WhatsApp preview fetcher still gets the page (for the preview)", wa.status === 200);
  check("HEAD request answered", (await fetch(`${BASE}/p/${CID}/A-s`, { method: "HEAD", headers: BROWSER })).status === 200);
  const img = await fetch(`${BASE}/img/${CID}/suggested`);
  check("photo served as JPEG", img.status === 200 && img.headers.get("content-type") === "image/jpeg" && (await img.arrayBuffer()).byteLength === PHOTO.length);
  check("one photo is stored once and serves both variants", d1(`SELECT COUNT(*) n FROM photos WHERE cid='${CID}'`)[0].n === 1
    && (await fetch(`${BASE}/img/${CID}/original`)).status === 200);
  check("unknown campaign -> 404", (await fetch(`${BASE}/p/zzzz2345/A-s`, { headers: BROWSER })).status === 404);

  // --- view proof (only this counts an open) ---
  const opens = () => d1(`SELECT COUNT(*) n FROM events WHERE type='link_open' AND cid='${CID}'`)[0].n;
  const F = await pageToken("A-s");
  await postJson("/api/view", { cid: CID, arm: "A-s", vt: F.vt, visible_ms: 1600 });
  check("proof posted < 1.5 s after page load is not counted", opens() === 0);
  await sleep(1700);
  await postJson("/api/view", { cid: CID, arm: "A-s", vt: A.vt.replace(/.$/, (c) => (c === "A" ? "B" : "A")), visible_ms: 1600 });
  check("forged proof not counted", opens() === 0);
  await postJson("/api/view", { cid: CID, arm: "A-s", vt: A.vt, visible_ms: 300 });
  check("page not visible long enough -> not counted", opens() === 0);
  await postJson("/api/view", { cid: CID, arm: "A-s", vt: A.vt, visible_ms: 1600, webdriver: true });
  check("automated browser (navigator.webdriver) not counted", opens() === 0);
  await postJson("/api/view", { cid: CID, arm: "A-s", vt: A.vt, visible_ms: 1600 }, { "user-agent": "curl/8.4.0" });
  check("script client (curl UA) not counted", opens() === 0);
  await postJson("/api/view", { cid: CID, arm: "A-s", vt: A.vt, visible_ms: 1600 });
  check("real view counted once", opens() === 1);
  await postJson("/api/view", { cid: CID, arm: "A-s", vt: A.vt, visible_ms: 1600 });
  check("same visitor again today not counted twice", opens() === 1);
  await postJson("/api/view", { cid: CID, arm: "A-s", vt: A.vt, visible_ms: 1600 }, { "user-agent": ua(130) });
  check("a different visitor counted", opens() === 2);
  check("proof for a different variant rejected (token bound to cid+arm)", await (async () => {
    await postJson("/api/view", { cid: CID, arm: "B-s", vt: A.vt, visible_ms: 1600 }, { "user-agent": ua(129) }); return opens() === 2; })());

  // --- checkout ---
  const co = (body, hdr) => postJson("/api/checkout", { cid: CID, arm: "A-s", vt: A.vt, visible_ms: 2000, ...body }, hdr);
  check("amount below RM 5 -> 400", (await co({ amount: 3 })).status === 400);
  check("fractional amount -> 400", (await co({ amount: 12.5 })).status === 400);
  check("checkout from another site -> 403", (await co({ amount: 25 }, { origin: "https://evil.example" })).status === 403);
  check("checkout by script UA -> 403", (await co({ amount: 25 }, { "user-agent": "python-requests/2.31" })).status === 403);
  check("checkout with forged token -> 403", (await co({ amount: 25, vt: "1.abc" })).status === 403);
  const c1 = await co({ amount: 25 }, { "user-agent": ua(128) });
  const s1 = await c1.json();
  check("checkout -> Stripe session URL", c1.status === 200 && /\/pay\/cs_test_/.test(s1.url || ""), s1);
  const sent = h.stripe.log.at(-1);
  check("Stripe got MYR 2500 sen, donate type, metadata cid/arm, return URLs",
    sent["line_items[0][price_data][currency]"] === "myr" && sent["line_items[0][price_data][unit_amount]"] === "2500" && sent.submit_type === "donate"
    && sent["metadata[cid]"] === CID && sent["metadata[arm]"] === "A-s" && sent.success_url.endsWith(`/p/${CID}/A-s?paid=1&s={CHECKOUT_SESSION_ID}`), sent);
  let last = 0;
  for (let i = 0; i < 6; i++) last = (await co({ amount: 10 + i }, { "user-agent": ua(127) })).status;
  check("6th checkout in an hour from one visitor -> 429", last === 429);
  const sessId = s1.url.split("/pay/")[1];
  const sess = h.stripe.sessions.get(sessId);

  // --- webhook ---
  const total = async () => (await (await fetch(`${BASE}/api/c/${CID}`)).json());
  check("webhook with wrong secret -> 400", (await webhook("checkout.session.completed", { ...sess, payment_status: "paid" }, { secret: "whsec_wrong" })).status === 400);
  check("webhook older than 5 min -> 400", (await webhook("checkout.session.completed", { ...sess, payment_status: "paid" }, { t: Math.floor(Date.now() / 1000) - 400 })).status === 400);
  check("unpaid completion does not count", (await webhook("checkout.session.completed", { ...sess, payment_status: "unpaid" })).status === 200 && (await total()).raised_rm === 0);
  const paidEvt = `evt_paid_${Date.now()}`;
  const w1 = await webhook("checkout.session.completed", { ...sess, payment_status: "paid" }, { id: paidEvt });
  check("paid webhook accepted", w1.status === 200 && w1.body.received, w1);
  const t1 = await total();
  check("total RM 25 from 1 donor", t1.raised_rm === 25 && t1.donors === 1, t1);
  const w2 = await webhook("checkout.session.completed", { ...sess, payment_status: "paid" }, { id: paidEvt });
  check("Stripe retry of the same event applied once", w2.body?.duplicate === true && (await total()).raised_rm === 25);
  check("webhook for a session we did not create is ignored",
    (await webhook("checkout.session.completed", { ...sess, id: "cs_test_other", payment_status: "paid", metadata: {} })).body?.ignored === "unknown session" && (await total()).raised_rm === 25);
  // second session paid through the fake checkout page (the full browser path, minus the browser)
  const c2 = await (await co({ amount: 50 }, { "user-agent": ua(126) })).json();
  const pay = await fetch(c2.url, { method: "POST", redirect: "manual" });
  check("fake checkout pays and returns to the campaign page", pay.status === 303 && pay.headers.get("location").includes(`/p/${CID}/A-s?paid=1&s=cs_test_`));
  check("total RM 75 from 2 donors", (await total()).raised_rm === 75);
  const c3 = await (await co({ amount: 30 }, { "user-agent": ua(125) })).json();
  await webhook("checkout.session.expired", { ...h.stripe.sessions.get(c3.url.split("/pay/")[1]), status: "expired" });
  check("expired session marked expired, not counted",
    d1(`SELECT status FROM donations WHERE session_id='${c3.url.split("/pay/")[1]}'`)[0].status === "expired" && (await total()).raised_rm === 75);

  // --- week 8: payment failures and recovery ---
  let expect = 75;
  const donationEvents = () => d1(`SELECT COUNT(*) n FROM events WHERE type='donation' AND cid='${CID}'`)[0].n;
  const paidRows = () => d1(`SELECT COUNT(*) n FROM donations WHERE status='paid' AND cid='${CID}'`)[0].n;
  // a session Stripe created for us whose donation row was never saved (D1 failed right after Stripe answered)
  const direct = await (await fetch(`${SECRETS.STRIPE_API_BASE}/v1/checkout/sessions`, { method: "POST",
    headers: { authorization: `Bearer ${SECRETS.STRIPE_SECRET_KEY}`, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ mode: "payment", "line_items[0][quantity]": "1", "line_items[0][price_data][currency]": "myr",
      "line_items[0][price_data][unit_amount]": "2000", "line_items[0][price_data][product_data][name]": "x",
      success_url: `${BASE}/p/${CID}/A-o?paid=1`, cancel_url: `${BASE}/p/${CID}/A-o`, "metadata[cid]": CID, "metadata[arm]": "A-o" }) })).json();
  const rec = await webhook("checkout.session.completed", { ...h.stripe.sessions.get(direct.id), status: "complete", payment_status: "paid" });
  expect += 20;
  check("paid session missing from our records is recovered from its metadata", rec.body?.recovered === true && (await total()).raised_rm === expect, rec);
  // the same payment event delivered 5 times at once
  const c4 = await (await co({ amount: 15 }, { "user-agent": ua(124) })).json();
  const s4 = { ...h.stripe.sessions.get(c4.url.split("/pay/")[1]), status: "complete", payment_status: "paid" };
  const burst = await Promise.all([1, 2, 3, 4, 5].map(() => webhook("checkout.session.completed", s4, { id: "evt_burst_1" })));
  expect += 15;
  check("same event 5x in parallel -> counted once", burst.every((x) => x.status === 200) && (await total()).raised_rm === expect, burst.map((x) => x.body));
  // two different events for one payment (completed, then async_payment_succeeded)
  await webhook("checkout.session.async_payment_succeeded", s4);
  check("second event type for the same payment -> still counted once", (await total()).raised_rm === expect);
  check("one donation event per paid donation (no doubles in the bandit data)", donationEvents() === paidRows(), { ev: donationEvents(), paid: paidRows() });
  // Stripe trouble
  const before = d1("SELECT COUNT(*) n FROM donations")[0].n;
  h.stripe.fault.fail = 1; h.stripe.fault.status = 500;
  const r500 = await co({ amount: 40 }, { "user-agent": ua(123) });
  check("Stripe 500 once -> retried with the same key, donor still gets a payment page", r500.status === 200 && /\/pay\//.test((await r500.json()).url || ""));
  h.stripe.fault.fail = 2;
  const r500b = await co({ amount: 41 }, { "user-agent": ua(122) });
  const b500 = await r500b.json();
  check("Stripe down (500 twice) -> 502 with a plain message, nothing recorded", r500b.status === 502 && /try again/.test(b500.error)
    && d1("SELECT COUNT(*) n FROM donations")[0].n === before + 1, b500);
  h.stripe.fault.slow = 1; h.stripe.fault.delayMs = 2500;
  const t0 = Date.now();
  const rslow = await co({ amount: 42 }, { "user-agent": ua(121) });
  check("Stripe slower than the time limit -> second try answers (same session key)", rslow.status === 200 && Date.now() - t0 < 6000, { status: rslow.status, ms: Date.now() - t0 });
  h.stripe.fault.status = 400; h.stripe.fault.fail = 1;
  const callsBefore = h.stripe.calls();
  const r400 = await co({ amount: 43 }, { "user-agent": ua(120) });
  check("Stripe 400 (our mistake) is not retried", r400.status === 502 && h.stripe.calls() === callsBefore + 1);
  h.stripe.fault.status = 500;
  // oversized or malformed requests
  check("oversized view proof -> 413", (await postJson("/api/view", { cid: CID, arm: "A-s", vt: "x".repeat(3000) })).status === 413);
  check("oversized webhook -> 413", (await post("/stripe/webhook", "x".repeat(70000), { "content-type": "application/json" })).status === 413);
  check("oversized campaign upload -> 413", (await post("/api/campaigns", new Blob([new Uint8Array(400 * 1024)]), { ...CC, "content-type": "multipart/form-data; boundary=x" })).status === 413);
  check("photo over 128 KB -> 413", (await post("/api/campaigns", form({ ...META, cid: "pawbig23" }, Buffer.concat([PHOTO, Buffer.alloc(140 * 1024)])), CC)).status === 413);
  check("checkout with a JSON array body -> 400", (await postJson("/api/checkout", [1, 2])).status === 400);
  check("checkout with broken JSON -> 400", (await post("/api/checkout", "{oops", { "content-type": "application/json" })).status === 400);

  // --- coach events, bandit cron ---
  const now = Math.floor(Date.now() / 60000) * 60;
  const ev = (o) => ({ v: 1, cid: CID, ts: now, ...o });
  const pe = await (await postJson("/e", [ev({ type: "coach_run", risk_band: "high", n_suggestions: 2, n_photos: 3 }),
    ev({ type: "donation", layout: "A", cover: "suggested", amount_bucket: 6 }), ev({ type: "link_open", layout: "A", cover: "suggested" })])).json();
  check("page may not send server-only events (donation, link_open)", pe.stored === 1, pe);
  // week 9: card message = template style id, never the text itself
  const pc = await (await postJson("/e", [ev({ type: "card_render", layout: "A", cover: "suggested", copy: "tpl_help", size: "portrait" }),
    ev({ type: "card_render", layout: "B", cover: "original", copy: "Max can go home fee-free.", size: "portrait" })])).json();
  const cq = d1("SELECT SUM(copy = 'tpl_help') AS tpl, SUM(copy LIKE 'Max%') AS txt FROM events")[0];
  check("copy field: template id stored, free text refused", pc.stored === 1 && cq.tpl === 1 && !cq.txt, { pc, cq });
  // seed 3-day-old shares so the 48 h reward window is complete: high band, A-s shared 10x / 7 opened, B-o 10x / 2 opened
  const old = now - 3 * 86400;
  const rows = [];
  for (let i = 0; i < 10; i++) {
    const cid = `seed${"abcdefghjk"[i]}a${"23456789ab"[i]}x`.slice(0, 8);
    rows.push(`(1,'coach_run','${cid}',${old},'high',NULL,NULL)`, `(1,'card_share','${cid}',${old},NULL,'A','suggested')`,
      `(1,'card_share','${cid}',${old},NULL,'B','original')`);
    if (i < 7) rows.push(`(1,'link_open','${cid}',${old + 3600},NULL,'A','suggested')`);
    if (i < 2) rows.push(`(1,'link_open','${cid}',${old + 3600},NULL,'B','original')`);
    if (i === 9) rows.push(`(1,'link_open','${cid}',${old + 4 * 86400},NULL,'B','original')`); // after the window: not a reward
  }
  d1(`INSERT INTO events (v,type,cid,ts,risk_band,layout,cover) VALUES ${rows.join(",")}`);
  await fetch(`${BASE}/__scheduled?cron=17+*+*+*+*`);
  await sleep(500);
  const arms = await (await fetch(`${BASE}/arms`)).json();
  // reward per share = min(opens, 10) / 10: A-s 7 shares x 1 open -> 0.7 of 10 shares; B-o 2 opens in window -> 0.2
  check("cron: high band posterior A|suggested = Beta(1.7, 10.3)", arms.high?.["A|suggested"]?.a === 1.7 && arms.high["A|suggested"].b === 10.3, arms.high);
  check("cron: open after the 48 h window is not a reward (B|original = Beta(1.2, 10.8))", arms.high?.["B|original"]?.a === 1.2 && arms.high["B|original"].b === 10.8);
  check("cron: low band borrows pooled prior (A|suggested mean > B|original mean)",
    arms.low && arms.low["A|suggested"].a / (arms.low["A|suggested"].a + arms.low["A|suggested"].b) > arms.low["B|original"].a / (arms.low["B|original"].a + arms.low["B|original"].b), arms.low);

  await fetch(`${BASE}/__scheduled?cron=17+*+*+*+*`); await sleep(500);
  check("second cron run does not count the same shares twice", JSON.stringify(await (await fetch(`${BASE}/arms`)).json()) === JSON.stringify(arms));

  // --- privacy checks on what is stored ---
  const dump = JSON.stringify([d1("SELECT * FROM events"), d1("SELECT * FROM hits"), d1("SELECT * FROM donations"), d1("SELECT * FROM seen"), d1("SELECT * FROM rl")]);
  check("measurement tables contain no pet name, message, UA or IP",
    !dump.includes("Milo") && !dump.includes("walks") && !/Mozilla|Android|curl|python|127\.0\.0\.1/.test(dump));
  const hits = d1(`SELECT cls, SUM(n) n FROM hits WHERE cid='${CID}' GROUP BY cls ORDER BY cls`);
  check("non-counted requests tallied as bot / rejected / repeat (people are link_open events)",
    hits.some((x) => x.cls === "bot") && hits.some((x) => x.cls === "rejected") && hits.some((x) => x.cls === "repeat") && !hits.some((x) => x.cls === "human" || x.cls === "browser"), hits);

  // --- week 8: retention (pages close after 90 days; photos and text deleted) ---
  const OLD = "pawold23", EDGE = "pawedg23";
  const oldRes = await post("/api/campaigns", form({ ...META, cid: OLD }), CC);
  const oldCreated = await oldRes.json();
  check("create two more campaigns", oldRes.status === 201 && (await post("/api/campaigns", form({ ...META, cid: EDGE }), CC)).status === 201);
  const O = await (await fetch(`${BASE}/p/${OLD}/A-s`, { headers: BROWSER })).text();
  check("live page says when it closes", /This page closes on \d{1,2} [A-Z][a-z]{2} \d{4}/.test(O));
  const ovt = (O.match(/data-vt="([^"]+)"/) || [])[1];
  const oc = await (await postJson("/api/checkout", { cid: OLD, arm: "A-s", vt: ovt, visible_ms: 2000, amount: 30 }, { "user-agent": ua(119) })).json();
  // pretend time passed: OLD was created 91 days ago, EDGE 89 days ago
  d1(`UPDATE campaigns SET created_ts = created_ts - ${91 * 86400} WHERE cid = '${OLD}'`);
  d1(`UPDATE campaigns SET created_ts = created_ts - ${89 * 86400} WHERE cid = '${EDGE}'`);
  const lazy = await fetch(`${BASE}/p/${OLD}/A-s`, { headers: BROWSER });
  check("page closes on time even before the hourly job runs (410)", lazy.status === 410 && !(await lazy.text()).includes("Milo"));
  check("photo of a closed page is not served even before the job runs", (await fetch(`${BASE}/img/${OLD}/suggested`)).status === 404);
  check("closed campaign refuses new donations (410)",
    (await postJson("/api/checkout", { cid: OLD, arm: "A-s", vt: ovt, visible_ms: 2000, amount: 30 }, { "user-agent": ua(118) })).status === 410);
  const imgEdge = await fetch(`${BASE}/img/${EDGE}/suggested`);
  const maxAge = Number((imgEdge.headers.get("cache-control") || "").match(/max-age=(\d+)/)?.[1]);
  check("photo cache time never runs past the closing time", imgEdge.status === 200 && maxAge <= 86400 && maxAge > 0, imgEdge.headers.get("cache-control"));
  const j1 = await (await fetch(`${BASE}/__meter/cron`)).json();
  check("hourly job closes the 91-day page only", j1.jobs?.expire?.ended === 1, j1.jobs);
  check("its photos are deleted from the database", d1(`SELECT COUNT(*) n FROM photos WHERE cid='${OLD}'`)[0].n === 0);
  const orow = d1(`SELECT name, facts, message, target, status FROM campaigns WHERE cid='${OLD}'`)[0];
  check("its name, facts, message and listing link are deleted", orow.status === "ended" && !orow.name && !orow.facts && !orow.message && orow.target === null, orow);
  check("the 89-day page stays open with its photo", (await fetch(`${BASE}/p/${EDGE}/A-s`, { headers: BROWSER })).status === 200
    && d1(`SELECT COUNT(*) n FROM photos WHERE cid='${EDGE}'`)[0].n === 1);
  // a donor who started paying before the page closed finishes afterwards: the money is still recorded
  const opay = await fetch(oc.url, { method: "POST", redirect: "manual" });
  const ot = await (await fetch(`${BASE}/api/c/${OLD}`)).json();
  check("payment started before closing and finished after it is still recorded", opay.status === 303 && ot.raised_rm === 30 && ot.ended === true, ot);
  const endedHtml = await (await fetch(`${BASE}/p/${OLD}/B-o`, { headers: BROWSER })).text();
  check("closed page shows the total, no photo, no script", endedHtml.includes("RM 30 from 1 donor") && !endedHtml.includes("<img") && !endedHtml.includes("<script"));
  check("second run of the job changes nothing", (await (await fetch(`${BASE}/__meter/cron`)).json()).jobs?.expire?.ended === 0);
  check("rescuer can still delete a closed page", (await fetch(`${BASE}/api/campaigns/${OLD}`, { method: "DELETE", headers: { origin: ORIGIN, "x-edit-token": oldCreated.edit_token } })).status === 200
    && (await fetch(`${BASE}/p/${OLD}/A-s`, { headers: BROWSER })).status === 404);
  // one part of the hourly job failing does not stop the others
  d1("ALTER TABLE bandit_state RENAME TO bandit_state_off");
  d1(`UPDATE campaigns SET created_ts = created_ts - ${2 * 86400} WHERE cid = '${EDGE}'`);
  const j2 = await (await fetch(`${BASE}/__meter/cron`)).json();
  d1("ALTER TABLE bandit_state_off RENAME TO bandit_state");
  check("bandit step fails -> retention and cleanup still run", Boolean(j2.jobs?.bandit?.error) && j2.jobs?.expire?.ended === 1 && j2.jobs?.housekeeping?.ok === true, j2.jobs);
  check("health reports the retention period", (await (await fetch(`${BASE}/api/health`)).json()).retention_days === 90);

  // --- delete ---
  check("delete with wrong edit token -> 404", (await fetch(`${BASE}/api/campaigns/${CID}`, { method: "DELETE", headers: { origin: ORIGIN, "x-edit-token": "nope" } })).status === 404);
  const del = await fetch(`${BASE}/api/campaigns/${CID}`, { method: "DELETE", headers: { origin: ORIGIN, "x-edit-token": created.edit_token } });
  check("delete with edit token removes page and photos", del.status === 200 && (await fetch(`${BASE}/p/${CID}/A-s`, { headers: BROWSER })).status === 404
    && (await fetch(`${BASE}/img/${CID}/suggested`)).status === 404);
  const home = await fetch(`${BASE}/`);
  const homeHtml = await home.text();
  check("coach page served from the same origin, marked for the backend, CSP kept",
    home.status === 200 && homeHtml.includes('data-backend="1"') && (home.headers.get("content-security-policy") || "").includes("script-src"),
    { status: home.status, csp: home.headers.get("content-security-policy") });
} catch (e) {
  check(`unexpected error: ${e.message}`, false, String(e.stack).slice(0, 500));
} finally {
  stop(h);
}
const pass = results.filter((r) => r.ok).length;
fs.writeFileSync(path.join(ROOT, "outputs/fund_e2e.json"), JSON.stringify({ pass, fail: results.length - pass, results }, null, 1));
console.log(`pass=${pass} fail=${results.length - pass}`);
process.exit(results.length === pass ? 0 : 1);
