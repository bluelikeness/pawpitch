# Third-party components

These are used by PawPitch but are not part of this repository's code, and keep their own licenses.

| Component | How it is used | License |
|---|---|---|
| CLIP ViT-B/32 (OpenAI), ONNX export and int8 quantization by Xenova (`Xenova/clip-vit-base-patch32`, `onnx/vision_model_quantized.onnx`) | Image encoder, run in the browser; served unchanged in 20 MiB parts by the deployed site (not in this repository) | MIT |
| onnxruntime-web (Microsoft) | Runs CLIP in the browser, loaded from the jsDelivr CDN | MIT |
| LightGBM, scikit-learn, pandas, NumPy, SciPy, Pillow, onnxruntime | Training and export (Python) | MIT / BSD-3-Clause |
| Playwright | Browser tests | Apache-2.0 |
| Wrangler / workerd (Cloudflare) | Local runtime and deployment of the Workers | MIT / Apache-2.0 |

## Data

PawPitch was trained and validated on the Kaggle datasets *PetFinder.my Adoption Prediction* and
*PetFinder.my – Pawpularity Contest*, under the competition rules (non-commercial use, no redistribution).
No competition data — rows, descriptions, IDs or photos — is included in this repository or served by the app.
The scoring model in `web/model/pawpitch-model.json` contains only aggregate model parameters.
