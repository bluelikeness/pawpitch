"""Card-copy check in real Chrome (local only, no competition data).

1. Every template text for a synthetic grid of pets is measured with the card's own canvas font: it must fit in
   MESSAGE_SAFE_LINES lines, so it is never cut with "..." in any layout or size.
2. Renders sample cards (synthetic pets, a drawn placeholder instead of a photo) for the docs and the video storyboard.
Usage: python -I web/test/card_copy_browser.py   -> outputs/card_copy_browser.json, outputs/card_copy_sample_*.png
"""
import base64
import functools
import http.server
import json
import sys
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "outputs"
sys.stdout.reconfigure(encoding="utf-8")
handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(ROOT / "web"))
handler.log_message = lambda *a, **k: None
handler.extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, ".mjs": "text/javascript"}
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
threading.Thread(target=srv.serve_forever, daemon=True).start()
BASE = f"http://127.0.0.1:{srv.server_address[1]}/"

JS = """async () => {
  const cc = await import('./card-copy.mjs'), sc = await import('./share-card.mjs');
  const ctx = document.createElement('canvas').getContext('2d');
  const names = [null, 'Milo', 'Tom & Jerry', 'Seri Ayu Comel', 'Wolfeschlegelst', 'Charles'];
  let n = 0, worst = {lines: 0, text: ''}; const over = [];
  for (const Type of [1, 2]) for (const Age of [2, 6, 30, 100]) for (const Gender of [1, 2, 3]) for (const Quantity of [1, 12])
  for (const V of [1, 2]) for (const S of [1, 2]) for (const Health of [1, 2]) for (const Fee of [0, 50]) for (const Name of names)
  for (const hasCampaign of [false, true]) for (const state of ['', 'Negeri Sembilan', 'Kuala Lumpur']) {
    const c = cc.cardCopy({Type, Age, Gender, Quantity, Vaccinated: V, Dewormed: V, Sterilized: S, Health, Fee, Name}, {riskLevel: 'high', state, hasCampaign});
    for (const o of c.options) { n++; const k = sc.messageLineCount(ctx, o.text);
      if (k > worst.lines || (k === worst.lines && o.text.length > worst.text.length)) worst = {lines: k, text: o.text};
      if (k > sc.MESSAGE_SAFE_LINES) over.push(o.text); }
  }
  return {n, safe_lines: sc.MESSAGE_SAFE_LINES, worst, over: over.slice(0, 5), n_over: over.length};
}"""

SAMPLE = """async ([pet, ctxArgs, style, layout, size]) => {
  const cc = await import('./card-copy.mjs'), sc = await import('./share-card.mjs');
  const ph = new OffscreenCanvas(900, 700), g = ph.getContext('2d');           // placeholder "photo"
  const gr = g.createLinearGradient(0, 0, 900, 700); gr.addColorStop(0, '#f6d7b0'); gr.addColorStop(1, '#b9d3ee');
  g.fillStyle = gr; g.fillRect(0, 0, 900, 700); g.fillStyle = 'rgba(29,36,51,.35)'; g.font = '600 48px system-ui';
  g.fillText('photo', 380, 370);
  const photo = await createImageBitmap(ph);
  const c = cc.cardCopy(pet, ctxArgs), text = c.options.find(o => o.style === (style || c.pick)).text;
  const cv = document.createElement('canvas');
  sc.renderCard(cv, {photo, name: pet.Name, facts: sc.factsLine(pet, {type: pet.Type === 1 ? 'Dog' : 'Cat', state: ctxArgs.state}),
    message: text, cta: ctxArgs.hasCampaign ? 'Help fund vet care' : 'Adopt or sponsor', link: 'example.org/p/abc123/A-s', layout, size});
  return {pick: c.pick, text, png: cv.toDataURL('image/png')};
}"""

samples = [
    ("intro_A", {"Type": 2, "Age": 2, "Gender": 2, "Quantity": 1, "Vaccinated": 1, "Dewormed": 1, "Sterilized": 2, "Health": 1, "Fee": 50, "Name": "Bella"},
     {"riskLevel": "low", "state": "Selangor", "hasCampaign": False}, None, "A", "portrait"),
    ("help_B", {"Type": 1, "Age": 96, "Gender": 1, "Quantity": 1, "Vaccinated": 1, "Dewormed": 1, "Sterilized": 1, "Health": 2, "Fee": 0, "Name": "Max"},
     {"riskLevel": "high", "state": "Pulau Pinang", "hasCampaign": True}, None, "B", "portrait"),
    ("share_A_square", {"Type": 1, "Age": 3, "Gender": 3, "Quantity": 4, "Vaccinated": 2, "Dewormed": 1, "Sterilized": 2, "Health": 1, "Fee": 0, "Name": ""},
     {"riskLevel": "high", "state": "Johor", "hasCampaign": False}, None, "A", "square"),
]

res = {}
with sync_playwright() as p:
    browser = p.chromium.launch(channel="chrome", headless=True)
    page = browser.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto(BASE + "index.html?autoload=0")  # only for the origin; the coach itself is not used here
    res["fit"] = page.evaluate(JS)
    res["samples"] = {}
    for name, pet, ctx, style, layout, size in samples:
        r = page.evaluate(SAMPLE, [pet, ctx, style, layout, size])
        (OUT / f"card_copy_sample_{name}.png").write_bytes(base64.b64decode(r["png"].split(",", 1)[1]))
        res["samples"][name] = {"pick": r["pick"], "text": r["text"]}
    res["page_errors"] = [e for e in errors if "ort" not in e]  # the coach page's own model loading is not part of this test
    browser.close()
res["ok"] = res["fit"]["n_over"] == 0
(OUT / "card_copy_browser.json").write_text(json.dumps(res, indent=1, ensure_ascii=False), encoding="utf-8")
print(json.dumps(res, indent=1, ensure_ascii=False))
sys.exit(0 if res["ok"] else 1)
