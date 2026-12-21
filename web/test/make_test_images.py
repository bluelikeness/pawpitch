"""Make the two synthetic test photos the tests use (smooth colour gradient + noise; no competition data, no real pet).

outputs/perf_small.jpg (400x300) and outputs/perf_12mp.jpg (4000x3000), byte-identical to the ones web/test/perf_mobile.py writes.
Usage: python -I web/test/make_test_images.py
"""
import io
from pathlib import Path

import numpy as np
from PIL import Image

OUT = Path(__file__).resolve().parents[2] / "outputs"


def synth_jpeg(w, h, seed):
    rng = np.random.default_rng(seed)
    y, x = np.mgrid[0:h, 0:w].astype(np.float32)
    img = np.stack([(x / w) * 200 + 30, (y / h) * 180 + 40, ((x + y) / (w + h)) * 150 + 60], -1)
    img += rng.normal(0, 18, img.shape)
    b = io.BytesIO()
    Image.fromarray(np.clip(img, 0, 255).astype(np.uint8)).save(b, "JPEG", quality=88)
    return b.getvalue()


if __name__ == "__main__":
    OUT.mkdir(exist_ok=True)
    (OUT / "perf_small.jpg").write_bytes(synth_jpeg(400, 300, 0))
    (OUT / "perf_12mp.jpg").write_bytes(synth_jpeg(4000, 3000, 1))
    print("wrote", OUT / "perf_small.jpg", OUT / "perf_12mp.jpg")
