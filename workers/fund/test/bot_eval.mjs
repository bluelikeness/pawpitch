// Request-level bot filter check on a hand-labelled list of user agents (workers/fund/src/bot.mjs).
// Every sample is given browser-like Accept / Accept-Language headers, i.e. the worst case where a bot copies
// browser headers, so this measures the user-agent rules alone. The view-proof layer is tested in e2e.mjs and
// in the browser test. The list is illustrative, not a traffic sample: it says which known fetchers are covered
// and whether real (in-app) browsers popular in Malaysia are wrongly blocked.
// Usage: node workers/fund/test/bot_eval.mjs -> outputs/bot_eval.json
import fs from "node:fs";
import { classifyRequest } from "../src/bot.mjs";

const HUMAN = {
  "Chrome Android (low-end Samsung)": "Mozilla/5.0 (Linux; Android 13; SM-A145F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  "Samsung Internet": "Mozilla/5.0 (Linux; Android 14; SAMSUNG SM-A155F) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36",
  "Safari iPhone": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
  "Facebook app, iOS": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/470.0.0.38.109;FBBV/617002446;FBDV/iPhone14,7;FBMD/iPhone;FBSN/iOS;FBSV/17.5;FBSS/3;FBCR/;FBID/phone;FBLC/en_US;FBOP/80]",
  "Facebook app, Android": "Mozilla/5.0 (Linux; Android 12; RMX3263 Build/SP1A.210812.016; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/124.0.6367.179 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/466.0.0.53.109;]",
  "Messenger, iOS": "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 LightSpeed [FBAN/MessengerLiteForiOS;FBAV/459.0.0.35.110;FBBV/599017442;FBDV/iPhone12,1;FBMD/iPhone;FBSN/iOS;FBSV/16.6;FBSS/2;FBCR/;FBID/phone;FBLC/en;FBOP/0]",
  "Instagram app": "Mozilla/5.0 (Linux; Android 13; 22111317G Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/125.0.6422.53 Mobile Safari/537.36 Instagram 334.0.0.42.95 Android (33/13; 440dpi; 1080x2400; Xiaomi/Redmi; 22111317G; sunstone; qcom; en_US; 604247854)",
  "TikTok app": "Mozilla/5.0 (Linux; Android 11; V2027 Build/RP1A.200720.012; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.6099.193 Mobile Safari/537.36 trill_340503 JsSdk/1.0 NetType/WIFI Channel/googleplay AppName/musical_ly app_version/34.5.3 ByteLocale/en ByteFullLocale/en Region/MY BytedanceWebview/d8a21c6",
  "LINE app": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Safari Line/14.5.0",
  "WeChat": "Mozilla/5.0 (Linux; Android 12; V2111 Build/SP1A.210812.003; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/107.0.5304.141 Mobile Safari/537.36 XWEB/5023 MMWEBSDK/20230701 MMWEBID/1234 MicroMessenger/8.0.40.2420(0x28002855) WeChat/arm64 Weixin NetType/4G Language/en ABI/arm64",
  "X (Twitter) app": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Twitter for iPhone/10.34",
  "UC Browser": "Mozilla/5.0 (Linux; U; Android 10; en-US; Redmi Note 8 Build/QKQ1.200114.002) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/100.0.4896.58 UCBrowser/13.4.0.1306 Mobile Safari/537.36",
  "Huawei Browser": "Mozilla/5.0 (Linux; Android 10; HarmonyOS; ANA-NX9; HMSCore 6.13.0.302) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.5735.196 HuaweiBrowser/14.0.5.302 Mobile Safari/537.36",
  "Opera Mini (current)": "Mozilla/5.0 (Linux; U; Android 12; SM-A032F Build/SP1A.210812.016; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/119.0.6045.66 Mobile Safari/537.36 OPR/78.0.2254.70546",
  "Opera Mini (extreme data saving)": "Opera/9.80 (Android; Opera Mini/36.2.2254/119.132; U; id) Presto/2.12.423 Version/12.16",
  "Desktop Chrome": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Desktop Firefox": "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0",
  "Desktop Edge": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
  "Mac Safari": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
};
const BOT = {
  "Facebook / Messenger preview": "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
  "iMessage preview": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_11_1) AppleWebKit/601.2.4 (KHTML, like Gecko) Version/9.0.1 Safari/601.2.4 facebookexternalhit/1.1 Facebot Twitterbot/1.0",
  "WhatsApp preview (Android)": "WhatsApp/2.23.20.0 A",
  "WhatsApp preview (iOS)": "WhatsApp/2.2349.52 i",
  "Telegram preview": "TelegramBot (like TwitterBot)",
  "X preview": "Twitterbot/1.0",
  "LINE preview": "facebookexternalhit/1.1;line-poker/1.0",
  "KakaoTalk preview": "facebookexternalhit/1.1; kakaotalk-scrap/1.0; +https://devtalk.kakao.com/",
  "Slack preview": "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)",
  "Discord preview": "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)",
  "LinkedIn preview": "LinkedInBot/1.0 (compatible; Mozilla/5.0; Apache-HttpClient +http://www.linkedin.com)",
  "Skype / Teams preview": "Mozilla/5.0 (Windows NT 6.1; WOW64) SkypeUriPreview Preview/0.5",
  "Viber preview": "Viber/22.6.0.0 CFNetwork/1474 Darwin/23.0.0",
  "Pinterest": "Mozilla/5.0 (compatible; Pinterestbot/1.0; +http://www.pinterest.com/bot.html)",
  "Googlebot (smartphone)": "Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.69 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
  "Bingbot": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm) Chrome/116.0.1938.76 Safari/537.36",
  "Applebot": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.1.1 Safari/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)",
  "GPTBot": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)",
  "ClaudeBot": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)",
  "Bytespider": "Mozilla/5.0 (Linux; Android 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; Bytespider; spider-feedback@bytedance.com)",
  "AhrefsBot": "Mozilla/5.0 (compatible; AhrefsBot/7.0; +http://ahrefs.com/robot/)",
  "Headless Chrome (default)": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36",
  "curl": "curl/8.4.0",
  "Python requests": "python-requests/2.31.0",
  "Go": "Go-http-client/2.0",
  "OkHttp": "okhttp/4.12.0",
  "axios": "axios/1.7.2",
  "node undici": "undici",
  "Wget": "Wget/1.21.4",
  "bare Mozilla/5.0": "Mozilla/5.0",
  "Stealth bot with a copied Chrome UA": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};
const H = { accept: "text/html,*/*;q=0.8", "accept-language": "en-MY,en;q=0.9" };
const rows = [];
for (const [label, ua] of Object.entries(HUMAN)) { const r = classifyRequest({ ua, headers: H }); rows.push({ label, truth: "human", blocked: r.bot, reason: r.reason }); }
for (const [label, ua] of Object.entries(BOT)) { const r = classifyRequest({ ua, headers: H }); rows.push({ label, truth: "bot", blocked: r.bot, reason: r.reason }); }
const humans = rows.filter((r) => r.truth === "human"), bots = rows.filter((r) => r.truth === "bot");
const out = {
  humans: humans.length, humans_blocked: humans.filter((r) => r.blocked).map((r) => r.label),
  bots: bots.length, bots_caught: bots.filter((r) => r.blocked).length, bots_missed: bots.filter((r) => !r.blocked).map((r) => r.label),
  // header rules: a bot that sends no Accept-Language is caught even with a browser UA
  stealth_without_lang: classifyRequest({ ua: BOT["Stealth bot with a copied Chrome UA"], headers: { accept: "*/*" } }),
  rows,
};
fs.writeFileSync(new URL("../../../outputs/bot_eval.json", import.meta.url), JSON.stringify(out, null, 1));
console.log(JSON.stringify({ ...out, rows: undefined }, null, 1));
