// Campaign page (server-rendered, no framework). The share link on a card points here: /p/<cid>/<arm>.
// Layout follows the card variant (A: photo on top, B: full-bleed photo) so the page matches what was shared.
// All rescuer text is HTML-escaped; the page carries no third-party scripts, fonts or trackers.

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

export const PAGE_CSP = "default-src 'none'; img-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; "
  + "form-action 'none'; base-uri 'none'; frame-ancestors 'none'";

// Dates are shown in Malaysia time, e.g. "21 Mar 2027".
export const fmtDate = (ts) => new Date(ts * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kuala_Lumpur" });

export const SIM_CSP = PAGE_CSP.replace("form-action 'none'", "form-action 'self'");

export function campaignPage({ c, arm, origin, vt, raised, donors, testMode = true, simulated = false, flash = "", endsTs = null }) {
  const cover = arm.endsWith("-s") ? "suggested" : "original";
  const layout = arm[0];
  const img = `/img/${c.cid}/${cover}`;
  const pct = c.goal_rm > 0 ? Math.min(100, Math.round((100 * raised) / c.goal_rm)) : 0;
  const title = esc(c.name);
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · PawPitch</title>
<meta property="og:type" content="website">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${esc(c.facts)}">
<meta property="og:image" content="${esc(origin + img)}">
<meta property="og:url" content="${esc(`${origin}/p/${c.cid}/${arm}`)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="robots" content="noindex">
<link rel="stylesheet" href="/fund/p.css">
<link rel="icon" href="/fund/favicon.svg" type="image/svg+xml">
</head>
<body class="layout-${layout}">
<main id="campaign" data-cid="${c.cid}" data-arm="${arm}" data-vt="${esc(vt)}">
  ${simulated ? '<div class="test">Demo — donations on this page are simulated test payments. No real money moves and no card details are asked for.</div>'
    : testMode ? '<div class="test">Test mode — donations use Stripe test cards. No real money moves.</div>' : ""}
  <div class="hero"><img src="${img}" alt="Photo of ${title}" width="1080" height="1080">
    ${layout === "B" ? `<div class="over"><h1>${title}</h1><p class="facts">${esc(c.facts)}</p></div>` : ""}</div>
  <div class="body">
    ${layout === "A" ? `<h1>${title}</h1><p class="facts">${esc(c.facts)}</p>` : ""}
    ${c.message ? `<p class="msg">${esc(c.message)}</p>` : ""}
    ${flash ? `<p class="flash" id="flash">${esc(flash)}</p>` : ""}
    <div class="goal"><progress id="bar" max="${c.goal_rm}" value="${Math.min(raised, c.goal_rm)}">${pct}%</progress>
      <p><b id="rs">RM ${raised}</b> raised of RM ${c.goal_rm} goal · <span id="dn">${donors} donor${donors === 1 ? "" : "s"}</span></p></div>
    ${c.status === "open" ? `<div class="donate" id="donate">
      <p class="lbl">Donate to ${title}'s care</p>
      <div class="amts"><button data-amt="10">RM 10</button><button data-amt="25">RM 25</button><button data-amt="50">RM 50</button></div>
      <div class="custom"><label for="amt">Other amount (RM)</label><input id="amt" inputmode="numeric" pattern="[0-9]*" maxlength="4">
        <button id="give">Donate</button></div>
      <p class="err" id="err" hidden></p>
    </div>` : '<p class="closed">This campaign is closed. Thank you!</p>'}
    ${c.target ? `<p><a class="listing" href="${esc(c.target)}" rel="noopener">See ${title}'s adoption listing</a></p>` : ""}
    <p class="fine">${simulated ? "Donations here are simulated for the demo; in production they would be handled by Stripe, and PawPitch would never see card details."
      : "Payments are handled by Stripe; PawPitch never sees card details."}
      This page counts visits without cookies and without storing your IP address (<a href="/privacy.html">privacy</a>).
      PawPitch is an independent prototype for a Kaggle hackathon, not an official PetFinder.my service.
      ${endsTs ? `This page closes on ${fmtDate(endsTs)}; its photos and text are deleted then.` : ""}</p>
  </div>
</main>
<script src="/fund/p.js" defer></script>
</body></html>`;
}

// Page CSS, script and icon are static files in web/fund/ (free static-asset requests, not Worker requests).

// Shown (HTTP 410) after the retention period: the pet's photo, name and message are already deleted, so the page
// says only that the fundraiser ended and what it raised. No script: nothing is counted on a closed page.
export function endedPage({ raised, donors, endedTs }) {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Fundraiser ended · PawPitch</title>
<meta name="robots" content="noindex">
<link rel="stylesheet" href="/fund/p.css">
<link rel="icon" href="/fund/favicon.svg" type="image/svg+xml">
</head>
<body>
<main id="ended">
  <div class="body">
    <h1>This fundraiser has ended</h1>
    <p class="closed">It closed on ${fmtDate(endedTs)}${raised > 0 ? ` after raising RM ${Number(raised)} from ${Number(donors)} donor${donors === 1 ? "" : "s"}` : ""}. Thank you!</p>
    <p>Campaign pages are kept for 3 months. After that the photos and text are deleted.</p>
    <p class="fine">PawPitch is an independent prototype for a Kaggle hackathon, not an official PetFinder.my service.</p>
  </div>
</main>
</body></html>`;
}

// Simulated checkout (PAYMENTS_MODE = "simulated", team decision 2026-12-21: no Stripe account, so the public demo
// uses a test payment screen). It stands in for Stripe's hosted Checkout page; the payment it confirms goes through
// the same signed-webhook code as a real Stripe event.
export function simCheckoutPage({ id, name, amount, back }) {
  const n = esc(name || "a rescue pet");
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Test payment · PawPitch</title>
<meta name="robots" content="noindex">
<link rel="stylesheet" href="/fund/p.css">
<link rel="icon" href="/fund/favicon.svg" type="image/svg+xml">
</head>
<body>
<main id="sim">
  <div class="test">TEST PAYMENT SCREEN — simulated. No real money moves and no card details are asked for.</div>
  <div class="body">
    <h1>Donate RM ${Number(amount)}</h1>
    <p>to ${n}'s care (PawPitch demo)</p>
    <form method="post" action="/sim/checkout/${esc(id)}">
      <button name="action" value="pay" class="paybtn">Pay RM ${Number(amount)} (simulated)</button>
      <button name="action" value="cancel" class="secondary">Cancel</button>
    </form>
    <p class="fine">In production this step is Stripe Checkout (cards, FPX, GrabPay). This demo has no Stripe account,
      so the payment is simulated: pressing Pay records a test donation the same way a Stripe payment confirmation would.
      <a href="${esc(back)}">Back to the campaign</a> · <a href="/privacy.html">privacy</a></p>
  </div>
</main>
</body></html>`;
}

export function simMessagePage(text, back) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Test payment · PawPitch</title><meta name="robots" content="noindex"><link rel="stylesheet" href="/fund/p.css"></head>
<body><main id="sim"><div class="body"><p>${esc(text)}</p>${back ? `<p><a href="${esc(back)}">Back to the campaign</a></p>` : ""}</div></main></body></html>`;
}
