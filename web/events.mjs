// Share / donation event log — client side of docs/event-logging-design.md.
// The public demo has NO collection endpoint: events stay in this page (shown under "What would be recorded")
// and are never sent anywhere. Setting ENDPOINT (after a privacy review and team approval) turns on sending.
// Privacy by construction: only the fields in SCHEMA can be recorded; no photos, names, descriptions, free text,
// links, or device identifiers. A campaign id is random and is not derived from the pet or the rescuer.

export const ENDPOINT = null; // e.g. "https://events.<domain>/e" once the Worker is deployed
export const SCHEMA_VERSION = 1;

const ENUMS = {
  type: ["coach_run", "card_render", "card_download", "card_share", "link_open", "donate_click", "adopt_click", "outcome", "donation"],
  risk_band: ["low", "mid", "high"],
  layout: ["A", "B"],
  cover: ["original", "suggested"],
  // which method filled the card message, never the text: a template style (web/card-copy.mjs), a template the rescuer
  // edited, or the rescuer's own words. "slot_v0" = the rescuer's own words (weeks 5-8 name, kept for old events).
  copy: ["slot_v0", "own", "tpl_intro", "tpl_help", "tpl_share", "tpl_edited"],
  size: ["portrait", "square"],
  channel: ["native", "download", "copy_link"],
  outcome: ["adopted", "funded", "still_waiting"],
};
const INTS = { n_suggestions: [0, 10], n_photos: [0, 30], amount_bucket: [0, 6] };
const FIELDS = new Set(["v", "type", "cid", "ts", ...Object.keys(ENUMS).filter((k) => k !== "type"), ...Object.keys(INTS)]);

export function newCampaignId() {
  const a = crypto.getRandomValues(new Uint8Array(8));
  return [...a].map((x) => "abcdefghjkmnpqrstuvwxyz23456789"[x % 31]).join("");
}

export function validate(e) {
  for (const k of Object.keys(e)) if (!FIELDS.has(k)) return `unknown field ${k}`;
  if (e.v !== SCHEMA_VERSION) return "bad version";
  if (!/^[a-z2-9]{8}$/.test(e.cid || "")) return "bad cid";
  if (!Number.isInteger(e.ts)) return "bad ts";
  for (const [k, vals] of Object.entries(ENUMS)) if (k in e && !vals.includes(e[k])) return `bad ${k}`;
  for (const [k, [lo, hi]] of Object.entries(INTS)) if (k in e && !(Number.isInteger(e[k]) && e[k] >= lo && e[k] <= hi)) return `bad ${k}`;
  return null;
}

// Arms the bandit chooses between. Without a server there is no posterior, so the demo picks uniformly;
// the deployed version would sample from GET /arms (Thompson sampling, see the design doc).
export function chooseArm(posterior = null, riskBand = "mid") {
  const arms = [];
  for (const layout of ENUMS.layout) for (const cover of ENUMS.cover) arms.push({ layout, cover });
  if (!posterior) return { ...arms[Math.floor(Math.random() * arms.length)], policy: "uniform" };
  let best = null, bestDraw = -1;
  for (const a of arms) {
    const p = posterior[riskBand]?.[`${a.layout}|${a.cover}`] || { a: 1, b: 1 };
    const d = betaSample(p.a, p.b);
    if (d > bestDraw) { bestDraw = d; best = a; }
  }
  return { ...best, policy: "thompson" };
}

function gammaSample(k) { // Marsaglia–Tsang
  if (k < 1) return gammaSample(k + 1) * Math.random() ** (1 / k);
  const d = k - 1 / 3, c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x, v;
    do { const u1 = Math.random(), u2 = Math.random(); x = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2); v = 1 + c * x; } while (v <= 0);
    v = v ** 3; const u = Math.random();
    if (u < 1 - 0.0331 * x ** 4 || Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}
export function betaSample(a, b) { const x = gammaSample(a); return x / (x + gammaSample(b)); }

export function createEventLog({ endpoint = ENDPOINT, onChange = () => {} } = {}) {
  const events = [];
  // Only the fundraising backend (same origin, see app.mjs) may switch sending on; the public demo never does.
  const setEndpoint = (e) => { endpoint = e; log.sending = Boolean(e); };
  function record(type, cid, fields = {}) {
    const e = { v: SCHEMA_VERSION, type, cid, ts: Math.floor(Date.now() / 60000) * 60, ...fields }; // minute precision
    const err = validate(e);
    if (err) { console.warn("event dropped:", err, e); return null; }
    events.push(e);
    onChange(events);
    if (endpoint) navigator.sendBeacon?.(endpoint, JSON.stringify([e]));
    return e;
  }
  const log = { record, events, sending: Boolean(endpoint), setEndpoint };
  return log;
}
