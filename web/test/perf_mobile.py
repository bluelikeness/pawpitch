"""Low-end phone speed estimate for the public demo (emulation, not a real device).

Chrome DevTools throttling on this PC: CPU slowdown x1 / x4 (mid-range phone) / x6 (low-end phone), phone viewport.
Measured per profile, with the model already cached (repeat visit) so CPU work is isolated:
  model_ready_ms (Cache Storage read + onnxruntime session), per-photo time for a small photo (competition-size,
  synthetic) and a 12-MP phone photo (synthetic), coach scoring, share-card render; renderer memory peak (RSS).
Download time is measured once under an emulated 4G link and also computed for other links.
Photos are synthetic (generated here), so no competition data is used.
Usage: python -I web/test/perf_mobile.py [BASE_URL]  -> outputs/perf_mobile.json
"""
import io
import json
import sys
import threading
import time
from pathlib import Path

import numpy as np
import psutil
from PIL import Image
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "outputs"
sys.stdout.reconfigure(encoding="utf-8")
BASE = (sys.argv[1] if len(sys.argv) > 1 else "https://pawpitch-fund.bluelikeness.workers.dev").rstrip("/") + "/"
MODEL_BYTES = 89_117_001


def synth_jpeg(w, h, seed):
    rng = np.random.default_rng(seed)
    y, x = np.mgrid[0:h, 0:w].astype(np.float32)
    img = np.stack([(x / w) * 200 + 30, (y / h) * 180 + 40, ((x + y) / (w + h)) * 150 + 60], -1)
    img += rng.normal(0, 18, img.shape)
    b = io.BytesIO()
    Image.fromarray(np.clip(img, 0, 255).astype(np.uint8)).save(b, "JPEG", quality=88)
    return b.getvalue()


SMALL = OUT / "perf_small.jpg"
BIG = OUT / "perf_12mp.jpg"
SMALL.write_bytes(synth_jpeg(400, 300, 0))
BIG.write_bytes(synth_jpeg(4000, 3000, 1))


class RssWatch:
    """Peak RSS of Chrome renderer processes started after `before` (excludes the user's own Chrome)."""
    def __init__(self, before):
        self.before, self.peak, self.stop = before, 0, False
        self.t = threading.Thread(target=self.run, daemon=True)
        self.t.start()

    def run(self):
        while not self.stop:
            tot = 0
            for p in psutil.process_iter(["pid", "name", "cmdline"]):
                try:
                    if p.pid in self.before or "chrome" not in (p.info["name"] or "").lower():
                        continue
                    if "--type=renderer" in " ".join(p.info["cmdline"] or []):
                        tot = max(tot, p.memory_info().rss)
                except (psutil.NoSuchProcess, psutil.AccessDenied):
                    pass
            self.peak = max(self.peak, tot)
            time.sleep(0.2)


def wait_js(page, expr, timeout_s):
    t_end = time.time() + timeout_s
    while time.time() < t_end:
        if page.evaluate(f"() => Boolean({expr})"):
            return
        time.sleep(0.2)
    raise TimeoutError(expr)


PET = {"Type": "1", "Age": "6", "Fee": "150", "VideoAmt": "0", "RescuerListings": "4"}
res = {"base": BASE, "profiles": {}}
before = {p.pid for p in psutil.process_iter()}
with sync_playwright() as p:
    browser = p.chromium.launch(channel="chrome", headless=True)
    ctx = browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True, has_touch=True)
    page = ctx.new_page()
    cdp = ctx.new_cdp_session(page)

    # A. download under emulated 4G (9 Mbps down, 170 ms RTT ~ DevTools "Fast 4G")
    cdp.send("Network.enable")
    cdp.send("Network.emulateNetworkConditions", {"offline": False, "latency": 170, "downloadThroughput": 9e6 / 8,
                                                  "uploadThroughput": 1.5e6 / 8, "connectionType": "cellular4g"})
    t0 = time.time()
    page.goto(BASE + "?autoload=0", timeout=120_000)
    wait_js(page, "document.querySelector('#setup:not([hidden]) #dl')", 120)
    res["ask_screen_text"] = page.inner_text("#setup")
    page.click("#dl")
    wait_js(page, "window.pawpitch && window.pawpitch.clip", 1200)
    res["download_4g_measured_s"] = round(time.time() - t0, 1)
    print("4G download", res["download_4g_measured_s"], "s", flush=True)
    cdp.send("Network.emulateNetworkConditions", {"offline": False, "latency": 0, "downloadThroughput": -1, "uploadThroughput": -1})
    links = {"3G (1.6 Mbps)": 1.6, "4G slow (5 Mbps)": 5, "4G (9 Mbps)": 9, "4G good (20 Mbps)": 20, "Wi-Fi (50 Mbps)": 50}
    total = MODEL_BYTES + 3.8e6  # + runtime wasm, model json, page
    res["download_estimate_s"] = {k: round(total * 8 / (v * 1e6)) for k, v in links.items()}

    for rate in [1, 4, 6]:
        cdp.send("Emulation.setCPUThrottlingRate", {"rate": rate})
        watch = RssWatch(before)
        page.goto(BASE, timeout=120_000)
        wait_js(page, "window.pawpitch && window.pawpitch.clip", 600)
        r = {"model_ready_ms_cached": round(page.evaluate("window.pawpitch.loadMs"))}
        for k, v in PET.items():
            page.select_option(f"#{k}", v) if k == "Type" else page.fill(f"#{k}", v)
        for name, f in [("small_photo", SMALL), ("phone_12mp_photo", BIG)]:
            times = []
            for _ in range(2):
                n = page.evaluate("window.pawpitch.photos.length")
                page.evaluate("() => { document.getElementById('files').value = ''; }")  # same file twice -> new change event
                page.set_input_files("#files", str(f))
                wait_js(page, f"window.pawpitch.photos.length >= {n + 1}", 600)
                times.append(page.evaluate("window.pawpitch.lastEmbedMs"))
            r[f"{name}_ms"] = round(min(times))
        page.click("#run")
        wait_js(page, "document.querySelector('.band')", 60)
        r["coach_ms"] = round(page.evaluate("window.pawpitch.lastSuggestMs"), 1)
        r["card_render_ms"] = round(page.evaluate("""async () => { const t = performance.now();
            const { renderCard } = await import('./share-card.mjs');
            const bmp = await createImageBitmap(window.pawpitch.photos[0].blob);
            renderCard(document.createElement('canvas'), {...window.pawpitch.cardOpts, photo: bmp});
            return performance.now() - t; }"""))
        time.sleep(1)
        watch.stop = True
        watch.t.join()
        r["renderer_rss_peak_MB"] = round(watch.peak / 1e6)
        res["profiles"][f"cpu_x{rate}"] = r
        print(rate, r, flush=True)
        page.evaluate("() => { window.pawpitch.photos = []; }")
    browser.close()

(OUT / "perf_mobile.json").write_text(json.dumps(res, indent=1, ensure_ascii=False), encoding="utf-8")
print(json.dumps(res, indent=1, ensure_ascii=False))
