import { createScorer } from "./pawpitch-score.mjs";
import { createClip, CLIP_URL_DEFAULT, CLIP_BYTES_APPROX, isModelCached } from "./clip.mjs";
import { riskBand, describe, combinedLine, appliedLine, SOURCE_LINE } from "./copy.mjs";
import { connectionInfo, shouldAsk, estimateSeconds, humanTime, MB } from "./first-visit.mjs";
import { renderCard, shareCard, factsLine } from "./share-card.mjs";
import { cardCopy } from "./card-copy.mjs";
import { createEventLog, chooseArm, newCampaignId } from "./events.mjs";

// Lookup lists (PetFinder.my public IDs; most common breeds in the training data, plus "other")
const BREEDS = {
  1: [[307, "Mixed breed"], [141, "Labrador Retriever"], [205, "Shih Tzu"], [179, "Poodle"], [218, "Terrier"], [109, "Golden Retriever"],
      [103, "German Shepherd"], [20, "Beagle"], [213, "Spitz"], [189, "Rottweiler"]],
  2: [[266, "Domestic Short Hair"], [265, "Domestic Medium Hair"], [264, "Domestic Long Hair"], [299, "Tabby"], [292, "Siamese"],
      [285, "Persian"], [254, "Calico"], [243, "American Shorthair"], [247, "Bengal"], [307, "Mixed breed"]],
};
const COLORS = [[1, "Black"], [2, "Brown"], [3, "Golden"], [4, "Yellow"], [5, "Cream"], [6, "Gray"], [7, "White"]];
const STATES = [[41326, "Selangor"], [41401, "Kuala Lumpur"], [41327, "Pulau Pinang"], [41336, "Johor"], [41330, "Perak"],
  [41332, "Negeri Sembilan"], [41324, "Melaka"], [41325, "Kedah"], [41335, "Pahang"], [41345, "Sabah"], [41342, "Sarawak"],
  [41361, "Terengganu"], [41367, "Kelantan"], [41380, "Perlis"], [41415, "Labuan"]];
const NUM = ["Type", "Age", "Gender", "Quantity", "Breed1", "Color1", "MaturitySize", "FurLength", "Health", "Vaccinated",
  "Dewormed", "Sterilized", "Fee", "VideoAmt", "RescuerListings", "State"];

const $ = (id) => document.getElementById(id);
const fill = (sel, opts) => (sel.innerHTML = opts.map(([v, t]) => `<option value="${v}">${t}</option>`).join(""));
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

fill($("Breed1"), BREEDS[1]); fill($("Color1"), COLORS); fill($("State"), STATES);
$("Color1").value = "2";
$("Type").addEventListener("change", () => fill($("Breed1"), BREEDS[$("Type").value]));

const params = new URLSearchParams(location.search);
const state = { scorer: null, clip: null, photos: [] }; // photos: {url, blob, emb, appeal}
state.log = createEventLog({ onChange: (ev) => ($("eventLog").textContent = JSON.stringify(ev.slice(-30), null, 1)) });
const status = (t) => ($("status").textContent = t);

async function init() {
  const model = await (await fetch("./model/pawpitch-model.json")).json();
  state.scorer = createScorer(model);
  const clipUrl = params.get("clip") || CLIP_URL_DEFAULT;
  const cached = await isModelCached(clipUrl);
  state.conn = connectionInfo();
  state.firstVisit = !cached;
  window.pawpitch = state; // for automated tests
  detectBackend(); // fundraising backend on the same origin? (never on the public static demo)
  // ?autoload=0 forces the "ask first" screen (tests); ?autoload=1 skips it
  const ask = params.get("autoload") === "0" || (params.get("autoload") !== "1" && !cached && shouldAsk(state.conn));
  if (!ask) return loadClip(clipUrl);
  const secs = estimateSeconds(CLIP_BYTES_APPROX, state.conn);
  const box = $("setup");
  box.hidden = false;
  box.innerHTML = `<b>One-time setup: ${MB(CLIP_BYTES_APPROX)} download</b>
    The photo checker runs on your device, so it needs to download once (${humanTime(secs)} on this connection${state.conn.saveData ? "; Data Saver is on" : ""}).
    On mobile data, Wi-Fi is recommended. After that it opens instantly, and your photos never leave your device.
    <div class="btns"><button id="dl">Download now</button><button class="secondary" id="later">Later (on Wi-Fi)</button></div>`;
  status("Waiting — the photo checker is not downloaded yet.");
  $("dl").onclick = () => { box.hidden = true; loadClip(clipUrl).catch((e) => status(`Could not load models: ${e.message}`)); };
  $("later").onclick = () => { box.innerHTML = "<b>No problem.</b> Open this page again on Wi-Fi — you can fill in the form now; nothing is lost if you stay on this page."
    + '<div class="btns"><button id="dl2">Download now anyway</button></div>';
    $("dl2").onclick = $("dl").onclick; };
}

async function loadClip(url) {
  const t0 = performance.now();
  const bar = $("bar");
  state.clip = await createClip(ort, url, (p, fromCache, got, total) => {
    if (fromCache) { status("Photo checker loaded from this browser."); return; }
    bar.style.display = "block"; bar.firstElementChild.style.width = `${Math.round(100 * p)}%`;
    status(`Downloading photo checker… ${MB(got)} of ${MB(total)}`);
  });
  bar.style.display = "none";
  state.loadMs = performance.now() - t0;
  status("Ready. Add photos and press “Get suggestions”.");
  $("run").disabled = false;
}

function pet() {
  const p = Object.fromEntries(NUM.map((k) => [k, Number($(k).value) || 0]));
  Object.assign(p, { Breed2: 0, Color2: 0, Color3: 0, Name: $("Name").value.trim() || null, Description: $("Description").value,
    PhotoAmt: state.photos.length });
  return p;
}

function renderPhotos(bestIdx = -1) {
  $("photos").innerHTML = state.photos.map((ph, i) => `<div class="ph ${i === 0 ? "cover" : ""} ${i === bestIdx && i !== 0 ? "best" : ""}">
    <img src="${ph.url}" alt="photo ${i + 1}"><span class="n">${i + 1}${i === 0 ? " · cover" : ""}</span>
    ${ph.appeal != null ? `<span class="a" title="photo appeal (0-100)">${Math.round(ph.appeal)}</span>` : ""}</div>`).join("");
}

// Small preview instead of <img src=original>: a 12 MP photo decoded for display holds ~48 MB per thumbnail.
async function thumbUrl(blob, max = 256) {
  const probe = await createImageBitmap(blob);
  const s = Math.min(1, max / Math.min(probe.width, probe.height));
  const w = Math.max(1, Math.round(probe.width * s)), h = Math.max(1, Math.round(probe.height * s));
  const c = new OffscreenCanvas(w, h);
  c.getContext("2d").drawImage(probe, 0, 0, w, h);
  probe.close();
  return URL.createObjectURL(await c.convertToBlob({ type: "image/jpeg", quality: 0.85 }));
}

async function addFiles(files) {
  const imgs = [...files].filter((f) => f.type.startsWith("image/"));
  for (const [k, f] of imgs.entries()) {
    status(`Reading photo ${k + 1} of ${imgs.length}…`);
    const t0 = performance.now();
    if (!state.clip) { status("Download the photo checker first (see above)."); return; }
    const emb = await state.clip.embedBlob(f);
    state.lastEmbedMs = performance.now() - t0;
    state.photos.push({ url: await thumbUrl(f), blob: f, emb, appeal: state.scorer.appeal(emb) });
    renderPhotos();
  }
  status(`${state.photos.length} photo(s) ready.`);
}

function run() {
  const t0 = performance.now();
  const p = pet(), embs = state.photos.map((ph) => ph.emb);
  // origin = fee and cover as first entered; following a suggestion is then scored with its own estimate (assess)
  const o = (state.origin ||= { fee: p.Fee, cover: embs[0] || null });
  if (p.Fee > 0) o.fee = p.Fee;
  if (!o.cover || !embs.includes(o.cover)) o.cover = embs[0] || null;
  const s = state.scorer.assess(p, embs, o);
  state.lastSuggestMs = performance.now() - t0;
  state.lastResult = s;
  const band = riskBand(s.risk);
  const shown = s.suggestions.slice(0, 3);
  const nEst = shown.filter((o) => !o.uncertain).length;
  const best = s.suggestions.find((o) => o.key === "cover");
  renderPhotos(best ? best.to - 1 : -1);
  const items = shown.map((o) => {
    const d = describe(o);
    const th = d.photo ? `<img class="thumb" src="${state.photos[d.photo - 1].url}" alt="">` : "";
    const btn = o.key === "cover" ? `<div style="margin-top:6px"><button class="secondary" data-cover="${o.to}">Make photo ${o.to} the cover</button></div>` : "";
    return `<div class="sugg">${th}<div><div class="t">${esc(d.title)}<span class="tag ${d.tag.split(" ")[0]}">${d.tag}</span></div>
      <div class="b">${esc(d.body)}</div>${btn}</div></div>`;
  }).join("");
  const comb = combinedLine(s.risk, s.combined_risk, nEst);
  const applied = appliedLine(s.start_risk, s.risk, s.risk_range, s.applied);
  $("out").className = "";
  $("out").innerHTML = `<div class="band ${band.level}"><span class="pct">${Math.round(100 * s.risk)}%</span>
      <div class="t">${band.title}</div><div>${band.body}</div><div style="font-size:12px;color:var(--muted);margin-top:4px">
      Long-stay risk: chance a listing like this waits 100+ days.</div>${applied ? `<div class="applied">${esc(applied)}</div>` : ""}</div>
    ${items || '<p class="empty">No changes stand out — this listing already looks strong.</p>'}
    ${comb ? `<div class="combined">${comb}</div>` : ""}
    <div class="src">${SOURCE_LINE}</div>`;
  $("out").querySelectorAll("[data-cover]").forEach((b) => b.addEventListener("click", () => {
    const k = Number(b.dataset.cover) - 1;
    state.photos.unshift(...state.photos.splice(k, 1));
    run();
  }));
  state.cid = state.cid || newCampaignId();
  state.log.record("coach_run", state.cid, { risk_band: band.level, n_suggestions: s.suggestions.length, n_photos: Math.min(state.photos.length, 30) });
  state.coverSuggested = best ? best.to - 1 : 0;
  showCard();
}

// ---- share card. Message: fixed templates + rules (web/card-copy.mjs, no LLM); the rescuer can switch or edit it ----
const radio = (name) => document.querySelector(`input[name="${name}"]:checked`).value;
const setRadio = (name, v) => { const r = document.querySelector(`input[name="${name}"][value="${v}"]`); if (r) r.checked = true; };
const optText = (id) => { const sel = $(id); return sel.options[sel.selectedIndex]?.text || ""; };

function showCard() {
  $("shareCard").hidden = false;
  if (!state.arm) { // bandit arm: Thompson sampling from the backend's posterior, uniform without a backend
    state.arm = chooseArm(state.posterior || null, riskBand(state.lastResult.risk).level);
    setRadio("cardLayout", state.arm.layout); setRadio("cardCover", state.arm.cover);
    $("armNote").textContent = `Test variant picked for this card: layout ${state.arm.layout}, ${state.arm.cover} cover (you can change it).`;
  }
  suggestCopy();
  drawCard();
}

// state.copy: which template filled the message, and whether the rescuer has typed over it.
// A suggestion replaces the text only while the rescuer has not edited it (their own words are never overwritten).
function suggestCopy() {
  const c = cardCopy(pet(), { riskLevel: riskBand(state.lastResult.risk).level, state: optText("State"), hasCampaign: Boolean(state.campaign) });
  state.copyOptions = c.options;
  if (!state.copy) state.copy = { style: c.pick, edited: false };
  if (!state.copy.edited) $("cardMsg").value = c.options.find((o) => o.style === state.copy.style).text;
  $("copyStyles").innerHTML = c.options.map((o) => `<button type="button" class="secondary" data-style="${o.style}"
    aria-pressed="${!state.copy.edited && o.style === state.copy.style}" title="${esc(o.text)}">${o.label}</button>`).join("");
  $("copyNote").textContent = state.copy.edited ? "Your own words are kept. Pick an idea above to start again from a suggestion."
    : "Suggested from the facts you entered (no AI writing). Only say what is true for this pet.";
}
$("copyStyles").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-style]");
  if (!b) return;
  state.copy = { style: b.dataset.style, edited: false };
  suggestCopy(); drawCard();
});
$("cardMsg").addEventListener("input", () => {
  if (!state.copy) return;
  const t = $("cardMsg").value;
  state.copy.edited = !state.copyOptions?.some((o) => o.text === t);
  if (!state.copy.edited) state.copy.style = state.copyOptions.find((o) => o.text === t).style;
  $("copyStyles").querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(!state.copy.edited && b.dataset.style === state.copy.style)));
  $("copyNote").textContent = state.copy.edited ? "Your own words are kept. Pick an idea above to start again from a suggestion." : "";
});
// event field: which template, "tpl_edited" if the rescuer changed it, "own" if the slot is empty or typed from scratch
const copyField = () => (!state.copy ? "own" : !$("cardMsg").value.trim() ? "own" : state.copy.edited ? "tpl_edited" : `tpl_${state.copy.style}`);

async function drawCard() {
  const coverIdx = radio("cardCover") === "suggested" ? state.coverSuggested : 0;
  const ph = state.photos[coverIdx];
  const bmp = ph ? await createImageBitmap(ph.blob) : null;
  const p = pet();
  state.cardOpts = { photo: bmp, name: p.Name || "", facts: factsLine(p, { type: optText("Type"), state: optText("State") }),
    message: $("cardMsg").value, cta: $("cardCta").value, link: $("cardLink").value,
    layout: radio("cardLayout"), size: radio("cardSize") };
  renderCard($("card"), state.cardOpts);
  bmp?.close?.();
  const key = JSON.stringify(cardFields()); // one render event per variant, not per keystroke
  state.rendered = state.rendered || new Set();
  if (!state.rendered.has(key)) { state.rendered.add(key); state.log.record("card_render", state.cid, cardFields()); }
}
const cardFields = () => ({ layout: state.cardOpts.layout, cover: radio("cardCover"), copy: copyField(), size: state.cardOpts.size });

let redraw = null;
for (const el of document.querySelectorAll('#shareCard input, #shareCard select, #shareCard textarea'))
  el.addEventListener(el.tagName === "TEXTAREA" || el.type === "text" ? "input" : "change", () => {
    clearTimeout(redraw); redraw = setTimeout(drawCard, 250); });
// ---- campaign page (only with the fundraising backend; see workers/fund) ----
async function detectBackend() {
  if (document.documentElement.dataset.backend !== "1") return; // static demo: no backend, no request
  try {
    const r = await fetch("./api/health", { cache: "no-store" });
    if (!r.ok || !(await r.json()).ok) return;
  } catch { return; }
  state.backend = true;
  state.log.setEndpoint("./e");
  $("logSummary").textContent = "What is recorded (these anonymous events are sent to this site's server)";
  $("tagline").textContent = "Prototype · the photo checker runs in your browser — photos are uploaded only if you publish a campaign page.";
  $("collectNote").hidden = false;
  $("publish").hidden = false;
  try { state.posterior = await (await fetch("./arms")).json(); } catch {}
}
const armKey = () => `${radio("cardLayout")}-${radio("cardCover")[0]}`;
function syncCampaignLink() {
  if (!state.campaign) return;
  $("cardLink").value = state.campaign.links[armKey()];
}
// Week 8: campaign photos are 800 px and <= 100 KB (they are most of the storage cost; the server refuses > 128 KB).
// The share card itself is drawn from the full-size photo in the browser and is not affected.
async function jpegOf(blob, maxSide = 800, maxBytes = 100 * 1024) {
  const bmp = await createImageBitmap(blob);
  const k = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  const cv = new OffscreenCanvas(Math.round(bmp.width * k), Math.round(bmp.height * k));
  cv.getContext("2d").drawImage(bmp, 0, 0, cv.width, cv.height);
  bmp.close?.();
  for (const q of [0.85, 0.78, 0.7, 0.6, 0.5, 0.4]) {
    const out = await cv.convertToBlob({ type: "image/jpeg", quality: q });
    if (out.size <= maxBytes) return out;
  }
  throw new Error("photo is too large even after compression");
}
async function publish() {
  const note = $("publishNote");
  const p = pet();
  if (!p.Name) { note.textContent = "Please give the pet a name first."; return; }
  if (!state.photos.length) { note.textContent = "Please add a photo first."; return; }
  $("publishBtn").disabled = true;
  note.textContent = "Creating the page…";
  try {
    const f = new FormData();
    f.set("meta", JSON.stringify({ cid: state.cid, name: p.Name.slice(0, 40), facts: factsLine(p, { type: optText("Type"), state: optText("State") }).slice(0, 120),
      message: $("cardMsg").value.slice(0, 240), target: $("listing").value.trim() || null, goal_rm: Number($("goal").value),
      risk_band: riskBand(state.lastResult.risk).level }));
    f.set("photo_suggested", await jpegOf(state.photos[state.coverSuggested].blob), "suggested.jpg");
    f.set("photo_original", await jpegOf(state.photos[0].blob), "original.jpg");
    let r;
    try { r = await fetch("./api/campaigns", { method: "POST", headers: { "x-creator-code": $("creatorCode").value }, body: f, signal: AbortSignal.timeout(30000) }); }
    catch (e) { throw new Error(e.name === "TimeoutError" ? "the server took too long. Please try again." : "no connection. Please check your internet and try again."); }
    const b = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(({ 401: "the creator code is not right.", 409: "this pet already has a page. Reload the coach to start a new one.", 413: "the photos are too large.", 429: "too many pages this hour. Please try again later.",
      503: "the server is busy. Please try again in a minute." })[r.status] || b.error || `error ${r.status}`);
    state.campaign = b;
    syncCampaignLink();
    suggestCopy(); // a donation page now exists: the "help" idea can mention gifts (only if the text is not the rescuer's own)
    drawCard();
    note.innerHTML = `Page created: <a id="campaignLink" href="${esc(b.links[armKey()])}" target="_blank" rel="noopener">${esc(b.links[armKey()])}</a>.
      The card link now points to it (each card variant has its own link). Keep this delete code if you ever want to remove the page (<a href="./delete.html" target="_blank" rel="noopener">delete page</a>): <code>${esc(b.edit_token)}</code>.
      The page closes on ${esc(new Date(b.ends_ts * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }))} (3 months); its photos and text are deleted then.`;
  } catch (e) {
    note.textContent = `Could not create the page: ${e.message}`;
    $("publishBtn").disabled = false;
  }
}
$("publishBtn").addEventListener("click", publish);
for (const el of document.querySelectorAll('input[name="cardLayout"], input[name="cardCover"]')) el.addEventListener("change", syncCampaignLink);

$("cardShare").addEventListener("click", async () => {
  const how = await shareCard($("card"), { title: state.cardOpts.name, text: state.cardOpts.link || "" });
  if (how !== "cancelled") state.log.record("card_share", state.cid, { ...cardFields(), channel: how });
});
$("cardDownload").addEventListener("click", async () => {
  const a = Object.assign(document.createElement("a"), { href: $("card").toDataURL("image/png"), download: "pawpitch-card.png" });
  document.body.append(a); a.click(); a.remove();
  state.log.record("card_download", state.cid, cardFields());
});

$("files").addEventListener("change", (e) => addFiles(e.target.files).catch((err) => status(err.message)));
const drop = $("drop");
drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
drop.addEventListener("dragleave", () => drop.classList.remove("over"));
drop.addEventListener("drop", (e) => { e.preventDefault(); drop.classList.remove("over"); addFiles(e.dataTransfer.files).catch((err) => status(err.message)); });
$("run").addEventListener("click", run);
$("clear").addEventListener("click", () => { state.photos.forEach((p) => URL.revokeObjectURL(p.url)); state.photos = []; renderPhotos(); status("Photos cleared."); });
ort.env.wasm.wasmPaths = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/";
init().catch((e) => status(`Could not load models: ${e.message}`));
