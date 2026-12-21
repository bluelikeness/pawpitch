// Unit checks for workers/fund/src/stripe.mjs and bot.mjs (no network). Usage: node workers/fund/test/unit.mjs
import crypto from "node:crypto";
import fs from "node:fs";
import { isTestKey, formEncode, verifyWebhook, signPayload, amountBucket, createCheckoutSession, checkoutParams } from "../src/stripe.mjs";
import { makeViewToken, checkViewProof, visitorKey } from "../src/bot.mjs";

const res = [];
const check = (n, ok, got) => { res.push({ n, ok: !!ok }); console.log(`${ok ? "PASS" : "FAIL"} ${n}${ok ? "" : " -> " + JSON.stringify(got)}`); };

check("test keys accepted", isTestKey("sk_test_abc123") && isTestKey("rk_test_abc123"));
check("live keys refused", !isTestKey("sk_live_abc123") && !isTestKey("rk_live_abc123") && !isTestKey("") && !isTestKey(undefined));
let threw = "";
try { await createCheckoutSession({ STRIPE_SECRET_KEY: "sk_live_abc123" }, {}, "k"); } catch (e) { threw = e.message; }
check("checkout refuses to call Stripe with a live key", /live keys are refused/.test(threw), threw);
const enc = formEncode(checkoutParams({ cid: "abcd2345", arm: "B-s", amount: 25, petName: "Milo & Co", origin: "https://x.test" }));
check("form encoding uses Stripe bracket keys", enc.includes("line_items%5B0%5D%5Bprice_data%5D%5Bunit_amount%5D=2500") && enc.includes("metadata%5Bcid%5D=abcd2345")
  && enc.includes("product_data%5D%5Bname%5D=Donation%20for%20Milo%20%26%20Co"), enc);
const secret = "whsec_test123", raw = '{"id":"evt_1"}', t = 1766300000;
const nodeSig = crypto.createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex");
check("webhook signature matches Stripe's scheme (Node crypto reference)", (await signPayload(secret, t, raw)) === nodeSig);
check("valid signature accepted", (await verifyWebhook(secret, `t=${t},v1=${nodeSig}`, raw, t + 10)).ok);
check("one of several v1 signatures may match (secret rotation)", (await verifyWebhook(secret, `t=${t},v1=${"0".repeat(64)},v1=${nodeSig}`, raw, t)).ok);
check("tampered body rejected", !(await verifyWebhook(secret, `t=${t},v1=${nodeSig}`, raw + " ", t)).ok);
check("replay after 5 min rejected", (await verifyWebhook(secret, `t=${t},v1=${nodeSig}`, raw, t + 301)).reason === "stale");
check("amount buckets", [0, 5, 10, 25, 50, 100, 250, 900].map(amountBucket).join() === "0,1,2,3,4,5,6,6");
const vt = await makeViewToken("s", "abcd2345", "A-s", 1000);
check("view proof ok after 1.5 s", (await checkViewProof("s", { cid: "abcd2345", arm: "A-s", vt, visible_ms: 1600 }, 2600)).ok);
check("view proof expires after 30 min", (await checkViewProof("s", { cid: "abcd2345", arm: "A-s", vt, visible_ms: 1600 }, 1000 + 31 * 60000)).reason === "expired");
const k1 = await visitorKey("s", "1.2.3.4", "ua", 0), k2 = await visitorKey("s", "1.2.3.4", "ua", 86400000);
check("visitor key changes every day (no cross-day linking)", k1.key !== k2.key && k1.key.length === 22);
// week 8: retry only transient D1 errors, and only a few times
const { withRetry, isTransient } = await import("../src/resilience.mjs");
let calls = 0;
const v = await withRetry(async () => { if (++calls < 3) throw new Error("D1_ERROR: Network connection lost."); return "ok"; }, { baseMs: 1 });
check("transient D1 error retried until it works", v === "ok" && calls === 3, calls);
calls = 0; let msg = "";
try { await withRetry(async () => { calls++; throw new Error("D1_ERROR: UNIQUE constraint failed"); }, { baseMs: 1 }); } catch (e) { msg = e.message; }
check("non-transient error (constraint) not retried", calls === 1 && /UNIQUE/.test(msg), calls);
calls = 0;
try { await withRetry(async () => { calls++; throw new Error("Network connection lost"); }, { baseMs: 1 }); } catch {}
check("gives up after 3 tries", calls === 3 && isTransient(new Error("D1 DB overloaded")), calls);
const pass = res.filter((r) => r.ok).length;
fs.writeFileSync(new URL("../../../outputs/fund_unit.json", import.meta.url), JSON.stringify({ pass, fail: res.length - pass, res }, null, 1));
console.log(`pass=${pass} fail=${res.length - pass}`);
process.exit(pass === res.length ? 0 : 1);
