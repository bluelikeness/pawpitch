<!--
Writeup 초안 (9주차, 2026-12-21). Kaggle Writeup에 그대로 붙일 영어 본문이다. 1,500단어 제한이고, 본문만 센다.
[대괄호] 안은 제출 직전에 채운다. 영상 링크, GitHub 저장소, 공개 데모에서 모금 기능이 켜진 주소, Notebook 링크가 해당한다.
숫자는 모두 docs/week1~9 보고서와 outputs/*.json에서 가져왔다. 출처는 맨 아래 "근거 표"에 있다(제출할 때는 뺀다).
-->

# PawPitch: a campaign coach that helps rescuers raise money for the pets who need it most

**Live system:** https://pawpitch-fund.bluelikeness.workers.dev · **Video (3 min):** [YOUTUBE] · **Notebook:** [KAGGLE NOTEBOOK] · **Code:** https://github.com/bluelikeness/pawpitch

## The problem

Rescuers in Malaysia fundraise one pet at a time on social media, with little time and no data: *which pet should
I fundraise for first, and what should the post look like?*

PawPitch is a free web tool for rescuers and shelters. It does four things:
1. **Scores long-stay risk:** how likely a listing is to wait 100+ days, so rescuers start early for those pets.
2. **Coaches the listing.** It says which photo to use as the cover and whether waiving the fee (and funding it
   with a campaign) is likely to help. Numbers are shown only where the evidence holds within the same rescuer. When the rescuer follows a suggestion,
   the risk moves by that same estimate, not by the larger raw model change.
3. **Makes a share card and a campaign page.** It produces a 4:5 or 1:1 image card, a message written from fixed
   templates (no LLM) that the rescuer can edit, and a tracked link to a donation page for that pet.
4. **Learns which card variant works.** A bandit picks the card layout and cover photo for each share and learns
   from bot-filtered human opens.

All model inference runs **in the user's browser**: a quantized CLIP ViT-B/32 (ONNX, 89 MB, downloaded once) plus a
1.25 MB scoring model. Photos never leave the device until the rescuer chooses to publish a campaign page.

## Who pays, and how money reaches rescuers

- **Donors pay.** People who see a shared card open the pet's page and give RM 10–100 via Stripe Checkout.
- **Where it goes.** Each gift is tagged with campaign and card variant. In production, one of two routes:
  - **(a) Stripe Connect.** It is paid to the rescuer's or shelter's own Stripe account.
  - **(b) PetFinder.my's donation account.** It is earmarked per pet and paid out by PetFinder.my.

  Which route is PetFinder.my's call; the code only needs the destination account.
- **PawPitch takes no cut.** Only Stripe's fee (3% + RM 1 for Malaysian cards/FPX) is deducted, so buttons start at RM 10.
- **What is simulated.** No real money moves. The live demo shows a clearly labelled test payment screen that
  sends the same signed confirmation a Stripe webhook would. The Stripe path itself was tested against a
  Stripe-compatible test server (same request shapes, `Stripe-Signature` HMAC, idempotency keys); live keys are refused in code.
  Tested end to end: page → link → RM 25 payment → total updates, plus duplicate/out-of-order webhooks, Stripe
  timeouts, and a database failure right after checkout (the webhook recovers the gift from its metadata).

**Safeguards against bots and abuse**
- A view counts only if the page was visible for 1.5 s, proven by a signed token. Known preview bots and
  crawlers are filtered by browser signature.
- Each visitor is counted once per day through a daily-rotating hash. No IP address or browser signature is
  stored.
- Checkout attempts are rate-limited, and amounts are limited to a fixed range.

The filter caught 30 of 31 bots (missed: a stealth bot hiding its automation flags) and wrongly blocked 1 of 19
real browsers (Opera Mini, extreme data saving). In a 5,000-request synthetic traffic test with known ground truth,
human opens, donations and Stripe retries matched exactly; preview bots and crawlers were never counted.

## Data science and validation

There are **no donation labels** in the starter data. So we model *attention* as a proxy and close the loop
with a bandit on real events.

**Long-stay risk.** The model is LightGBM on profile fields plus 16 PCA components of the cover-photo CLIP
embedding. We dropped the paid sentiment API features because they add at most 0.002 AUC but would mean a recurring API bill.

| Validation | Result |
|---|---|
| Group 5-fold CV by rescuer (a rescuer's pets never appear in both train and validation) | AUC **0.783** |
| Logistic regression baseline | AUC 0.668 |
| Random split (leaky; shown to explain why we group by rescuer) | inflates AUC by about 0.05 |
| Calibration (nested isotonic) | ECE **0.009** |
| Riskiest 10% of listings | long-stay rate 2.45× the average |
| Error analysis (species, age, photos, rescuer size) | AUC 0.77–0.78 in most segments; weakest for listings with no photo (0.70) and one-off rescuers (0.72), so risk is shown as a band, not a precise number |

**Photo appeal.** A Ridge head (2 KB) on the CLIP embedding, trained on Pawpularity.
- RMSE **18.04**, against 20.59 for predicting the mean. It is used only to *rank* a rescuer's own photos.
- **External check:** the score, trained on page views, also separates adoption outcomes on the *other* dataset
  (AUC 0.64).
- Only 26% of listings already use their best photo as the cover.

**Honest effect sizes.** The model would happily tell rescuers to "add a name" or "write a longer description".
Within the same rescuer, both effects **reverse sign**, so the coach never suggests them.
We re-estimated each suggestion within rescuers (fixed effects, rescuer-cluster bootstrap) and show a number only
where the 90% interval excludes zero, i.e. cover photo and fee ("about 3 pts lower long-stay risk (1–5)"). Photo
count and video say "may help" without a number. Risk is framed as how much help a pet needs, never as a judgment
of the pet.

**Learning loop.** Thompson sampling with partial pooling across risk bands; reward = human opens within 48 h,
capped at 10. Our first reward ("opened at least once") saturated in simulation (97% of shares scored 1). With
made-up effect sizes, the capped reward puts 55% of cards on the best variant and gives +5.5% human opens over
random assignment; without the bot filter, only +0.9%, because preview bots open nearly every share. We claim
no more than that.

**Share-card message (no LLM).** Fixed English templates state only what the rescuer entered ("vaccinated" only
if ticked, "fee-free" only if the fee is 0), never use guilt or false urgency, and ask for money only when a
donation page exists. The risk band picks the default style; the rescuer can switch or rewrite it. 2.5 million
generated messages and all 14,993 starter-data profiles passed with zero rule violations, and every message fits
the card in Chrome.

**Model to product.** The browser scorer matches Python on 300/300 pets (suggestion order included); browser CLIP
embeddings match at cosine 0.986; an emulated low-end phone needs about 2.4 s and 0.5 GB per photo.

## Cost per 1,000 users vs. funds raised

Hosting is Cloudflare Workers (static assets) and D1; inference runs in the browser, so no GPU or paid API. We
metered every request type on the local Workers runtime and priced it with Cloudflare's published limits.

| Item | Result |
|---|---|
| Hosting + inference, 1,000 active users/month | **$0** (free plan) |
| Free plan capacity | about 11,500 campaign pages/month. Photos are 800 px and ≤100 KB, and are deleted after 90 days. |
| 10,000 campaigns/month | $0 |
| 100,000 campaigns/month | about $34/month |

**Expected funds.** These are assumptions, not measurements. We use the same funnel as our traffic test: a card
reaches 22 people on average, 25% open it, 5% of visitors start a gift, 75% complete it, and the average gift is
RM 34.5.

| Per 1,000 active users / month | Low | Mid | High |
|---|---|---|---|
| Campaign pages | 100 | 300 | 500 |
| Net to rescuers after Stripe fees | RM 154 | **RM 1,849** | RM 12,327 |
| Hosting + inference | $0 | $0 | $0 |
| Same share on a paid plan at scale | $0.03 | $0.10 | $0.17 |

Operating cost stays below 0.1% of funds even in the low case. The real uncertainty is the funnel, and the event
log and bandit are built to measure it.

## Reliability

87 end-to-end API tests (3 runs in a row), 16 unit tests, a real-Chrome flow from coach to payment, and a build
check that keeps competition data off the public site. Pages close after 90 days and their photos and text are
deleted; a soak test confirmed the space is reused. Testing caught a webhook ordering bug that could have lost a
payment if the database failed mid-write; it is fixed.

## Limitations

- **Proxy labels.** Adoption speed and page views are not donations. The funds table is a scenario, not a
  forecast.
- **Associational, not randomised.** The within-rescuer check removes rescuer-level confounding, but it is not
  an experiment.
- **Simulated payments.** The demo uses a test payment screen, because we could not open a Stripe
  account from our country. Going live needs a Stripe (or PetFinder.my) account and a decision on the payout route.
- **Stealth bots.** A bot that hides its automation flags and runs scripts is counted as a person (1 of 730
  counted opens in the synthetic test).
- **English-only templates.** A Bahasa Malaysia version needs native review.
- **First-visit download** of 93 MB (asked first on mobile data, then cached).
- **Data use.** Competition data is used only for training and validation, never served by the app.

<!--
## 근거 표 (제출할 때는 뺀다)
| 주장 | 출처 |
|---|---|
| AUC 0.783 / 로지스틱 0.668 / 랜덤 분할 +0.05 | docs/week1-report.md, week2-report.md, Notebook 4절 |
| ECE 0.009, 상위 10% 2.45배 | docs/week2-report.md |
| 감성 점수 효과 최대 0.002 | docs/week2-report.md (표 0.765→0.767, 표+사진 0.783→0.784) |
| Ridge RMSE 18.04, 외부 AUC 0.642 (Kaggle 0.648) | docs/week3-report.md |
| 대표 사진이 이미 최선 25.6% | docs/week2-report.md |
| 이름·소개글 방향 반전, 고정효과 보정 | docs/week2-report.md, week3-report.md, coach-copy-principles.md |
| 봇 30/31, 사람 1/19 오차단 | outputs/bot_eval.json |
| 합성 트래픽 정답 일치 | docs/week7-report.md, week8-report.md |
| 밴딧 55%, +5.5%, 봇 필터 없음 +0.9% | outputs/bandit_reward_sim_week7.json, docs/week6-report.md |
| 300/300 일치, 코사인 0.986 | docs/week3-report.md, outputs/site_check_local.json |
| 저가폰 2.4초, 0.5GB | docs/week5-report.md |
| 비용 표 | outputs/cost_model_week8.json, docs/week8-report.md |
| 모금 시나리오 | outputs/funds_vs_cost.json (src/funds_vs_cost.py) |
| 문구 규칙 시험 | outputs/card_copy_check.json, outputs/card_copy_browser.json |
| 시험 수 | outputs/fund_e2e.json (87), fund_unit.json (16) |
-->
