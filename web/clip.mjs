// CLIP ViT-B/32 image encoder in the browser (onnxruntime-web, WASM, CPU).
// Same quantized ONNX file used to build every training feature. Preprocessing mirrors src/embed_images.py:
// shortest edge -> 224 (Pillow-exact bicubic, implemented below), centre crop 224, CLIP mean/std, CHW.

// Public demo: the same file, self-hosted in <25 MiB parts (Cloudflare Pages per-file limit) + a manifest with SHA-256.
// The original Hugging Face URL still works through ?clip=<url> (a plain .onnx URL is fetched in one piece).
export const CLIP_URL_DEFAULT = "./model/clip/manifest.json";
export const CLIP_URL_HF =
  "https://huggingface.co/Xenova/clip-vit-base-patch32/resolve/main/onnx/vision_model_quantized.onnx";
export const CLIP_BYTES_APPROX = 89_117_001;
const MEAN = [0.48145466, 0.4578275, 0.40821073];
const STD = [0.26862954, 0.26130258, 0.27577711];
const CACHE = "pawpitch-models-v1";
const PRE_MAX = 896; // 4x the model input
const isManifest = (url) => /manifest\.json(\?|$)/.test(url);
const cacheKey = (url) => new URL(url, location.href).href;

// True when the image model is already in this browser's cache (no download needed).
export async function isModelCached(url = CLIP_URL_DEFAULT) {
  if (!("caches" in globalThis)) return false;
  try { return Boolean(await (await caches.open(CACHE)).match(cacheKey(url))); } catch { return false; }
}

async function readAll(res, onChunk) {
  const reader = res.body.getReader();
  const parts = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); onChunk(value.length);
  }
  return parts;
}
const concat = (parts, n) => { const b = new Uint8Array(n); let o = 0; for (const p of parts) { b.set(p, o); o += p.length; } return b; };
const hex = (buf) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, "0")).join("");

// Download once, then serve from the browser's Cache Storage (repeat visits cost no bandwidth).
// onProgress(fraction, fromCache, bytesSoFar, totalBytes)
export async function fetchModelBytes(url, onProgress = () => {}) {
  const key = cacheKey(url);
  const cache = "caches" in globalThis ? await caches.open(CACHE) : null;
  const hit = cache && (await cache.match(key));
  if (hit) { onProgress(1, true, 0, 0); return new Uint8Array(await hit.arrayBuffer()); }
  let parts = [], got = 0, total = 0, sha = null;
  const tick = (n) => { got += n; if (total) onProgress(Math.min(got / total, 1), false, got, total); };
  if (isManifest(url)) {
    const man = await (await fetch(url)).json();
    total = man.bytes; sha = man.sha256;
    for (const p of man.parts) { // sequential: steady progress, low peak memory on phones
      const res = await fetch(new URL(p.file, new URL(url, location.href)).href);
      if (!res.ok) throw new Error(`model download failed: ${res.status}`);
      parts.push(...(await readAll(res, tick)));
    }
  } else {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`model download failed: ${res.status}`);
    total = Number(res.headers.get("content-length")) || 0;
    parts = await readAll(res, tick);
  }
  const bytes = concat(parts, got);
  parts = null;
  if (sha && globalThis.crypto?.subtle) {
    const h = hex(await crypto.subtle.digest("SHA-256", bytes));
    if (h !== sha) throw new Error("model download was corrupted (checksum mismatch) — please reload");
  }
  if (cache) {
    try { await cache.put(key, new Response(bytes, { headers: { "content-type": "application/octet-stream" } })); }
    catch { /* storage full or private mode: works this visit, downloads again next time */ }
  }
  onProgress(1, false, got, total);
  return bytes;
}

// Pillow-compatible bicubic resize (Resample.c: support scaled by the downscale factor, a = -0.5,
// 22-bit fixed-point coefficients, horizontal pass then vertical pass, uint8 clipping after each pass).
function bicubic(x) {
  x = Math.abs(x);
  if (x < 1) return (1.5 * x - 2.5) * x * x + 1;
  if (x < 2) return (((x - 5) * x + 8) * x - 4) * -0.5;
  return 0;
}
const PREC = 22, ONE = 2 ** PREC, HALF = 2 ** (PREC - 1);
function coeffs(inSize, outSize) {
  const scale = inSize / outSize, fs = Math.max(scale, 1), support = 2 * fs, ss = 1 / fs;
  const bounds = new Int32Array(outSize * 2), ks = [];
  for (let xx = 0; xx < outSize; xx++) {
    const center = (xx + 0.5) * scale;
    const xmin = Math.max(Math.trunc(center - support + 0.5), 0);
    const xmax = Math.min(Math.trunc(center + support + 0.5), inSize) - xmin;
    const k = new Float64Array(xmax);
    let ww = 0;
    for (let x = 0; x < xmax; x++) { k[x] = bicubic((x + xmin - center + 0.5) * ss); ww += k[x]; }
    for (let x = 0; x < xmax; x++) {
      const v = ww !== 0 ? k[x] / ww : k[x];
      k[x] = Math.trunc(v * ONE + (v < 0 ? -0.5 : 0.5));
    }
    bounds[2 * xx] = xmin; bounds[2 * xx + 1] = xmax; ks.push(k);
  }
  return { bounds, ks };
}
const clip8 = (v) => { v = Math.floor(v / ONE); return v < 0 ? 0 : v > 255 ? 255 : v; };

function resizeRGB(src, w, h, nw, nh) { // src: RGBA Uint8ClampedArray -> RGB Uint8Array
  let cur = new Uint8Array(w * h * 3);
  for (let i = 0; i < w * h; i++) { cur[i * 3] = src[i * 4]; cur[i * 3 + 1] = src[i * 4 + 1]; cur[i * 3 + 2] = src[i * 4 + 2]; }
  let cw = w;
  if (nw !== w) {
    const { bounds, ks } = coeffs(w, nw), out = new Uint8Array(nw * h * 3);
    for (let y = 0; y < h; y++) {
      for (let xx = 0; xx < nw; xx++) {
        const xmin = bounds[2 * xx], n = bounds[2 * xx + 1], k = ks[xx];
        let r = HALF, g = HALF, b = HALF;
        for (let x = 0; x < n; x++) { const p = (y * w + xmin + x) * 3; r += cur[p] * k[x]; g += cur[p + 1] * k[x]; b += cur[p + 2] * k[x]; }
        const o = (y * nw + xx) * 3; out[o] = clip8(r); out[o + 1] = clip8(g); out[o + 2] = clip8(b);
      }
    }
    cur = out; cw = nw;
  }
  if (nh !== h) {
    const { bounds, ks } = coeffs(h, nh), out = new Uint8Array(cw * nh * 3);
    for (let yy = 0; yy < nh; yy++) {
      const ymin = bounds[2 * yy], n = bounds[2 * yy + 1], k = ks[yy];
      for (let x = 0; x < cw; x++) {
        let r = HALF, g = HALF, b = HALF;
        for (let y = 0; y < n; y++) { const p = ((ymin + y) * cw + x) * 3; r += cur[p] * k[y]; g += cur[p + 1] * k[y]; b += cur[p + 2] * k[y]; }
        const o = (yy * cw + x) * 3; out[o] = clip8(r); out[o + 1] = clip8(g); out[o + 2] = clip8(b);
      }
    }
    cur = out;
  }
  return cur;
}

export function preprocess(bitmap) {
  const w = bitmap.width, h = bitmap.height, s = 224 / Math.min(w, h);
  const nw = Math.max(224, Math.round(w * s)), nh = Math.max(224, Math.round(h * s));
  const canvas = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(w, h) : Object.assign(document.createElement("canvas"), { width: w, height: h });
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0);
  const rgb = resizeRGB(ctx.getImageData(0, 0, w, h).data, w, h, nw, nh);
  const l = Math.floor((nw - 224) / 2), t = Math.floor((nh - 224) / 2);
  const out = new Float32Array(3 * 224 * 224);
  for (let y = 0; y < 224; y++) {
    for (let x = 0; x < 224; x++) {
      const p = ((t + y) * nw + l + x) * 3, i = y * 224 + x;
      for (let c = 0; c < 3; c++) out[c * 224 * 224 + i] = (rgb[p + c] / 255 - MEAN[c]) / STD[c];
    }
  }
  return out;
}

export async function createClip(ort, url = CLIP_URL_DEFAULT, onProgress) {
  const bytes = await fetchModelBytes(url, onProgress);
  const session = await ort.InferenceSession.create(bytes, { executionProviders: ["wasm"] });
  const outName = session.outputNames[0]; // image_embeds (512)
  async function embedBitmap(bitmap) {
    const input = new ort.Tensor("float32", preprocess(bitmap), [1, 3, 224, 224]);
    const e = (await session.run({ pixel_values: input }))[outName].data;
    let n = 0;
    for (const v of e) n += v * v;
    n = Math.sqrt(n);
    return Float32Array.from(e, (v) => v / n);
  }
  async function embedBlob(blob) {
    // no colour-profile conversion (Pillow ignores ICC profiles); EXIF orientation is still applied
    let bmp = await createImageBitmap(blob, { colorSpaceConversion: "none", premultiplyAlpha: "none" });
    // Phone photos (12 MP) first go down to 896 px on the short side with the browser's high-quality filter, then the
    // Pillow-exact bicubic takes them to 224. Saves ~150 MB peak memory and 2/3 of the time on phones. Training photos
    // (PetFinder.my listings, mostly <= 640 px) never take this branch, so training/browser parity is unchanged.
    const short = Math.min(bmp.width, bmp.height);
    if (short > PRE_MAX) {
      const s = PRE_MAX / short;
      const small = await createImageBitmap(bmp, { resizeWidth: Math.round(bmp.width * s), resizeHeight: Math.round(bmp.height * s),
        resizeQuality: "high", colorSpaceConversion: "none", premultiplyAlpha: "none" });
      bmp.close?.(); bmp = small;
    }
    try { return await embedBitmap(bmp); } finally { bmp.close?.(); }
  }
  return { embedBitmap, embedBlob };
}
