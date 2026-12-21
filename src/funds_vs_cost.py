"""Expected funds vs. operating cost per 1,000 active users per month (Writeup requirement).

Nothing here is measured from real donors: PawPitch has no live donation data yet (event collection is off).
Funds are a transparent funnel over stated assumptions; the "mid" funnel is the one the synthetic traffic test used
(outputs/traffic_week8.json), and low/high halve or double the uncertain steps. Costs come from the metered cost model
(outputs/cost_model_week8.json, week-8 policy: 90-day photo retention, 800 px <= 100 KB photos).

Usage: python -I src/funds_vs_cost.py  -> outputs/funds_vs_cost.json
"""
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "outputs"
traffic = json.loads((OUT / "traffic_week8.json").read_text(encoding="utf-8"))
cost = json.loads((OUT / "cost_model_week8.json").read_text(encoding="utf-8"))
A = traffic["assumptions"]

RM_PER_USD = 4.4  # assumption for display only; costs are billed in USD, donations arrive in RM
avg_amount = sum(A["amounts"]) / len(A["amounts"])
reach_mid = sum(A["reach"]) / 2
open_mid = sum(A["open_rate"][b] * w for b, w in A["bands"].items())

SCEN = {
    #        share of active users who publish a campaign page, people reached per campaign, open rate, donate-click rate
    "low": {"publish": 0.10, "reach": reach_mid, "open": open_mid / 2, "donate_click": A["donate_click"] / 2},
    "mid": {"publish": 0.30, "reach": reach_mid, "open": open_mid, "donate_click": A["donate_click"]},
    "high": {"publish": 0.50, "reach": reach_mid * 2, "open": open_mid, "donate_click": A["donate_click"] * 2},
}

# monthly cost of the whole system at a given number of campaigns (week-8 policy row of the cost model)
policy = [o for o in cost["storage_options"] if "week 8 policy" in o["label"]][0]
free_max = policy["free_plan_max_campaigns_per_month"]
usd_per_campaign_paid = policy["usd_at_100k"] / 100_000  # marginal cost once past the free plan


def stripe_fee_rm(amount):
    return 0.03 * amount + 1.0  # Malaysian cards / FPX: 3% + RM 1 (week-7 price check)


res = {"note": "Assumption-driven estimate, not measured donations. Per 1,000 active users (rescuers/shelters using the coach) per month.",
       "rm_per_usd_assumed": RM_PER_USD, "avg_gift_rm": round(avg_amount, 1),
       "stay_share": round(1 - A["leave_early"], 2), "pay_share": A["pay"], "scenarios": {}}
for k, s in SCEN.items():
    campaigns = 1000 * s["publish"]
    gifts_per_campaign = s["reach"] * s["open"] * (1 - A["leave_early"]) * s["donate_click"] * A["pay"]
    gross = campaigns * gifts_per_campaign * avg_amount
    fees = campaigns * gifts_per_campaign * stripe_fee_rm(avg_amount)
    cost_usd_alone = 0.0 if campaigns <= free_max else campaigns * usd_per_campaign_paid
    cost_usd_at_scale = campaigns * usd_per_campaign_paid  # share of the bill when many groups run on one paid account
    res["scenarios"][k] = {
        **{kk: round(v, 3) for kk, v in s.items()},
        "campaigns": round(campaigns), "gifts_per_campaign": round(gifts_per_campaign, 3),
        "gross_rm": round(gross), "stripe_fees_rm": round(fees), "net_rm": round(gross - fees),
        "net_usd": round((gross - fees) / RM_PER_USD),
        "hosting_inference_usd_free_plan": cost_usd_alone,
        "hosting_inference_usd_share_at_100k_campaigns": round(cost_usd_at_scale, 2),
        "cost_as_share_of_net": (round(cost_usd_at_scale * RM_PER_USD / (gross - fees), 5) if gross > fees else None),
    }
res["free_plan_max_campaigns_per_month"] = free_max
res["inference_usd"] = 0.0  # all model inference runs in the user's browser (CLIP ONNX + 1.25 MB scoring model)
(OUT / "funds_vs_cost.json").write_text(json.dumps(res, indent=1), encoding="utf-8")
print(json.dumps(res, indent=1))
