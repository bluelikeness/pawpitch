"""Full-flow check against the PUBLIC deployment (real Chrome, real Cloudflare Worker + D1, simulated payments).

coach page (collection notice, template card message) -> publish a campaign page (creator code) -> coach events reach
the server -> a person opens the tracked link (counted once) -> link-preview bot and default automation are NOT
counted -> donate RM 25 on the simulated payment screen -> total updates -> delete the page with the delete code
on /delete -> page is gone. Afterwards the test's own rows are removed from the database so the bandit and the
counts only hold real use. Photos are the synthetic outputs/perf_*.jpg (no competition data).

Usage: python -I workers/fund/test/public_check.py [BASE]  -> outputs/fund_public_check.json, outputs/ui_public_*.png
"""
import json
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[3]
FUND = ROOT / "workers" / "fund"
OUT = ROOT / "outputs"
BASE = (sys.argv[1] if len(sys.argv) > 1 else "https://pawpitch-fund.bluelikeness.workers.dev").rstrip("/")
CODE = json.loads((FUND / ".secrets.prod.json").read_text())["CREATOR_CODE"]
PHONE_UA = ("Mozilla/5.0 (Linux; Android 13; SM-A145F) AppleWebKit/537.36 (KHTML, like Gecko) "
            "Chrome/131.0.0.0 Mobile Safari/537.36")


def wait_js(page, expr, timeout_ms):
    t_end = time.time() + timeout_ms / 1000
    while time.time() < t_end:
        if page.evaluate(f"() => Boolean({expr})"):
            return
        time.sleep(0.25)
    raise TimeoutError(expr)


def d1(sql):
    out = subprocess.run(f'npx --yes wrangler d1 execute pawpitch-fund --remote --json --command "{sql}"', cwd=FUND, shell=True,
                         capture_output=True, text=True, timeout=180, env={**__import__("os").environ, "WRANGLER_HIDE_BANNER": "true"}).stdout
    return json.loads(out[out.index("["):])[0]["results"]


def fetch(path, ua=PHONE_UA):
    req = urllib.request.Request(BASE + path, headers={"user-agent": ua, "accept": "text/html"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status
    except urllib.error.HTTPError as e:
        return e.code


def main():
    res, errors, requests = {"base": BASE}, [], []
    state = {"cid": None}
    try:
        flow(res, errors, requests, state)
    except Exception as e:  # still report and clean up
        errors.append(f"flow stopped: {type(e).__name__}: {str(e)[:300]}")
    finish(res, errors, requests, state["cid"])


def flow(res, errors, requests, state):
    cid = None
    with sync_playwright() as p:
        human = p.chromium.launch(channel="chrome", headless=True, args=["--disable-blink-features=AutomationControlled"])
        try:
            # 1. coach page
            cctx = human.new_context(viewport={"width": 1280, "height": 1000}, accept_downloads=True)
            cctx.on("request", lambda r: requests.append(r.url))
            coach = cctx.new_page()
            coach.on("pageerror", lambda e: errors.append(f"coach pageerror: {e}"))
            coach.on("console", lambda m: errors.append(f"coach console: {m.text}") if m.type == "error" else None)
            t0 = time.time()
            coach.goto(f"{BASE}/?autoload=1")
            wait_js(coach, "window.pawpitch && window.pawpitch.clip", 900_000)
            res["coach_model_ready_s"] = round(time.time() - t0, 1)
            wait_js(coach, "window.pawpitch.backend === true", 20_000)
            res["collection_notice_visible"] = coach.is_visible("#collectNote")
            res["privacy_link_ok"] = fetch("/privacy") == 200 and fetch("/delete") == 200
            coach.fill("#Name", "Milo")
            coach.select_option("#Type", "1")
            coach.set_input_files("#files", [str(OUT / "perf_small.jpg"), str(OUT / "perf_12mp.jpg")])
            wait_js(coach, "window.pawpitch.photos.length === 2", 300_000)
            coach.click("#run")
            coach.wait_for_selector("#publish:not([hidden])", timeout=60_000)
            res["risk_band"] = coach.evaluate("document.querySelector('.band').className.split(' ')[1]")
            res["template_message"] = coach.input_value("#cardMsg")
            coach.fill("#goal", "500")
            coach.fill("#creatorCode", CODE)
            coach.click("#publishBtn")
            coach.wait_for_selector("#campaignLink", timeout=60_000)
            links = coach.evaluate("window.pawpitch.campaign.links")
            token = coach.evaluate("window.pawpitch.campaign.edit_token")
            cid = state["cid"] = coach.evaluate("window.pawpitch.campaign.cid")
            arm = coach.evaluate("`${document.querySelector('input[name=cardLayout]:checked').value}-${document.querySelector('input[name=cardCover]:checked').value[0]}`")
            res["campaign"] = {"cid": cid, "arm": arm, "card_link_matches_arm": coach.input_value("#cardLink") == links[arm],
                               "links_on_public_host": all(urlparse(u).netloc == urlparse(BASE).netloc for u in links.values()),
                               "message_after_publish": coach.input_value("#cardMsg")}
            coach.click("#cardShare")  # headless: download fallback, logs card_share
            time.sleep(3.0)
            coach.screenshot(path=str(OUT / "ui_public_coach.png"), full_page=True)
            res["coach_events_on_server"] = d1(f"SELECT type, copy, COUNT(*) n FROM events WHERE cid='{cid}' GROUP BY 1,2 ORDER BY 1")

            # 2. a person opens the tracked link (phone)
            pctx = human.new_context(user_agent=PHONE_UA, viewport={"width": 412, "height": 900}, device_scale_factor=2, locale="en-MY")
            page = pctx.new_page()
            page.on("pageerror", lambda e: errors.append(f"page pageerror: {e}"))
            page.goto(links[arm])
            page.wait_for_selector("#campaign")
            time.sleep(3.0)
            page.screenshot(path=str(OUT / f"ui_public_page_{arm}.png"), full_page=True)
            res["page_texts"] = {"simulated_banner": "simulated test payments" in page.inner_text(".test"),
                                 "close_date": "This page closes on" in page.inner_text(".fine"),
                                 "privacy_link": page.locator(".fine a[href='/privacy.html']").count() == 1}
            res["photo_px"] = page.evaluate("[document.querySelector('.hero img').naturalWidth, document.querySelector('.hero img').naturalHeight]")
            opens1 = d1(f"SELECT COUNT(*) n FROM events WHERE type='link_open' AND cid='{cid}'")[0]["n"]
            res["human_open_counted"] = opens1 == 1

            # 3. bots: a WhatsApp link preview and default headless automation
            res["preview_bot_status"] = fetch(f"/p/{cid}/{arm}", ua="WhatsApp/2.23.20.0 A")
            bot = p.chromium.launch(channel="chrome", headless=True)
            bp = bot.new_page()
            bp.goto(links[arm])
            time.sleep(3.5)
            bot.close()
            opens2 = d1(f"SELECT COUNT(*) n FROM events WHERE type='link_open' AND cid='{cid}'")[0]["n"]
            res["bots_not_counted"] = opens2 == 1
            res["hits"] = d1(f"SELECT cls, reason, SUM(n) n FROM hits WHERE cid='{cid}' GROUP BY 1,2 ORDER BY 1,2")

            # 4. donate RM 25 on the simulated payment screen
            page.goto(links[arm])
            page.wait_for_selector("#campaign")
            time.sleep(1.8)
            page.click("[data-amt='25']")
            page.wait_for_selector("#sim .paybtn", timeout=30_000)
            res["payment_screen"] = {"on_public_host": urlparse(page.url).netloc == urlparse(BASE).netloc and "/sim/checkout/cs_sim_" in page.url,
                                     "labelled": "TEST PAYMENT SCREEN" in page.inner_text(".test")}
            page.screenshot(path=str(OUT / "ui_public_payment.png"), full_page=True)
            page.click("#sim .paybtn")
            page.wait_for_url("**/p/**paid=1**", timeout=30_000)
            wait_js(page, "document.getElementById('rs').textContent.trim() === 'RM 25'", 20_000)
            res["total_after_payment"] = page.inner_text("#rs")
            page.screenshot(path=str(OUT / "ui_public_paid.png"), full_page=True)
            res["donations"] = d1(f"SELECT arm, amount_rm, status FROM donations WHERE cid='{cid}'")
            res["server_events"] = d1(f"SELECT type, layout, cover, amount_bucket, COUNT(*) n FROM events WHERE cid='{cid}' GROUP BY 1,2,3,4 ORDER BY 1")

            # 5. delete with the code on /delete
            dpage = pctx.new_page()
            dpage.goto(f"{BASE}/delete.html")
            dpage.fill("#pg", links[arm])
            dpage.fill("#code", token)
            dpage.click("#del")
            wait_js(dpage, "!document.getElementById('out').hidden && document.getElementById('out').textContent.length > 5", 20_000)
            res["delete_message"] = dpage.inner_text("#out")
            res["page_gone_after_delete"] = fetch(f"/p/{cid}/{arm}") == 404 and fetch(f"/img/{cid}/original") == 404
            res["photos_left"] = d1(f"SELECT COUNT(*) n FROM photos WHERE cid='{cid}'")[0]["n"]
            pctx.close(); cctx.close()
        finally:
            human.close()


def finish(res, errors, requests, cid):
    hosts = sorted({urlparse(u).netloc for u in requests if u.startswith("http")})
    res["coach_request_hosts"] = hosts
    res["only_allowed_hosts"] = set(hosts) <= {urlparse(BASE).netloc, "cdn.jsdelivr.net"}
    res["page_errors"] = errors
    ev = {(e["type"], e.get("copy")) for e in res.get("coach_events_on_server", [])}
    ok = ("campaign" in res and "page_texts" in res and "payment_screen" in res and res.get("collection_notice_visible") and res.get("privacy_link_ok") and res.get("template_message")
          and res["campaign"]["card_link_matches_arm"] and res["campaign"]["links_on_public_host"]
          and any(t == "coach_run" for t, _ in ev) and any(t == "card_render" and (c or "").startswith("tpl_") for t, c in ev)
          and res.get("human_open_counted") and res.get("bots_not_counted") and res.get("preview_bot_status") == 200
          and all(res["page_texts"].values()) and max(res.get("photo_px", [10**9])) <= 800
          and all(res["payment_screen"].values()) and res.get("total_after_payment") == "RM 25"
          and res.get("page_gone_after_delete") and res.get("photos_left") == 0 and res["only_allowed_hosts"] and not errors)
    res["ok"] = bool(ok)
    # 6. remove this test's rows so real counts and the bandit only see real use
    if cid:
        d1(f"DELETE FROM events WHERE cid='{cid}'; DELETE FROM hits WHERE cid='{cid}'; DELETE FROM donations WHERE cid='{cid}'; "
           f"DELETE FROM photos WHERE cid='{cid}'; DELETE FROM campaigns WHERE cid='{cid}'")
        left = d1(f"SELECT (SELECT COUNT(*) FROM events WHERE cid='{cid}') + (SELECT COUNT(*) FROM donations WHERE cid='{cid}') "
                  f"+ (SELECT COUNT(*) FROM campaigns WHERE cid='{cid}') AS n")[0]["n"]
        res["test_rows_removed"] = left == 0
    (OUT / "fund_public_check.json").write_text(json.dumps(res, indent=1, ensure_ascii=False), encoding="utf-8")
    print(json.dumps(res, indent=1, ensure_ascii=False))
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
