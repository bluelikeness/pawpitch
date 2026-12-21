"""Compute CLIP ViT-B/32 image embeddings with onnxruntime (CPU) for a folder of images.

Usage: python -I src/embed_images.py <image_dir> <out.npz> [--model quantized|fp32] [--limit N]
Writes ids (file stem) and L2-normalised 512-d embeddings. Resumable: skips if out file exists.
The same quantized ONNX model can run in the browser (onnxruntime-web), so offline features match deployment.
"""
import argparse
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import onnxruntime as ort
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
MEAN = np.array([0.48145466, 0.4578275, 0.40821073], dtype=np.float32)
STD = np.array([0.26862954, 0.26130258, 0.27577711], dtype=np.float32)


def preprocess(path):
    """CLIP preprocessing: shortest edge 224 (bicubic), center crop 224, scale, normalise, CHW."""
    try:
        im = Image.open(path).convert("RGB")
    except Exception:
        return None
    w, h = im.size
    s = 224 / min(w, h)
    im = im.resize((max(224, round(w * s)), max(224, round(h * s))), Image.BICUBIC)
    w, h = im.size
    l, t = (w - 224) // 2, (h - 224) // 2
    a = np.asarray(im.crop((l, t, l + 224, t + 224)), dtype=np.float32) / 255.0
    return ((a - MEAN) / STD).transpose(2, 0, 1)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("image_dir")
    ap.add_argument("out")
    ap.add_argument("--model", default="quantized", choices=["quantized", "fp32"])
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--batch", type=int, default=32)
    ap.add_argument("--pattern", default="*.jpg", help="glob, e.g. '*-1.jpg' for first photo per pet")
    a = ap.parse_args()

    out = Path(a.out)
    if out.exists():
        print("exists, skip:", out)
        return
    files = sorted(Path(a.image_dir).glob(a.pattern))
    if a.limit:
        files = files[: a.limit]
    name = "vision_model_quantized.onnx" if a.model == "quantized" else "vision_model.onnx"
    so = ort.SessionOptions()
    so.intra_op_num_threads = 12
    sess = ort.InferenceSession(str(ROOT / "models" / "clip-b32" / name), so, providers=["CPUExecutionProvider"])

    ids, embs, t0 = [], [], time.time()
    with ThreadPoolExecutor(4) as pool:
        for i in range(0, len(files), a.batch):
            chunk = files[i : i + a.batch]
            arrs = list(pool.map(preprocess, chunk))
            keep = [(f, x) for f, x in zip(chunk, arrs) if x is not None]
            if not keep:
                continue
            e = sess.run(None, {"pixel_values": np.stack([x for _, x in keep])})[0]
            embs.append(e / np.linalg.norm(e, axis=1, keepdims=True))
            ids += [f.stem for f, _ in keep]
            if (i // a.batch) % 20 == 0:
                done = i + len(chunk)
                print(f"{done}/{len(files)}  {done / (time.time() - t0):.1f} img/s", flush=True)
    np.savez_compressed(out, ids=np.array(ids), emb=np.concatenate(embs).astype(np.float32))
    print("saved", out, len(ids), f"{time.time() - t0:.0f}s")


if __name__ == "__main__":
    main()
