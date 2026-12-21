// Bot filter for campaign-page opens (week 6). Two layers:
//   1. classifyRequest(): cheap request-level check on every GET of a campaign page. Link-preview fetchers
//      (WhatsApp, Facebook, Telegram, X, Slack, Discord, LINE...), search crawlers, HTTP libraries and headless
//      browsers are tagged here. They still get the page (so link previews show the pet), but are never counted.
//   2. checkViewProof(): an open only counts when the page's own script posts a signed "view proof" back after the
//      page has been visible for MIN_VIEW_MS. Preview fetchers do not run scripts, so they never reach this step.
// Neither layer stores IPs or user agents; see visitorKey() for the only derived value (daily-salted hash).

// Known automated fetchers. Kept explicit (not just /bot/) so the evaluation can say which ones are covered.
// NOT listed on purpose: in-app browsers that real people use — "FBAN/FBAV" (Facebook app), "Instagram",
// "Line/" (LINE app), "TikTok"/"musical_ly", WhatsApp is listed only in its preview-fetcher form (UA starting "WhatsApp/").
const BOT_UA = [
  /bot\b/i, /bot\//i, /crawler/i, /spider/i, /slurp/i, /\bpreview\b/i, /fetcher/i,
  /facebookexternalhit/i, /facebookcatalog/i, /meta-external/i, /^WhatsApp\//i,
  /TelegramBot/i, /Twitterbot/i, /Slackbot/i, /Slack-ImgProxy/i, /Discordbot/i, /LinkedInBot/i, /Pinterest/i,
  /SkypeUriPreview/i, /redditbot/i, /Embedly/i, /Iframely/i, /vkShare/i, /Viber/i, /line-poker/i, /KakaoTalk-Scrap/i,
  /Google-InspectionTool/i, /Google-PageRenderer/i, /Google Web Preview/i, /Applebot/i, /bingpreview/i, /YandexBot/i,
  /GPTBot/i, /ChatGPT-User/i, /ClaudeBot/i, /Claude-User/i, /anthropic-ai/i, /PerplexityBot/i, /Bytespider/i, /CCBot/i,
  /AhrefsBot/i, /SemrushBot/i, /MJ12bot/i, /DotBot/i, /PetalBot/i,
  /HeadlessChrome/i, /PhantomJS/i, /Lighthouse/i, /Puppeteer/i, /Playwright/i, /Selenium/i, /electron\//i,
  /^curl\//i, /^Wget/i, /python-requests/i, /python-urllib/i, /aiohttp/i, /httpx/i, /Go-http-client/i, /okhttp/i,
  /^axios\//i, /node-fetch/i, /undici/i, /^Java\//i, /Apache-HttpClient/i, /libwww-perl/i, /^Ruby/i, /^PostmanRuntime/i,
  /^Mozilla\/5\.0$/, // bare "Mozilla/5.0" is a common default in scripts
];

// Real browsers (including in-app browsers) all send a "Mozilla/5.0 (" UA with a platform in brackets.
const BROWSER_SHAPE = /^Mozilla\/5\.0 \([^)]{4,}\)/;

export function classifyRequest({ method = "GET", ua = "", headers = {} } = {}) {
  const h = (k) => headers[k] ?? headers[k.toLowerCase()] ?? null;
  if (method !== "GET") return { bot: true, reason: "method" };
  if (!ua || ua.length < 12) return { bot: true, reason: "no_ua" };
  for (const re of BOT_UA) if (re.test(ua)) return { bot: true, reason: "ua_list" };
  if (!BROWSER_SHAPE.test(ua)) return { bot: true, reason: "ua_shape" };
  // Browsers navigating to a page always send Accept with text/html and an Accept-Language.
  const accept = h("accept") || "";
  if (!/text\/html|\*\/\*/.test(accept)) return { bot: true, reason: "accept" };
  if (!h("accept-language")) return { bot: true, reason: "no_lang" };
  return { bot: false, reason: "ok" };
}

// ---- view proof: HMAC-signed token embedded in the page, posted back by the page script after it was visible ----
export const MIN_VIEW_MS = 1500;
export const MAX_VIEW_AGE_MS = 30 * 60 * 1000;

const enc = new TextEncoder();
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
}
export function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export async function makeViewToken(secret, cid, arm, nowMs = Date.now()) {
  const t = String(nowMs);
  return `${t}.${await hmac(secret, `view|${cid}|${arm}|${t}`)}`;
}

// proof = {cid, arm, vt, visible_ms, webdriver}
export async function checkViewProof(secret, proof, nowMs = Date.now()) {
  const [t, sig] = String(proof.vt || "").split(".");
  if (!t || !sig) return { ok: false, reason: "token" };
  if (!safeEqual(sig, await hmac(secret, `view|${proof.cid}|${proof.arm}|${t}`))) return { ok: false, reason: "signature" };
  const age = nowMs - Number(t);
  if (!(age >= MIN_VIEW_MS)) return { ok: false, reason: "too_fast" };
  if (age > MAX_VIEW_AGE_MS) return { ok: false, reason: "expired" };
  if (proof.webdriver === true) return { ok: false, reason: "webdriver" };
  if (!(Number(proof.visible_ms) >= MIN_VIEW_MS)) return { ok: false, reason: "not_visible" };
  return { ok: true, reason: "ok" };
}

// One-day visitor key used only to count each person once per campaign per day and to rate-limit checkouts.
// The salt is derived from a server secret and the UTC day, so yesterday's keys cannot be linked to today's,
// and the raw IP / UA are never written anywhere. Rows keyed by it are deleted after 2 days (cron).
export async function visitorKey(secret, ip, ua, nowMs = Date.now()) {
  const day = Math.floor(nowMs / 86400000);
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(`${secret}|${day}|${ip}|${ua}`));
  return { day, key: b64u(digest).slice(0, 22) };
}
