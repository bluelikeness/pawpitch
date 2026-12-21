"""Old demo address shows only the 'moved' notice and its button opens the current site (real Chrome, phone size).
Usage: python -I workers/fund/test/old_demo_check.py -> outputs/old_demo_check.json, outputs/ui_old_demo_notice.png"""
import json, sys
from pathlib import Path
from playwright.sync_api import sync_playwright
OUT = Path(__file__).resolve().parents[3] / "outputs"
OLD, NEW = "https://pawpitch.bluelikeness.workers.dev", "https://pawpitch-fund.bluelikeness.workers.dev"
res, errors, hosts = {}, [], set()
with sync_playwright() as p:
    b = p.chromium.launch(channel="chrome", headless=True)
    ctx = b.new_context(viewport={"width": 412, "height": 900}, device_scale_factor=2)
    pg = ctx.new_page()
    pg.on("pageerror", lambda e: errors.append(str(e)))
    pg.on("request", lambda r: hosts.add(r.url.split("/")[2]))
    r = pg.goto(OLD + "/")
    res["status"] = r.status
    res["heading"] = pg.inner_text("h1")
    res["button_href"] = pg.get_attribute("#go", "href")
    res["hosts_before_click"] = sorted(hosts)
    pg.screenshot(path=str(OUT / "ui_old_demo_notice.png"), full_page=True)
    res["old_deep_link_status"] = pg.goto(OLD + "/model/clip/manifest.json").status
    pg.goto(OLD + "/")
    pg.click("#go")
    pg.wait_for_url(NEW + "/**", timeout=30_000)
    res["after_click_url"] = pg.url
    res["new_site_title"] = pg.title()
    b.close()
res["errors"] = errors
res["ok"] = (res["status"] == 200 and res["heading"] == "PawPitch has moved" and res["button_href"] == NEW + "/"
             and res["hosts_before_click"] == ["pawpitch.bluelikeness.workers.dev"] and res["after_click_url"].startswith(NEW) and not errors)
(OUT / "old_demo_check.json").write_text(json.dumps(res, indent=1), encoding="utf-8")
print(json.dumps(res, indent=1)); sys.exit(0 if res["ok"] else 1)
