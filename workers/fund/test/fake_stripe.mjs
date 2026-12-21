// Local stand-in for the two Stripe pieces the Worker uses: POST /v1/checkout/sessions and the webhook it sends
// after payment. It is NOT Stripe: it checks the request the way Stripe documents it (form encoding, test key,
// MYR amount >= RM 2, success/cancel URLs) and signs webhooks with the same scheme (t=..,v1=HMAC-SHA256("t.body")).
// A real Stripe test-mode run needs a Stripe account (team decision); see docs/fundraising-flow.md.
import http from "node:http";
import crypto from "node:crypto";

export function sign(secret, t, raw) { return crypto.createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex"); }

export function startFakeStripe({ port = 12111, webhookUrl, webhookSecret }) {
  const sessions = new Map(), idem = new Map(), log = [];
  // week 8 fault injection: the next `fail` session requests answer `status`; the next `slow` ones wait `delayMs` first
  const fault = { fail: 0, status: 500, slow: 0, delayMs: 0 };
  let calls = 0;
  const parseForm = (s) => Object.fromEntries(new URLSearchParams(s));
  const send = (res, code, obj, h = {}) => { res.writeHead(code, { "content-type": "application/json", ...h }); res.end(JSON.stringify(obj)); };
  const err = (res, code, message) => send(res, code, { error: { type: "invalid_request_error", message } });

  async function postWebhook(type, s, { id = `evt_${crypto.randomBytes(8).toString("hex")}`, t = Math.floor(Date.now() / 1000), secret = webhookSecret } = {}) {
    const raw = JSON.stringify({ id, object: "event", type, livemode: false, created: t, data: { object: s } });
    const r = await fetch(webhookUrl, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": `t=${t},v1=${sign(secret, t, raw)}` }, body: raw });
    return { status: r.status, body: await r.json().catch(() => null), id };
  }

  const server = http.createServer(async (req, res) => {
    let body = ""; for await (const c of req) body += c;
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    if (req.method === "POST" && url.pathname === "/v1/checkout/sessions") {
      calls++;
      if (fault.slow > 0) { fault.slow--; await new Promise((r) => setTimeout(r, fault.delayMs)); }
      if (fault.fail > 0) { fault.fail--; return err(res, fault.status, "injected failure"); }
      const auth = req.headers.authorization || "";
      if (!/^Bearer sk_test_/.test(auth)) return err(res, 401, "Invalid API Key provided");
      if (req.headers["content-type"] !== "application/x-www-form-urlencoded") return err(res, 400, "form encoding expected");
      const key = req.headers["idempotency-key"];
      if (key && idem.has(key)) return send(res, 200, idem.get(key));
      const f = parseForm(body);
      log.push(f);
      const amt = Number(f["line_items[0][price_data][unit_amount]"]);
      if (f.mode !== "payment") return err(res, 400, "mode");
      if (f["line_items[0][price_data][currency]"] !== "myr") return err(res, 400, "currency");
      if (!Number.isInteger(amt) || amt < 200) return err(res, 400, "Amount must be at least RM 2.00");
      if (!f["line_items[0][price_data][product_data][name]"] || f["line_items[0][quantity]"] !== "1") return err(res, 400, "line item");
      if (!/^https?:\/\//.test(f.success_url || "") || !/^https?:\/\//.test(f.cancel_url || "")) return err(res, 400, "urls");
      const id = `cs_test_${crypto.randomBytes(12).toString("hex")}`;
      const s = { id, object: "checkout.session", livemode: false, mode: "payment", status: "open", payment_status: "unpaid",
        amount_total: amt, currency: "myr", client_reference_id: f.client_reference_id,
        metadata: { cid: f["metadata[cid]"], arm: f["metadata[arm]"] }, success_url: f.success_url, cancel_url: f.cancel_url,
        url: `http://127.0.0.1:${port}/pay/${id}` };
      sessions.set(id, s); if (key) idem.set(key, s);
      return send(res, 200, s);
    }
    const m = url.pathname.match(/^\/pay\/(cs_test_[0-9a-f]+)$/);
    if (m && sessions.has(m[1])) {
      const s = sessions.get(m[1]);
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "text/html" });
        return res.end(`<!DOCTYPE html><title>Fake Stripe Checkout</title><link rel="icon" href="data:,"><h1>Fake Stripe Checkout (local test)</h1>
          <p>RM ${(s.amount_total / 100).toFixed(2)}</p><form method="post"><button id="pay">Pay with test card 4242</button></form>
          <a id="cancel" href="${s.cancel_url}">Cancel</a>`);
      }
      s.status = "complete"; s.payment_status = "paid";
      const w = await postWebhook("checkout.session.completed", s);
      log.push({ webhook: w.status });
      res.writeHead(303, { location: s.success_url.replace("{CHECKOUT_SESSION_ID}", s.id) });
      return res.end();
    }
    if (url.pathname === "/__log") return send(res, 200, log);
    res.writeHead(404); res.end();
  });
  return new Promise((ok) => server.listen(port, "127.0.0.1", () => ok({ server, sessions, log, postWebhook, fault, calls: () => calls,
    close: () => { server.closeAllConnections?.(); server.close(); } })));
}
