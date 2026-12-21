"""Browser test of the whole week-6 fundraising flow, all local (wrangler dev + fake Stripe; nothing deployed).

coach page -> create campaign page -> open the tracked link -> view counted -> donate RM 25 -> fake Stripe checkout
-> back on the page with the total updated. Also: a default automated browser (navigator.webdriver, HeadlessChrome UA)
opens the same link and must NOT be counted.
Photos are the synthetic outputs/perf_*.jpg (no competition data).
Usage: python -I workers/fund/test/browser_flow.py  -> outputs/fund_browser.json, outputs/ui_fund_*.png
"""
import json
import subprocess
import sys
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[3]
FUND = ROOT / "workers" / "fund"
OUT = ROOT / "outputs"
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
    out = subprocess.run(f'npx --yes wrangler d1 execute pawpitch-fund --local --persist-to .wrangler/state-test --json --command "{sql}"',
                         cwd=FUND, shell=True, capture_output=True, text=True, timeout=120).stdout
    return json.loads(out[out.index("["):])[0]["results"]


def main():
    srv = subprocess.Popen(["node", str(FUND / "test" / "serve.mjs")], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                           stderr=subprocess.DEVNULL, text=True)
    res, errors = {}, []
    try:
        line = ""
        t_end = time.time() + 180
        while time.time() < t_end and not line.startswith("READY"):
            line = srv.stdout.readline().strip()
        if not line.startswith("READY"):
            raise RuntimeError("local server did not start")
        _, base, code = line.split()
        with sync_playwright() as p:
            # "person": automation flag hidden and a normal phone UA, i.e. what a real visitor's browser looks like
            human = p.chromium.launch(channel="chrome", headless=True, args=["--disable-blink-features=AutomationControlled"])
            ctx = human.new_context(user_agent=PHONE_UA, viewport={"width": 412, "height": 900}, device_scale_factor=2,
                                    locale="en-MY", accept_downloads=True)
            page = ctx.new_page()
            for pg in (page,):
                pg.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))
                pg.on("console", lambda m: errors.append(f"console: {m.text}") if m.type == "error" else None)
            # coach page from the same origin as the backend
            ctx_coach = human.new_context(viewport={"width": 1280, "height": 1000})
            coach = ctx_coach.new_page()
            coach.on("pageerror", lambda e: errors.append(f"coach pageerror: {e}"))
            coach.goto(f"{base}/?autoload=1")
            wait_js(coach, "window.pawpitch && window.pawpitch.clip", 300_000)
            wait_js(coach, "window.pawpitch.backend === true", 10_000)
            res["coach_backend_detected"] = True
            coach.fill("#Name", "Milo")
            coach.set_input_files("#files", [str(OUT / "perf_small.jpg"), str(OUT / "perf_12mp.jpg")])
            wait_js(coach, "window.pawpitch.photos.length === 2", 120_000)
            coach.click("#run")
            coach.wait_for_selector("#publish:not([hidden])", timeout=60_000)
            coach.fill("#cardMsg", "Calm, gentle and great with kids. Help cover his vet bills.")
            coach.fill("#goal", "500")
            coach.fill("#listing", "https://www.petfinder.my/pet/demo")
            coach.fill("#creatorCode", code)
            coach.click("#publishBtn")
            coach.wait_for_selector("#campaignLink", timeout=30_000)
            links = coach.evaluate("window.pawpitch.campaign.links")
            arm = coach.evaluate("`${document.querySelector('input[name=cardLayout]:checked').value}-${document.querySelector('input[name=cardCover]:checked').value[0]}`")
            res["campaign_created"] = {"arm": arm, "card_link_matches_arm": coach.input_value("#cardLink") == links[arm]}
            # switching the variant switches the tracked link
            other = "B" if arm[0] == "A" else "A"
            coach.check(f"input[name=cardLayout][value={other}]")
            time.sleep(0.4)
            res["campaign_created"]["link_follows_variant"] = coach.input_value("#cardLink") == links[f"{other}-{arm[2]}"]
            coach.check(f"input[name=cardLayout][value={arm[0]}]")
            time.sleep(0.4)
            coach.click("#cardShare")  # headless: no Web Share -> download fallback, logs card_share
            time.sleep(1.0)
            coach.screenshot(path=str(OUT / "ui_fund_coach.png"), full_page=True)
            cid = coach.evaluate("window.pawpitch.campaign.cid")

            # person opens the tracked link
            page.goto(links[arm])
            page.wait_for_selector("#campaign")
            time.sleep(2.5)
            page.screenshot(path=str(OUT / f"ui_fund_page_{arm}.png"), full_page=True)
            opens = d1(f"SELECT COUNT(*) n FROM events WHERE type='link_open' AND cid='{cid}'")[0]["n"]
            res["human_open_counted"] = opens == 1
            # week 8: uploaded photos are 800 px and <= 100 KB; the page says when it closes
            res["photo_bytes"] = d1(f"SELECT cover, length(bytes) b FROM photos WHERE cid='{cid}' ORDER BY cover")
            res["photo_px"] = page.evaluate("[document.querySelector('.hero img').naturalWidth, document.querySelector('.hero img').naturalHeight]")
            res["page_says_close_date"] = "This page closes on" in page.inner_text(".fine")
            res["publish_note_says_close_date"] = "The page closes on" in coach.inner_text("#publishNote")
            # the other layout, for a screenshot
            page.goto(links[f"{other}-{arm[2]}"])
            page.wait_for_selector("#campaign")
            time.sleep(0.5)
            page.screenshot(path=str(OUT / f"ui_fund_page_{other}-{arm[2]}.png"), full_page=True)

            # donate RM 25 through the fake Stripe checkout
            page.goto(links[arm])
            page.wait_for_selector("#campaign")
            time.sleep(1.8)
            page.click("[data-amt='25']")
            page.wait_for_selector("#pay", timeout=20_000)
            res["went_to_checkout"] = "/pay/cs_test_" in page.url
            page.click("#pay")
            page.wait_for_url("**/p/**paid=1**", timeout=20_000)
            wait_js(page, "document.getElementById('rs').textContent.trim() === 'RM 25'", 15_000)
            res["total_after_payment"] = page.inner_text("#rs")
            page.screenshot(path=str(OUT / "ui_fund_paid.png"), full_page=True)

            # default automation (webdriver flag + HeadlessChrome UA): must not be counted
            bot = p.chromium.launch(channel="chrome", headless=True)
            bpage = bot.new_page()
            bpage.goto(links[arm])
            time.sleep(3.0)
            bot.close()
            opens_after = d1(f"SELECT COUNT(*) n FROM events WHERE type='link_open' AND cid='{cid}'")[0]["n"]
            res["automated_browser_not_counted"] = opens_after == 1
            res["events"] = d1(f"SELECT type, layout, cover, amount_bucket, COUNT(*) n FROM events WHERE cid='{cid}' GROUP BY 1,2,3,4 ORDER BY 1")
            res["hits"] = d1(f"SELECT cls, reason, SUM(n) n FROM hits WHERE cid='{cid}' GROUP BY 1,2 ORDER BY 1,2")
            res["donations"] = d1(f"SELECT arm, amount_rm, status FROM donations WHERE cid='{cid}'")
            human.close()
    finally:
        try:
            srv.stdin.close()
            srv.wait(timeout=30)
        except Exception:
            srv.kill()
    res["page_errors"] = errors
    ok = (res.get("human_open_counted") and res.get("automated_browser_not_counted") and res.get("total_after_payment") == "RM 25"
          and res["campaign_created"]["card_link_matches_arm"] and res["campaign_created"]["link_follows_variant"] and not errors
          and all(x["b"] <= 100 * 1024 for x in res.get("photo_bytes", [{"b": 10**9}])) and max(res.get("photo_px", [10**9])) <= 800
          and res.get("page_says_close_date") and res.get("publish_note_says_close_date"))
    res["ok"] = bool(ok)
    (OUT / "fund_browser.json").write_text(json.dumps(res, indent=1), encoding="utf-8")
    print(json.dumps(res, indent=1))
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
