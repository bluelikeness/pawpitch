// Coach panel copy (fixed templates). Follows docs/coach-copy-principles.md:
// associations not promises; calibrated numbers with a range, rounded to 1 pt; "May help" without a number when the
// within-rescuer evidence is uncertain; risk framed as how much help a pet needs; max 3 suggestions.
// (SNS card copy is a separate, undecided component and is not handled here.)

const pts = (v) => Math.max(1, Math.round(v));

export function riskBand(r) {
  if (r >= 0.4) return { level: "high", title: "Needs extra help", body: "Similar listings often waited 100+ days. A campaign for this pet is worth starting early." };
  if (r >= 0.2) return { level: "mid", title: "Could use a boost", body: "Small changes to the listing may help this pet stand out." };
  return { level: "low", title: "Likely to do well", body: "Similar listings usually found homes without extra help." };
}

export function describe(s) {
  const n = !s.uncertain && s.delta_pp >= 1;
  const est = n ? ` About ${pts(s.delta_pp)} pts lower long-stay risk (${Math.round(s.range_pp[0])}–${pts(s.range_pp[1])}).` : "";
  switch (s.key) {
    case "cover":
      return { title: `Use photo ${s.to} as the cover`, body: `Covers like this one tend to get more attention.${est || " Small effect."}`, tag: n ? "Estimated" : "May help", photo: s.to };
    case "fee":
      return { title: `Waive the RM ${s.from} fee and fund it with a campaign`, body: `Fee-free listings tend to find homes faster.${est || " Small effect."}`, tag: n ? "Estimated" : "May help" };
    case "photos":
      return { title: `Add ${s.to - s.from} more photo${s.to - s.from > 1 ? "s" : ""} (${s.to} total)`, body: "May help — more photos give adopters and donors more to share.", tag: "May help" };
    case "video":
      return { title: "Add a short video", body: "May help — the evidence is weaker for video.", tag: "May help" };
    default:
      return { title: s.key, body: "", tag: "May help" };
  }
}

export function combinedLine(risk, combined, nEstimated) {
  if (nEstimated < 1 || risk - combined < 0.01) return null;
  return `If you do the estimated changes, long-stay risk could drop from ${Math.round(100 * risk)}% to about ${Math.round(100 * combined)}%.`;
}

export const SOURCE_LINE = "Estimated from ~15,000 past PetFinder.my listings, comparing listings within the same rescuer. Associations, not guarantees.";

// Shown under the risk when the rescuer has followed an estimated suggestion (cover photo, fee waiver): the headline
// moves only by the same within-rescuer estimate the suggestion promised, never by the larger cross-rescuer jump.
const LEVER = { cover: "new cover photo", fee: "fee waived" };
export function appliedLine(start, shown, range, applied) {
  if (!applied || !applied.length) return null;
  const what = applied.map((o) => LEVER[o.key] || o.key).join(" + ");
  const r = range ? ` (range ${Math.round(100 * range[0])}–${Math.round(100 * range[1])}%)` : "";
  return `Was ${Math.round(100 * start)}% before your changes (${what}). Now about ${Math.round(100 * shown)}%${r}, `
    + "using the same estimate as the suggestion.";
}
