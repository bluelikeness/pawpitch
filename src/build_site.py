"""Build the public demo folder (site/) for Cloudflare Pages and audit it for competition data.

site/ = the browser app (web/*.mjs, index.html), the exported scoring model (web/model/pawpitch-model.json),
and the public CLIP ViT-B/32 quantized image encoder split into <25 MiB parts (Pages per-file limit).
Nothing else. Then a leak audit fails the build if anything from the competition data could be in site/:
  1. file allowlist (no images, CSV, npz, pickles; only the expected names)
  2. no PetID / RescuerID / Pawpularity Id token appears in any text file
  3. no 8-word run of any listing description appears in any text file
  4. the model JSON has only aggregate parameters (expected keys, no array as long as a per-pet table)
  5. the CLIP parts rebuild a file whose SHA-256 equals the public Hugging Face file (unchanged third-party weights)
Usage: python -I src/build_site.py [--no-hf-check]   -> site/, outputs/site_audit.json
"""
import hashlib
import json
import re
import shutil
import sys
import urllib.request
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
WEB, SITE, DATA = ROOT / "web", ROOT / "site", ROOT / "data"
CLIP = ROOT / "models" / "clip-b32" / "vision_model_quantized.onnx"
HF_URL = "https://huggingface.co/Xenova/clip-vit-base-patch32/resolve/main/onnx/vision_model_quantized.onnx"
PART = 20 * 1024 * 1024  # 20 MiB < 25 MiB Pages limit
APP_FILES = ["index.html", "app.mjs", "clip.mjs", "copy.mjs", "pawpitch-score.mjs", "share-card.mjs", "card-copy.mjs", "events.mjs",
             "first-visit.mjs", "fund/p.css", "fund/p.js", "fund/favicon.svg",
             "privacy.html", "delete.html", "fund/delete.js"]
sys.stdout.reconfigure(encoding="utf-8")

HEADERS = """/*
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  Permissions-Policy: camera=(), microphone=(), geolocation=(), interest-cohort=()
  Content-Security-Policy: default-src 'self'; script-src 'self' https://cdn.jsdelivr.net 'wasm-unsafe-eval'; connect-src 'self' https://cdn.jsdelivr.net https://huggingface.co https://*.hf.co; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; worker-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'
/model/clip/*
  Cache-Control: public, max-age=31536000, immutable
/fund/*
  Cache-Control: public, max-age=3600
/model/pawpitch-model.json
  Cache-Control: public, max-age=3600
"""

NOTICE = """PawPitch public demo — third-party components and data notice

* Image encoder: CLIP ViT-B/32 (OpenAI, MIT License), ONNX export and int8 quantization by Xenova
  (https://huggingface.co/Xenova/clip-vit-base-patch32, file onnx/vision_model_quantized.onnx), unchanged,
  split into parts for hosting. SHA-256 of the whole file is in model/clip/manifest.json.
* Runtime: onnxruntime-web 1.20.1 (Microsoft, MIT License), loaded from cdn.jsdelivr.net.
* Scoring model (model/pawpitch-model.json): aggregate parameters (decision-tree splits, PCA basis, isotonic
  calibration points, a linear photo-appeal head, effect-size estimates) learned from the PetFinder.my Kaggle
  competition data. It contains no listing rows, photos, descriptions, names or IDs; the competition data
  itself is not redistributed here.
* Photos you add stay in your browser. Nothing is uploaded.
"""


def build():
    if SITE.exists():
        shutil.rmtree(SITE)
    (SITE / "model" / "clip").mkdir(parents=True)
    for f in APP_FILES:
        (SITE / f).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(WEB / f, SITE / f)
    shutil.copy2(WEB / "model" / "pawpitch-model.json", SITE / "model" / "pawpitch-model.json")
    raw = CLIP.read_bytes()
    parts = []
    for i in range(0, len(raw), PART):
        name = f"vision_q.part{i // PART}.bin"
        chunk = raw[i:i + PART]
        (SITE / "model" / "clip" / name).write_bytes(chunk)
        parts.append({"file": name, "bytes": len(chunk), "sha256": hashlib.sha256(chunk).hexdigest()})
    man = {"name": "Xenova/clip-vit-base-patch32 onnx/vision_model_quantized.onnx", "bytes": len(raw),
           "sha256": hashlib.sha256(raw).hexdigest(), "parts": parts}
    (SITE / "model" / "clip" / "manifest.json").write_text(json.dumps(man, indent=1), encoding="utf-8")
    (SITE / "_headers").write_text(HEADERS, encoding="utf-8")
    (SITE / "NOTICE.txt").write_text(NOTICE, encoding="utf-8")
    (SITE / "robots.txt").write_text("User-agent: *\nAllow: /\n", encoding="utf-8")
    return man


def audit(man, hf_check=True):
    res = {"checks": {}}
    files = sorted(p for p in SITE.rglob("*") if p.is_file())
    rel = [p.relative_to(SITE).as_posix() for p in files]
    res["files"] = [{"path": r, "bytes": p.stat().st_size} for r, p in zip(rel, files)]
    res["total_bytes"] = sum(p.stat().st_size for p in files)

    # 1. allowlist
    allowed = set(APP_FILES) | {"model/pawpitch-model.json", "model/clip/manifest.json", "_headers", "NOTICE.txt",
                                "robots.txt"} | {f"model/clip/{p['file']}" for p in man["parts"]}
    bad = [r for r in rel if r not in allowed]
    too_big = [r for r, p in zip(rel, files) if p.stat().st_size > 25 * 1024 * 1024]
    res["checks"]["1_allowlist"] = {"ok": not bad and not too_big, "unexpected": bad, "over_25MiB": too_big}

    texts = {r: p.read_text(encoding="utf-8") for r, p in zip(rel, files) if not r.endswith(".bin")}

    # 2. IDs
    ad_tr = pd.read_csv(DATA / "petfinder-adoption-prediction" / "train" / "train.csv")
    ad_te = pd.read_csv(DATA / "petfinder-adoption-prediction" / "test" / "test.csv")
    paw = pd.read_csv(DATA / "petfinder-pawpularity-score" / "train.csv")
    ids = set(ad_tr.PetID) | set(ad_te.PetID) | set(ad_tr.RescuerID) | set(ad_te.RescuerID) | set(paw.Id)
    hits = {}
    for r, t in texts.items():
        found = sorted(set(re.findall(r"[0-9a-f]{9,32}", t)) & ids)
        if found:
            hits[r] = found[:10]
    res["checks"]["2_ids"] = {"ok": not hits, "n_ids_checked": len(ids), "hits": hits}

    # 3. description text (8-word shingles)
    def shingles(s, k=8):
        w = re.findall(r"[a-z0-9']+", str(s).lower())
        return {" ".join(w[i:i + k]) for i in range(len(w) - k + 1)}
    desc = set()
    for d in pd.concat([ad_tr.Description, ad_te.Description]).dropna():
        desc |= shingles(d)
    dh = {r: sorted(shingles(t) & desc)[:3] for r, t in texts.items()}
    dh = {r: v for r, v in dh.items() if v}
    res["checks"]["3_description_text"] = {"ok": not dh, "n_shingles_checked": len(desc), "hits": dh}

    # 4. model JSON is aggregate only
    m = json.loads(texts["model/pawpitch-model.json"])
    n_rows = min(len(ad_tr), len(paw))
    longest = []
    def walk(o, path):
        if isinstance(o, dict):
            for k, v in o.items():
                walk(v, f"{path}.{k}")
        elif isinstance(o, list):
            if path != ".longstay.trees":
                longest.append((len(o), path))
            for i, v in enumerate(o[:1] if path == ".longstay.trees" else []):
                walk(v, f"{path}[]")
            if path != ".longstay.trees":
                for v in o:
                    if isinstance(v, (list, dict)):
                        walk(v, f"{path}[]")
    walk(m, "")
    longest.sort(reverse=True)
    keys_ok = set(m) == {"version", "longstay", "appeal", "coach"}
    max_len = longest[0][0] if longest else 0
    res["checks"]["4_model_aggregate_only"] = {
        "ok": keys_ok and max_len < n_rows / 10, "top_level_keys": sorted(m), "longest_arrays": longest[:4],
        "n_trees": len(m["longstay"]["trees"]), "smallest_table_rows": n_rows}

    # 5. CLIP = unchanged public file
    rebuilt = hashlib.sha256(b"".join((SITE / "model" / "clip" / p["file"]).read_bytes() for p in man["parts"])).hexdigest()
    c5 = {"rebuilt_sha256": rebuilt, "manifest_sha256": man["sha256"]}
    if hf_check:
        req = urllib.request.Request(HF_URL, method="HEAD", headers={"User-Agent": "pawpitch-build"})
        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *a, **k):
                return None
        try:
            urllib.request.build_opener(NoRedirect).open(req, timeout=30)
        except urllib.error.HTTPError as e:  # 302 to the CDN carries the LFS sha256 in X-Linked-Etag
            c5["huggingface_sha256"] = (e.headers.get("X-Linked-Etag") or "").strip('"')
            c5["huggingface_bytes"] = int(e.headers.get("X-Linked-Size") or 0)
    c5["ok"] = rebuilt == man["sha256"] and (not hf_check or c5.get("huggingface_sha256") == rebuilt)
    res["checks"]["5_clip_unchanged_public_file"] = c5
    res["ok"] = all(c["ok"] for c in res["checks"].values())
    return res


if __name__ == "__main__":
    man = build()
    res = audit(man, hf_check="--no-hf-check" not in sys.argv)
    (ROOT / "outputs" / "site_audit.json").write_text(json.dumps(res, indent=1), encoding="utf-8")
    print(json.dumps({k: v for k, v in res.items() if k != "files"}, indent=1))
    print(f"{len(res['files'])} files, {res['total_bytes'] / 1e6:.1f} MB -> {SITE}")
    sys.exit(0 if res["ok"] else 1)
