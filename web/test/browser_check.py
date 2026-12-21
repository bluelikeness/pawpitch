"""Headless-browser check of the prototype (web/index.html), run locally only.

1. CLIP parity: embeds sample competition photos *in the browser* (canvas preprocessing + onnxruntime-web) and
   compares with the Python embeddings used for training (cosine, appeal-score difference).
2. UI flow: fills the form with one real pet, uploads its photos, presses the button, reads the coach output,
   saves a screenshot, and compares with Python Coach.suggest on the same pet.
3. Timings: model load, per-photo embedding, scoring.
Serves the project folder on 127.0.0.1 only (competition images never leave the machine).
Usage: python -I web/test/browser_check.py   -> outputs/browser_check.json, outputs/ui_screenshot.png
"""
import functools
import http.server
import json
import os  # PAWPITCH_EXAMPLE_PET = a PetID from data/petfinder-adoption-prediction/train/train.csv
import pickle
import sys
import threading
from pathlib import Path

import numpy as np
import pandas as pd
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))
from coach import Coach  # noqa: E402

OUT = ROOT / "outputs"
sys.stdout.reconfigure(encoding="utf-8")
PORT = 0  # OS picks a free port
EX_PET = sys.argv[1] if len(sys.argv) > 1 else os.environ["PAWPITCH_EXAMPLE_PET"]

handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(ROOT))
handler.log_message = lambda *a, **k: None
srv = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), handler)
PORT = srv.server_address[1]
threading.Thread(target=srv.serve_forever, daemon=True).start()

z = np.load(OUT / "emb_adopt_all_q.npz")
ad_emb = dict(zip(z["ids"], z["emb"]))
z = np.load(OUT / "emb_paw_q.npz")
paw_emb = dict(zip(z["ids"], z["emb"]))
del z
rng = np.random.default_rng(0)
ad_ids = list(rng.choice(sorted(ad_emb), 40, replace=False))
paw_ids = list(rng.choice(sorted(paw_emb), 20, replace=False))
urls = [f"/data/petfinder-adoption-prediction/train_images/{i}.jpg" for i in ad_ids] + \
       [f"/data/petfinder-pawpularity-score/train/{i}.jpg" for i in paw_ids]
ref = np.stack([ad_emb[i] for i in ad_ids] + [paw_emb[i] for i in paw_ids])

ad = pd.read_csv(ROOT / "data" / "petfinder-adoption-prediction" / "train" / "train.csv")
ad["RescuerListings"] = ad.RescuerID.map(ad.RescuerID.value_counts())
row = ad[ad.PetID == EX_PET].iloc[0].to_dict()
photos = sorted((ROOT / "data" / "petfinder-adoption-prediction" / "train_images").glob(f"{EX_PET}-*.jpg"),
                key=lambda p: int(p.stem.rsplit("-", 1)[1]))

res = {}
with sync_playwright() as p:
    browser = p.chromium.launch(channel="chrome", headless=True)
    page = browser.new_page(viewport={"width": 1280, "height": 1000})
    page.on("console", lambda m: print("console:", m.text) if m.type == "error" else None)
    page.goto(f"http://127.0.0.1:{PORT}/web/index.html?autoload=1&clip=https://huggingface.co/Xenova/clip-vit-base-patch32/resolve/main/onnx/vision_model_quantized.onnx")  # web/ has no model parts; site/ does (see site_check.py)
    page.wait_for_function("window.pawpitch && window.pawpitch.clip", timeout=600_000)  # no CSP on the local server
    res["model_load_ms_first_visit"] = round(page.evaluate("window.pawpitch.loadMs"))
    # first-visit download sizes (what each new user costs in bandwidth)
    res["first_visit_downloads"] = page.evaluate("""() => performance.getEntriesByType('resource')
        .map(r => ({name: r.name.split('/').slice(-1)[0].split('?')[0], kB: Math.round((r.encodedBodySize || r.transferSize) / 1024)}))
        .filter(r => r.kB > 0)""")

    # 1. CLIP parity
    out = page.evaluate("""async (urls) => {
        const r = [], t0 = performance.now();
        for (const u of urls) { const b = await (await fetch(u)).blob(); r.push(Array.from(await window.pawpitch.clip.embedBlob(b))); }
        return {embs: r, ms: (performance.now() - t0) / urls.length};
    }""", urls)
    B = np.array(out["embs"], dtype=np.float32)
    cos = (B * ref).sum(1)
    head = pickle.load(open(ROOT / "models" / "appeal_final" / "head.pkl", "rb"))["model"]
    d_app = np.abs(head.predict(B) - head.predict(ref))
    res["clip_parity"] = {
        "n_images": len(urls), "cos_mean": round(float(cos.mean()), 5), "cos_min": round(float(cos.min()), 5),
        "cos_mean_adoption": round(float(cos[:40].mean()), 5), "cos_mean_pawpularity": round(float(cos[40:].mean()), 5),
        "appeal_abs_diff_mean": round(float(d_app.mean()), 2), "appeal_abs_diff_max": round(float(d_app.max()), 2),
        "ms_per_photo_in_browser": round(out["ms"])}

    # 2. UI flow with one real pet
    for k in ["Type", "Age", "Gender", "Quantity", "MaturitySize", "FurLength", "Health", "Vaccinated", "Dewormed",
              "Sterilized", "Fee", "VideoAmt", "RescuerListings"]:
        page.fill(f"#{k}", str(int(row[k]))) if k in ("Age", "Quantity", "Fee", "VideoAmt", "RescuerListings") \
            else page.select_option(f"#{k}", str(int(row[k])))
    page.evaluate("""(v) => { for (const [k, x] of Object.entries(v)) {
        const s = document.getElementById(k);
        if (![...s.options].some(o => o.value == x)) s.add(new Option('test', x));
        s.value = String(x); } }""", {"Breed1": int(row["Breed1"]), "Color1": int(row["Color1"]), "State": int(row["State"])})
    page.fill("#Name", row["Name"] if isinstance(row["Name"], str) else "")
    page.fill("#Description", row["Description"] if isinstance(row["Description"], str) else "")
    page.set_input_files("#files", [str(x) for x in photos])
    page.wait_for_function(f"window.pawpitch.photos.length === {len(photos)}", timeout=300_000)
    page.click("#run")
    page.wait_for_selector(".band", timeout=60_000)
    js = page.evaluate("""() => { const s = window.pawpitch.lastResult;
        return {risk: s.risk, combined: s.combined_risk, sugg: s.suggestions.map(o => [o.key, o.delta_pp, o.uncertain]),
                text: document.getElementById('out').innerText, ms: window.pawpitch.lastSuggestMs,
                embs: window.pawpitch.photos.map(p => Array.from(p.emb))}; }""")
    page.screenshot(path=str(OUT / "ui_screenshot.png"), full_page=True)
    # mobile layout smoke check
    page.set_viewport_size({"width": 390, "height": 844})
    page.screenshot(path=str(OUT / "ui_screenshot_mobile.png"), full_page=True)
    browser.close()
srv.shutdown()

coach = Coach()
pet = {**row, "Name": row["Name"] if isinstance(row["Name"], str) else None,
       "Description": row["Description"] if isinstance(row["Description"], str) else "", "Breed2": int(row["Breed2"]),
       "Color2": int(row["Color2"]), "Color3": int(row["Color3"]), "PhotoAmt": len(photos)}
py_browser_emb = coach.suggest({**pet, "Breed2": 0, "Color2": 0, "Color3": 0}, [np.array(e, np.float32) for e in js["embs"]])
py_train_emb = coach.suggest(pet, [ad_emb[f"{EX_PET}-{i + 1}"] for i in range(len(photos))])
res["ui_flow"] = {
    "pet": EX_PET, "n_photos": len(photos), "ui_text": js["text"], "suggest_ms": round(js["ms"], 2),
    "js": {"risk": round(js["risk"], 3), "combined": round(js["combined"], 3), "suggestions": [[k, round(d, 1), u] for k, d, u in js["sugg"]]},
    "python_same_inputs": {"risk": py_browser_emb["risk"], "combined": py_browser_emb["combined_risk"],
                           "suggestions": [[o["key"], o["delta_pp"], o["uncertain"]] for o in py_browser_emb["suggestions"]]},
    "python_training_embeddings_full_profile": {"risk": py_train_emb["risk"], "combined": py_train_emb["combined_risk"],
                                                "suggestions": [[o["key"], o["delta_pp"], o["uncertain"]] for o in py_train_emb["suggestions"]]},
    "note": "UI form sets Breed2/Color2/Color3 to 0; python_same_inputs uses the same simplification.",
}
(OUT / "browser_check.json").write_text(json.dumps(res, indent=2, ensure_ascii=False), encoding="utf-8")
print(json.dumps({k: v for k, v in res.items() if k != "ui_flow"}, indent=2))
print(json.dumps({k: v for k, v in res["ui_flow"].items() if k != "ui_text"}, indent=2))
print(res["ui_flow"]["ui_text"])
