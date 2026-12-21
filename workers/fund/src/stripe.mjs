// Stripe Checkout (test mode only) for campaign donations. No SDK: two plain REST calls plus webhook verification
// with Web Crypto, so it runs inside a Worker with no dependencies.
// Test-mode guard: the Worker refuses any key that is not a test key, so this prototype can never move real money.

export const CURRENCY = "myr";
export const MIN_AMOUNT = 5;      // RM; Stripe's own minimum for MYR is RM 2
export const MAX_AMOUNT = 5000;   // RM; anything larger should go through the shelter directly
export const SIG_TOLERANCE_S = 300;

export function isTestKey(k) { return typeof k === "string" && /^(sk|rk)_test_[A-Za-z0-9]+$/.test(k); }

// Stripe wants application/x-www-form-urlencoded with bracketed keys.
export function formEncode(obj, prefix = "", out = []) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === "object") formEncode(v, key, out);
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
  }
  return out.join("&");
}

export function checkoutParams({ cid, arm, amount, petName, origin }) {
  const back = `${origin}/p/${cid}/${arm}`;
  return {
    mode: "payment",
    submit_type: "donate",
    client_reference_id: cid,
    line_items: { 0: { quantity: 1, price_data: { currency: CURRENCY, unit_amount: Math.round(amount * 100),
      product_data: { name: `Donation for ${petName || "a rescue pet"} (PawPitch test)` } } } },
    success_url: `${back}?paid=1&s={CHECKOUT_SESSION_ID}`,
    cancel_url: `${back}?cancelled=1`,
    metadata: { cid, arm },
    payment_intent_data: { metadata: { cid, arm } },
  };
}

// Week 8: each attempt has a time limit, and a network error, timeout, 429 or 5xx is retried once with the SAME
// idempotency key, so Stripe returns the same session instead of making a second one. 4xx errors are not retried.
export async function createCheckoutSession(env, params, idempotencyKey) {
  if (!isTestKey(env.STRIPE_SECRET_KEY)) throw new Error("Stripe test key missing (live keys are refused in this prototype)");
  const timeoutMs = Number(env.STRIPE_TIMEOUT_MS) || 8000, tries = 2;
  let lastErr;
  for (let i = 1; i <= tries; i++) {
    let r;
    try {
      r = await fetch(`${env.STRIPE_API_BASE || "https://api.stripe.com"}/v1/checkout/sessions`, {
        method: "POST",
        headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, "content-type": "application/x-www-form-urlencoded",
          "idempotency-key": idempotencyKey },
        body: formEncode(params),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) { lastErr = new Error(`stripe unreachable: ${e.name === "TimeoutError" ? "timeout" : e.message}`); continue; }
    const body = await r.json().catch(() => ({}));
    if (r.status === 429 || r.status >= 500) { lastErr = new Error(`stripe ${r.status}`); if (i < tries) await new Promise((ok) => setTimeout(ok, 300)); continue; }
    if (!r.ok) throw new Error(`stripe ${r.status}: ${body?.error?.message || "error"}`);
    if (body.livemode) throw new Error("live-mode session refused");
    if (!body.id || !body.url) throw new Error("stripe: session without id/url");
    return body; // {id, url, ...}
  }
  throw lastErr;
}

// Stripe-Signature: t=<unix>,v1=<hex hmac>[,v1=...]; signed payload is "<t>.<raw body>"; key is the whsec_ string.
const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
export async function signPayload(secret, t, raw) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(`${t}.${raw}`)));
}
function eq(a, b) { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; }

export async function verifyWebhook(secret, header, raw, nowS = Math.floor(Date.now() / 1000)) {
  if (!secret || !header) return { ok: false, reason: "missing" };
  const parts = header.split(",").map((p) => p.trim().split("="));
  const t = Number(parts.find(([k]) => k === "t")?.[1]);
  const sigs = parts.filter(([k]) => k === "v1").map(([, v]) => v);
  if (!Number.isFinite(t) || !sigs.length) return { ok: false, reason: "malformed" };
  if (Math.abs(nowS - t) > SIG_TOLERANCE_S) return { ok: false, reason: "stale" };
  const want = await signPayload(secret, t, raw);
  if (!sigs.some((s) => eq(s, want))) return { ok: false, reason: "signature" };
  return { ok: true, reason: "ok" };
}

// Donation amount -> coarse bucket stored with events (amounts themselves stay only in the donations table).
export function amountBucket(rm) {
  const edges = [10, 25, 50, 100, 250];
  let b = 1;
  for (const e of edges) if (rm >= e) b++;
  return rm > 0 ? b : 0; // 1: <10, 2: 10-24, 3: 25-49, 4: 50-99, 5: 100-249, 6: >=250
}
