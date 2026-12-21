# PawPitch

**A campaign coach that helps rescuers raise money for the pets who need it most.**
Entry for the Kaggle hackathon [PetFinder.my – AI Fur Good](https://www.kaggle.com/competitions/petfinder-ai-fur-good).
Independent prototype; not an official PetFinder.my service.

- **Live system:** https://pawpitch-fund.bluelikeness.workers.dev (donations are simulated test payments)
- **Privacy notice:** https://pawpitch-fund.bluelikeness.workers.dev/privacy

## What it does

1. **Long-stay risk.** Scores how likely a listing is to wait 100+ days, so rescuers start fundraising early for those pets.
2. **Listing coach.** Says which photo to use as the cover and whether waiving the adoption fee (funded by a campaign)
   is likely to help. Numbers are shown only where the evidence holds within the same rescuer.
3. **Share card + campaign page.** A 4:5 or 1:1 image card, a message from fixed templates (no LLM) that the rescuer
   can edit, and a tracked link to a donation page for that pet.
4. **Learning loop.** A Thompson-sampling bandit picks the card layout and cover photo per share and learns from
   bot-filtered human opens.

All model inference runs **in the browser** (quantized CLIP ViT-B/32 via onnxruntime-web, plus a 1.25 MB scoring model).
Photos leave the device only if the rescuer publishes a campaign page; those pages are deleted after 90 days.

## Repository layout

| Path | What |
|---|---|
| `notebooks/pawpitch_models.ipynb` | End-to-end data analysis and models (same notebook as on Kaggle, `kaggle_kernel/`) |
| `src/` | Training, calibration, export and build scripts (Python) |
| `web/` | Browser app: coach page, CLIP + scoring in JS, share card, card copy templates, privacy and delete pages |
| `web/model/pawpitch-model.json` | Exported scoring model (aggregate parameters only, no per-pet rows) |
| `workers/fund/` | Cloudflare Worker + D1: campaign pages, view counting with bot filter, simulated/Stripe checkout, bandit, 90-day retention |
| `workers/events/` | Earlier stand-alone event-logging prototype (the deployed `/e` endpoint lives in `workers/fund`) |
| `deploy/` | Worker that now serves the "moved" notice on the old demo address |
| `docs/` | Design notes, validation reports and the Writeup draft (mostly Korean; `docs/writeup-draft.md` is English) |

## Data

**The competition data is not in this repository** (competition rules: non-commercial use, no redistribution).
Download the starter data from the competition's Data tab (`kaggle competitions download -c petfinder-ai-fur-good`)
and unzip it so that these folders exist:

```
data/petfinder-adoption-prediction/      # train/train.csv, test/test.csv, train_images/, ...
data/petfinder-pawpularity-score/        # train.csv, test.csv, train/, test/
```

The deployed app never serves competition data. `src/build_site.py` audits the built site for competition IDs,
description text and photos and fails the build if it finds any. This repository was checked the same way before
publishing.

## Reproduce

Python 3.12 and Node 24 were used.

```bash
pip install -r requirements.txt
python -m playwright install chromium        # only for the browser tests

# models (or run notebooks/pawpitch_models.ipynb end to end)
python -I src/embed_images.py                # CLIP embeddings of the competition photos (slow: ~68k images)
python -I src/longstay_v2.py
python -I src/appeal_final.py
python -I src/coach_calibration.py
python -I src/export_web.py                  # -> web/model/pawpitch-model.json

# site: put Xenova/clip-vit-base-patch32 onnx/vision_model_quantized.onnx in models/clip-b32/ first
python -I src/build_site.py                  # -> site/ + leak audit
python -I web/test/make_test_images.py       # synthetic test photos used by the tests

# fundraising Worker, all local (wrangler dev + a fake Stripe server)
node workers/fund/test/unit.mjs
node workers/fund/test/e2e.mjs
node workers/fund/test/sim_e2e.mjs
```

To deploy your own copy: create a D1 database, put its id in `workers/fund/wrangler.jsonc`, apply
`workers/fund/schema.sql`, set the secrets `LINK_SECRET`, `STRIPE_WEBHOOK_SECRET` and `CREATOR_CODE` with
`wrangler secret put`, then `cd workers/fund && npx wrangler deploy`. Everything fits the Cloudflare free plan.

## Licenses

- Code: [MIT](LICENSE)
- Documentation (`docs/`, this README, the Writeup draft): [CC BY 4.0](LICENSE-docs)
- Third-party components keep their own licenses: see [NOTICE.md](NOTICE.md).
