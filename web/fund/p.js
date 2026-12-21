// Campaign page script (static asset). See docs/fundraising-flow.md.
(() => {
  const m = document.getElementById("campaign"); if (!m) return;
  const cid = m.dataset.cid, arm = m.dataset.arm, vt = m.dataset.vt;
  let visible = 0, last = document.visibilityState === "visible" ? performance.now() : null, sent = false;
  const tick = () => { if (last != null) { const n = performance.now(); visible += n - last; last = n; } };
  document.addEventListener("visibilitychange", () => { tick(); last = document.visibilityState === "visible" ? performance.now() : null; });
  const key = "pp_seen_" + cid + "_" + arm;
  const send = () => {
    tick(); if (sent || visible < 1500) return;
    sent = true;
    try { if (sessionStorage.getItem(key)) return; sessionStorage.setItem(key, "1"); } catch (e) {}
    fetch("/api/view", { method: "POST", headers: { "content-type": "application/json" }, keepalive: true,
      body: JSON.stringify({ cid, arm, vt, visible_ms: Math.round(visible), webdriver: navigator.webdriver === true }) }).catch(() => {});
  };
  const timer = setInterval(() => { send(); if (sent) clearInterval(timer); }, 500);
  const err = document.getElementById("err");
  const buttons = () => document.querySelectorAll("#donate button");
  let busy = false;
  // week 8: one payment start at a time (all buttons off), a time limit, and plain messages for each failure
  const go = async (amt) => {
    if (busy) return;
    err.hidden = true;
    const n = Number(amt);
    if (!Number.isInteger(n) || n < 5 || n > 5000) { err.textContent = "Please enter a whole amount between RM 5 and RM 5000."; err.hidden = false; return; }
    busy = true; buttons().forEach((b) => { b.disabled = true; });
    tick();
    const ctl = new AbortController(), timer2 = setTimeout(() => ctl.abort(), 25000);
    try {
      let r;
      try {
        r = await fetch("/api/checkout", { method: "POST", headers: { "content-type": "application/json" }, signal: ctl.signal,
          body: JSON.stringify({ cid, arm, vt, amount: n, visible_ms: Math.round(visible), webdriver: navigator.webdriver === true }) });
      } catch (e) {
        throw new Error(e.name === "AbortError" ? "The payment service is slow to answer. Please try again." : "No connection. Please check your internet and try again.");
      }
      const b = await r.json().catch(() => ({}));
      if (r.status === 410) { const d = document.getElementById("donate"); if (d) d.innerHTML = '<p class="closed">This campaign has ended. Thank you!</p>'; return; }
      if (!r.ok || !b.url) throw new Error(b.error || "Could not start the payment. Please try again.");
      location.assign(b.url);
    } catch (e) {
      err.textContent = e.message; err.hidden = false;
      busy = false; buttons().forEach((b) => { b.disabled = false; });
    } finally { clearTimeout(timer2); }
  };
  document.querySelectorAll("[data-amt]").forEach((b) => b.addEventListener("click", () => go(b.dataset.amt)));
  const give = document.getElementById("give");
  if (give) give.addEventListener("click", () => go(document.getElementById("amt").value.trim()));
  // coming back with the browser's Back button from Stripe: the page may be restored from cache with buttons off
  window.addEventListener("pageshow", (e) => { if (e.persisted) { busy = false; buttons().forEach((b) => { b.disabled = false; }); } });
  if (new URLSearchParams(location.search).get("paid") === "1") {
    let tries = 0;
    const poll = async () => {
      const r = await fetch("/api/c/" + cid).then((x) => (x.ok ? x.json() : null)).catch(() => null);
      if (r && Number.isFinite(r.raised_rm)) { document.getElementById("rs").textContent = "RM " + r.raised_rm; document.getElementById("bar").value = Math.min(r.raised_rm, r.goal_rm);
        document.getElementById("dn").textContent = r.donors + " donor" + (r.donors === 1 ? "" : "s"); }
      if (++tries < 5) setTimeout(poll, 2000);
    };
    poll();
  }
})();
