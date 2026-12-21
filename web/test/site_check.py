"""End-to-end check of the built demo (site/), locally or at the public URL.

Usage: python -I web/test/site_check.py [BASE_URL]      (default: serves site/ on 127.0.0.1)
  -> outputs/site_check[_public].json, outputs/ui_site_*.png
Checks: first-visit flow (ask screen -> chunked download -> SHA-256 verify), repeat visit from cache, CLIP parity,
coach UI flow vs Python, share card render/download + event log, and every network request the page makes
(only the site itself and cdn.jsdelivr.net are allowed).
Competition photos are handed to the browser from this PC's disk (set_input_files / in-page bytes): they are never
put on the site or sent to any server.
"""
import base64
import functools
import http.server
import json
import os  # PAWPITCH_EXAMPLE_PET = a PetID from data/petfinder-adoption-prediction/train/train.csv
import pickle
import sys
import threading
import time
from pathlib import Path
from urllib.parse import urlparse

import numpy as np
import pandas as pd
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))
from coach import Coach  # noqa: E402

OUT = ROOT / "outputs"
sys.stdout.reconfigure(encoding="utf-8")
EX_PET = os.environ["PAWPITCH_EXAMPLE_PET"]
BASE = sys.argv[1].rstrip("/") + "/" if len(sys.argv) > 1 else None
public = BASE is not None
if not public:
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(ROOT / "site"))
    handler.log_message = lambda *a, **k: None
    handler.extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, ".mjs": "text/javascript"}
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    BASE = f"http://127.0.0.1:{srv.server_address[1]}/"
site_host = urlparse(BASE).netloc
tag = "public" if public else "local"

z = np.load(OUT / "emb_adopt_all_q.npz")
ad_emb = dict(zip(z["ids"], z["emb"]))
del z
rng = np.random.default_rng(1)
par_ids = list(rng.choice(sorted(ad_emb), 20, replace=False))
img_dir = ROOT / "data" / "petfinder-adoption-prediction" / "train_images"
par_b64 = [base64.b64encode((img_dir / f"{i}.jpg").read_bytes()).decode() for i in par_ids]
ref = np.stack([ad_emb[i] for i in par_ids])
ad = pd.read_csv(ROOT / "data" / "petfinder-adoption-prediction" / "train" / "train.csv")
ad["RescuerListings"] = ad.RescuerID.map(ad.RescuerID.value_counts())
row = ad[ad.PetID == EX_PET].iloc[0].to_dict()
photos = sorted(img_dir.glob(f"{EX_PET}-*.jpg"), key=lambda p: int(p.stem.rsplit("-", 1)[1]))

res = {"base": BASE}


def wait_js(page, expr, timeout_ms):
    """Poll with page.evaluate (CDP; works under the site's CSP, which blocks the eval used by wait_for_function)."""
    t_end = time.time() + timeout_ms / 1000
    while time.time() < t_end:
        if page.evaluate(f"() => Boolean({expr})"):
            return
        time.sleep(0.25)
    raise TimeoutError(expr)

requests = []
with sync_playwright() as p:
    browser = p.chromium.launch(channel="chrome", headless=True)
    ctx = browser.new_context(viewport={"width": 1280, "height": 1000}, accept_downloads=True)
    ctx.on("request", lambda r: requests.append(r.url))
    page = ctx.new_page()
    errors = []
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
    page.on("pageerror", lambda e: errors.append(str(e)))

    # 1. first visit: ask screen, then chunked download
    t0 = time.time()
    page.goto(BASE + "?autoload=0")
    page.wait_for_selector("#setup:not([hidden]) #dl", timeout=60_000)
    res["first_visit_setup_text"] = page.inner_text("#setup")
    res["run_disabled_before_download"] = page.is_disabled("#run")
    page.click("#dl")
    wait_js(page, "window.pawpitch && window.pawpitch.clip", 900_000)
    res["first_visit"] = {"model_ready_ms": round(page.evaluate("window.pawpitch.loadMs")),
                          "wall_s_incl_page": round(time.time() - t0, 1)}
    res["first_visit_downloads_kB"] = page.evaluate("""() => performance.getEntriesByType('resource')
        .map(r => [r.name.split('/').slice(-1)[0].split('?')[0], Math.round((r.encodedBodySize || r.transferSize) / 1024)])
        .filter(r => r[1] > 0)""")

    # 2. repeat visit: from cache, no ask screen
    page.goto(BASE)
    wait_js(page, "window.pawpitch && window.pawpitch.clip", 300_000)
    res["repeat_visit"] = {"model_ready_ms": round(page.evaluate("window.pawpitch.loadMs")),
                           "setup_hidden": page.is_hidden("#setup"), "status": page.inner_text("#status")}

    # 3. CLIP parity (bytes handed in from local disk)
    out = page.evaluate("""async (b64s) => {
        const r = [];
        for (const b of b64s) {
            const bytes = Uint8Array.from(atob(b), c => c.charCodeAt(0));
            r.push(Array.from(await window.pawpitch.clip.embedBlob(new Blob([bytes], {type: 'image/jpeg'}))));
        }
        return r; }""", par_b64)
    B = np.array(out, dtype=np.float32)
    cos = (B * ref).sum(1)
    head = pickle.load(open(ROOT / "models" / "appeal_final" / "head.pkl", "rb"))["model"]
    d_app = np.abs(head.predict(B) - head.predict(ref))
    res["clip_parity"] = {"n": len(par_ids), "cos_mean": round(float(cos.mean()), 5), "cos_min": round(float(cos.min()), 5),
                          "appeal_abs_diff_mean": round(float(d_app.mean()), 2), "appeal_abs_diff_max": round(float(d_app.max()), 2)}

    # 4. coach UI flow
    for k in ["Type", "Age", "Gender", "Quantity", "MaturitySize", "FurLength", "Health", "Vaccinated", "Dewormed",
              "Sterilized", "Fee", "VideoAmt", "RescuerListings"]:
        page.fill(f"#{k}", str(int(row[k]))) if k in ("Age", "Quantity", "Fee", "VideoAmt", "RescuerListings") \
            else page.select_option(f"#{k}", str(int(row[k])))
    page.evaluate("""(v) => { for (const [k, x] of Object.entries(v)) {
        const s = document.getElementById(k);
        if (![...s.options].some(o => o.value == x)) s.add(new Option('test', x));
        s.value = String(x); } }""", {"Breed1": int(row["Breed1"]), "Color1": int(row["Color1"]), "State": int(row["State"])})
    page.fill("#Name", "Test pet")  # card name: not the competition name, so screenshots carry no listing text
    page.fill("#Description", row["Description"] if isinstance(row["Description"], str) else "")
    page.set_input_files("#files", [str(x) for x in photos])
    wait_js(page, f"window.pawpitch.photos.length === {len(photos)}", 300_000)
    page.click("#run")
    page.wait_for_selector(".band", timeout=60_000)
    js = page.evaluate("""() => { const s = window.pawpitch.lastResult;
        return {risk: s.risk, combined: s.combined_risk, sugg: s.suggestions.map(o => [o.key, o.delta_pp, o.uncertain]),
                embs: window.pawpitch.photos.map(p => Array.from(p.emb))}; }""")
    coach = Coach()
    pet = {**row, "Name": "Test pet", "Description": row["Description"] if isinstance(row["Description"], str) else "",
           "Breed2": 0, "Color2": 0, "Color3": 0, "PhotoAmt": len(photos)}
    py = coach.suggest(pet, [np.array(e, np.float32) for e in js["embs"]])
    res["ui_flow"] = {"js": {"risk": round(js["risk"], 3), "combined": round(js["combined"], 3),
                             "suggestions": [[k, round(d, 1), u] for k, d, u in js["sugg"]]},
                      "python_same_inputs": {"risk": py["risk"], "combined": py["combined_risk"],
                                             "suggestions": [[o["key"], o["delta_pp"], o["uncertain"]] for o in py["suggestions"]]}}

    # 5. share card
    page.wait_for_selector("#shareCard:not([hidden])", timeout=30_000)
    # 5a. template message (week 9, no LLM): pre-filled from the form, style buttons, rescuer's own words kept
    msg_rec = lambda: page.evaluate("window.pawpitch.log.events.filter(e => e.type === 'card_render').map(e => e.copy)")
    tpl = {"auto_text": page.input_value("#cardMsg"), "pick": page.evaluate("window.pawpitch.copy.style"),
           "buttons": page.eval_on_selector_all("#copyStyles button", "bs => bs.map(b => [b.dataset.style, b.getAttribute('aria-pressed')])")}
    for st in ["intro", "help", "share"]:
        page.click(f'#copyStyles button[data-style="{st}"]')
        page.wait_for_timeout(350)
        tpl[f"text_{st}"] = page.input_value("#cardMsg")
    page.fill("#cardMsg", "Sample message typed by the rescuer.")
    page.wait_for_timeout(400)
    page.click("#run")  # re-running the coach must not overwrite the rescuer's own words
    page.wait_for_timeout(800)
    tpl["own_text_kept_after_rerun"] = page.input_value("#cardMsg") == "Sample message typed by the rescuer."
    tpl["copy_fields_recorded"] = sorted(set(msg_rec()))
    tpl["ok"] = (bool(tpl["auto_text"]) and tpl["own_text_kept_after_rerun"] and len({tpl["text_intro"], tpl["text_help"], tpl["text_share"]}) == 3
                 and {"tpl_intro", "tpl_help", "tpl_share", "tpl_edited"} <= set(tpl["copy_fields_recorded"]) and "Test pet" in tpl["text_intro"])
    res["card_template"] = tpl
    page.fill("#cardLink", "example.org/adopt")
    page.wait_for_timeout(600)
    card = page.evaluate("""() => { const c = document.getElementById('card'), g = c.getContext('2d');
        const d = g.getImageData(0, 0, c.width, c.height).data; let nonWhite = 0;
        for (let i = 0; i < d.length; i += 4 * 97) if (d[i] < 245 || d[i+1] < 245 || d[i+2] < 245) nonWhite++;
        return {w: c.width, h: c.height, nonWhiteShare: nonWhite / (d.length / (4 * 97)), opts: {...window.pawpitch.cardOpts, photo: !!window.pawpitch.cardOpts.photo}}; }""")
    with page.expect_download() as dl:
        page.click("#cardDownload")
    path = dl.value.path()
    card["download_bytes"] = Path(path).stat().st_size
    res["share_card"] = card
    for lay in ["A", "B"]:
        page.check(f'input[name="cardLayout"][value="{lay}"]')
        page.wait_for_timeout(500)
        page.locator("#card").screenshot(path=str(OUT / f"ui_site_card_{lay}_{tag}.png"))
    events = page.evaluate("window.pawpitch.log.events")
    res["events"] = {"n": len(events), "types": [e["type"] for e in events], "fields_seen": sorted({k for e in events for k in e}),
                     "sending": page.evaluate("window.pawpitch.log.sending"), "example": events[-1] if events else None}
    page.screenshot(path=str(OUT / f"ui_site_{tag}.png"), full_page=True)
    page.set_viewport_size({"width": 390, "height": 844})
    page.screenshot(path=str(OUT / f"ui_site_mobile_{tag}.png"), full_page=True)
    res["page_errors"] = errors
    browser.close()

hosts = sorted({urlparse(u).netloc for u in requests if not u.startswith(("blob:", "data:"))})
res["request_hosts"] = hosts
res["only_allowed_hosts"] = set(hosts) <= {site_host, "cdn.jsdelivr.net"}
res["n_requests"] = len(requests)
name = f"site_check_{tag}.json"
(OUT / name).write_text(json.dumps(res, indent=1, ensure_ascii=False), encoding="utf-8")
print(json.dumps(res, indent=1, ensure_ascii=False)[:6000])
