// Old public demo (pawpitch.bluelikeness.workers.dev): since 2026-12-22 it only points to the current site
// (team decision). No data is collected here, nothing is stored, no automatic redirect: the visitor clicks through.
const NEW = "https://pawpitch-fund.bluelikeness.workers.dev/";
const HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>PawPitch has moved</title><meta name="robots" content="noindex">
<style>body{font:17px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#1d2433;max-width:560px;margin:0 auto;padding:48px 20px}
h1{font-size:26px;margin:0 0 10px}a.btn{display:inline-block;margin:14px 0;padding:12px 18px;background:#2e8f5b;color:#fff;border-radius:10px;text-decoration:none;font-weight:600}
.muted{color:#5b6577;font-size:14px}</style></head>
<body><h1>PawPitch has moved</h1>
<p>The PawPitch campaign coach now lives at a new address, together with shareable campaign pages and (simulated) donations.</p>
<p><a class="btn" id="go" href="${NEW}">Open PawPitch</a></p>
<p class="muted">${NEW}<br>This old address no longer runs the app and collects nothing.
PawPitch is an independent prototype for the Kaggle “PetFinder.my – AI Fur Good” hackathon, not an official PetFinder.my service.</p>
</body></html>`;
export default {
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/robots.txt") return new Response("User-agent: *\nDisallow: /\n", { headers: { "content-type": "text/plain" } });
    return new Response(req.method === "HEAD" ? null : HTML, { status: path === "/" || path === "/index.html" ? 200 : 404, headers: {
      "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" } });
  },
};
