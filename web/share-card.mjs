// Share card renderer (canvas -> PNG).
// The card has a "message" slot. This module only lays out the text it is given; the suggested text comes from
// fixed templates in card-copy.mjs (no LLM, team decision week 9) and the rescuer can change it.
// Everything else here is fixed: photo, name, a facts line built from the form, the link, and two layouts
// ("A" photo on top, "B" full-bleed photo) that the bandit can test against each other.

export const SIZES = { portrait: [1080, 1350], square: [1080, 1080] };
export const LAYOUTS = ["A", "B"];

const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

export function factsLine(pet, labels = {}) {
  const age = Number(pet.Age);
  const ageTxt = age < 12 ? `${age} month${age === 1 ? "" : "s"}` : `${Math.floor(age / 12)} yr${age >= 24 ? "s" : ""}`;
  const sex = { 1: "Male", 2: "Female", 3: "Group" }[pet.Gender] || "";
  const bits = [labels.type, ageTxt, sex, labels.state];
  if (Number(pet.Vaccinated) === 1) bits.push("Vaccinated");
  if (Number(pet.Sterilized) === 1) bits.push("Neutered");
  return bits.filter(Boolean).join(" · ");
}

// Message lines that fit without "…" in every layout/size (layout B and the 1:1 layout A leave room for 3 lines).
export const MESSAGE_FONT = `400 38px ${FONT}`;
export const MESSAGE_WIDTH = 1080 - 2 * 64;
export const MESSAGE_SAFE_LINES = 3;
export function messageLineCount(ctx, text) { ctx.font = MESSAGE_FONT; return wrap(ctx, text, MESSAGE_WIDTH, 99).length; }

function wrap(ctx, text, maxW, maxLines) {
  const words = String(text || "").replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  const lines = [];
  let cur = "";
  for (const w of words) {
    const t = cur ? `${cur} ${w}` : w;
    if (ctx.measureText(t).width <= maxW) { cur = t; continue; }
    if (cur) lines.push(cur);
    cur = w;
    if (lines.length === maxLines) break;
  }
  if (cur && lines.length < maxLines) lines.push(cur);
  if (lines.length === maxLines && words.join(" ").length > lines.join(" ").length) {
    let last = lines[maxLines - 1];
    while (last && ctx.measureText(`${last}…`).width > maxW) last = last.slice(0, -1);
    lines[maxLines - 1] = `${last.trimEnd()}…`;
  }
  return lines;
}

function drawCover(ctx, img, x, y, w, h) {
  const s = Math.max(w / img.width, h / img.height);
  const sw = w / s, sh = h / s;
  ctx.drawImage(img, (img.width - sw) / 2, (img.height - sh) / 2, sw, sh, x, y, w, h);
}

const shortLink = (u) => String(u || "").replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");

/**
 * @param {object} o
 * @param {ImageBitmap|HTMLImageElement|null} o.photo   cover photo for the card
 * @param {string} o.name      pet name
 * @param {string} o.facts     facts line (see factsLine)
 * @param {string} o.message   text for the message slot (supplied by the caller; may be empty)
 * @param {string} o.cta       call-to-action label, e.g. "Adopt or sponsor"
 * @param {string} o.link      where people should go (shown as text)
 * @param {"A"|"B"} o.layout
 * @param {"portrait"|"square"} o.size
 */
export function renderCard(canvas, o) {
  const [W, H] = SIZES[o.size || "portrait"];
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext("2d");
  const pad = 64, ink = "#1d2433", muted = "#5b6577", accent = "#2f6fde";
  ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, W, H);
  ctx.textBaseline = "alphabetic";

  if ((o.layout || "A") === "A") {
    const ph = Math.round(H * (o.size === "square" ? 0.56 : 0.62));
    if (o.photo) drawCover(ctx, o.photo, 0, 0, W, ph); else { ctx.fillStyle = "#e9edf3"; ctx.fillRect(0, 0, W, ph); }
    let y = ph + 92;
    ctx.fillStyle = ink; ctx.font = `700 76px ${FONT}`;
    ctx.fillText(wrap(ctx, o.name || "", W - 2 * pad, 1)[0] || "", pad, y);
    y += 52; ctx.fillStyle = muted; ctx.font = `400 34px ${FONT}`;
    ctx.fillText(wrap(ctx, o.facts, W - 2 * pad, 1)[0] || "", pad, y);
    ctx.fillStyle = ink; ctx.font = `400 38px ${FONT}`;
    const room = Math.max(0, Math.floor((H - 150 - (y + 30)) / 50));
    for (const line of wrap(ctx, o.message, W - 2 * pad, Math.min(room, 4))) { y += 50; ctx.fillText(line, pad, y); }
    footer(ctx, W, H, pad, accent, o);
  } else {
    if (o.photo) drawCover(ctx, o.photo, 0, 0, W, H); else { ctx.fillStyle = "#cfd6e0"; ctx.fillRect(0, 0, W, H); }
    const g = ctx.createLinearGradient(0, H * 0.38, 0, H);
    g.addColorStop(0, "rgba(10,14,22,0)"); g.addColorStop(0.45, "rgba(10,14,22,0.62)"); g.addColorStop(1, "rgba(10,14,22,0.9)");
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    ctx.font = `400 38px ${FONT}`;
    const msg = wrap(ctx, o.message, W - 2 * pad, 3);
    let y = H - 150 - msg.length * 50 - 52 - 24;
    ctx.fillStyle = "#fff"; ctx.font = `700 80px ${FONT}`;
    ctx.fillText(wrap(ctx, o.name || "", W - 2 * pad, 1)[0] || "", pad, y);
    y += 52; ctx.fillStyle = "rgba(255,255,255,.85)"; ctx.font = `400 34px ${FONT}`;
    ctx.fillText(wrap(ctx, o.facts, W - 2 * pad, 1)[0] || "", pad, y);
    ctx.fillStyle = "#fff"; ctx.font = `400 38px ${FONT}`;
    y += 8;
    for (const line of msg) { y += 50; ctx.fillText(line, pad, y); }
    footer(ctx, W, H, pad, accent, o, true);
  }
  return canvas;
}

function footer(ctx, W, H, pad, accent, o, dark = false) {
  const y = H - 110, h = 76;
  ctx.font = `600 34px ${FONT}`;
  const label = o.cta || "Adopt or sponsor";
  const bw = Math.min(ctx.measureText(label).width + 56, W / 2);
  ctx.fillStyle = accent;
  roundRect(ctx, pad, y, bw, h, 38); ctx.fill();
  ctx.fillStyle = "#fff"; ctx.fillText(label, pad + 28, y + 50);
  ctx.font = `400 30px ${FONT}`; ctx.fillStyle = dark ? "rgba(255,255,255,.9)" : "#1d2433";
  const link = wrap(ctx, shortLink(o.link), W - pad * 2 - bw - 28, 1)[0] || "";
  ctx.fillText(link, pad + bw + 28, y + 50);
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}

export const toBlob = (canvas) => new Promise((res) => canvas.toBlob(res, "image/png"));

// Native share sheet where supported (mostly phones); otherwise the caller falls back to download.
export async function shareCard(canvas, { title, text, filename = "pawpitch-card.png" }) {
  const blob = await toBlob(canvas);
  const file = new File([blob], filename, { type: "image/png" });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title, text }); return "native"; }
    catch (e) { if (e.name === "AbortError") return "cancelled"; }
  }
  const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: filename });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  return "download";
}
