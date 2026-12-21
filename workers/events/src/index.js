// PawPitch event-log Worker (prototype; see docs/event-logging-design.md).
//   POST /e            batch of <= 20 events from the page (schema-checked with the same validator as the page)
//   POST /c            register a campaign's share link target {cid, target}; host must be allowlisted
//   GET  /r/:cid/:arm  short link printed on a card: logs link_open, then 302 to the registered target
//   GET  /arms         bandit posterior per risk band and arm (Beta parameters), cached 10 min
//   cron (hourly)      recompute arm_stats from events
import { validate, SCHEMA_VERSION } from "../../../web/events.mjs";

const COLS = ["v", "type", "cid", "ts", "risk_band", "layout", "cover", "copy", "size", "channel", "outcome",
  "n_suggestions", "n_photos", "amount_bucket"];
const ARMS = { "A-s": ["A", "suggested"], "A-o": ["A", "original"], "B-s": ["B", "suggested"], "B-o": ["B", "original"] };
const json = (o, status = 200, h = {}) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", ...h } });

function cors(req, env) {
  const o = req.headers.get("origin");
  const ok = o && env.ALLOWED_ORIGINS.split(",").includes(o);
  return { ok, headers: ok ? { "access-control-allow-origin": o, "vary": "origin" } : {} };
}

async function postEvents(req, env, c) {
  if (!c.ok) return json({ error: "origin" }, 403);
  const body = await req.text();
  if (body.length > 8000) return json({ error: "too large" }, 413);
  let evs;
  try { evs = JSON.parse(body); } catch { return json({ error: "json" }, 400, c.headers); }
  if (!Array.isArray(evs) || evs.length === 0 || evs.length > 20) return json({ error: "batch" }, 400, c.headers);
  const now = Math.floor(Date.now() / 1000);
  const good = [];
  for (const e of evs) {
    if (e.type === "link_open") continue;            // only the server records opens
    if (validate(e)) continue;                       // unknown fields / values are dropped, never stored
    if (Math.abs(e.ts - now) > 86400) continue;
    good.push(e);
  }
  if (!good.length) return json({ stored: 0 }, 202, c.headers);
  const cid = good[0].cid;
  const n = (await env.DB.prepare("SELECT COUNT(*) n FROM events WHERE cid = ?").bind(cid).first()).n;
  if (n + good.length > Number(env.MAX_EVENTS_PER_CAMPAIGN)) return json({ error: "limit" }, 429, c.headers);
  const ins = env.DB.prepare(`INSERT INTO events (${COLS.join(",")}) VALUES (${COLS.map(() => "?").join(",")})`);
  await env.DB.batch(good.filter((e) => e.cid === cid).map((e) => ins.bind(...COLS.map((k) => e[k] ?? null))));
  return json({ stored: good.length }, 202, c.headers);
}

async function postCampaign(req, env, c) {
  if (!c.ok) return json({ error: "origin" }, 403);
  let b;
  try { b = await req.json(); } catch { return json({ error: "json" }, 400, c.headers); }
  if (!/^[a-z2-9]{8}$/.test(b.cid || "")) return json({ error: "cid" }, 400, c.headers);
  let u;
  try { u = new URL(b.target); } catch { return json({ error: "target" }, 400, c.headers); }
  if (u.protocol !== "https:" || !env.REDIRECT_HOSTS.split(",").includes(u.hostname)) return json({ error: "host" }, 400, c.headers);
  await env.DB.prepare("INSERT OR IGNORE INTO campaigns (cid, target, created_ts) VALUES (?, ?, ?)")
    .bind(b.cid, u.href, Math.floor(Date.now() / 1000)).run();
  return json({ link: `/r/${b.cid}/` }, 201, c.headers);
}

async function redirect(env, cid, arm) {
  const row = await env.DB.prepare("SELECT target FROM campaigns WHERE cid = ?").bind(cid).first();
  if (!row) return new Response("Unknown link", { status: 404 });
  const [layout, cover] = ARMS[arm] || [null, null];
  const ts = Math.floor(Date.now() / 60000) * 60;
  await env.DB.prepare("INSERT INTO events (v, type, cid, ts, layout, cover) VALUES (?, 'link_open', ?, ?, ?, ?)")
    .bind(SCHEMA_VERSION, cid, ts, layout, cover).run();
  return Response.redirect(row.target, 302);
}

// reward = a shared card variant got at least one open within 7 days (Beta-Bernoulli per risk band x arm)
export async function recomputeArms(env) {
  const now = Math.floor(Date.now() / 1000);
  const { results } = await env.DB.prepare(`
    WITH shares AS (
      SELECT s.cid, s.layout, s.cover, MIN(s.ts) AS ts,
             (SELECT r.risk_band FROM events r WHERE r.cid = s.cid AND r.type = 'coach_run' ORDER BY r.ts DESC LIMIT 1) AS risk_band
      FROM events s WHERE s.type = 'card_share' GROUP BY s.cid, s.layout, s.cover)
    SELECT COALESCE(risk_band, 'mid') AS risk_band, layout || '-' || substr(cover, 1, 1) AS arm, COUNT(*) AS shares,
           SUM(EXISTS (SELECT 1 FROM events o WHERE o.type = 'link_open' AND o.cid = shares.cid AND o.layout = shares.layout
                       AND o.cover = shares.cover AND o.ts BETWEEN shares.ts AND shares.ts + 7 * 86400)) AS opened
    FROM shares GROUP BY 1, 2`).all();
  const up = env.DB.prepare(`INSERT INTO arm_stats VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (risk_band, arm) DO UPDATE SET shares = excluded.shares, opened = excluded.opened, a = excluded.a, b = excluded.b, updated_ts = excluded.updated_ts`);
  if (results.length) await env.DB.batch(results.map((r) => up.bind(r.risk_band, r.arm, r.shares, r.opened, 1 + r.opened, 1 + r.shares - r.opened, now)));
  return results;
}

async function arms(env, c) {
  const { results } = await env.DB.prepare("SELECT * FROM arm_stats").all();
  const out = {};
  for (const r of results) {
    const [layout, cv] = r.arm.split("-");
    (out[r.risk_band] ||= {})[`${layout}|${cv === "s" ? "suggested" : "original"}`] = { a: r.a, b: r.b, shares: r.shares };
  }
  return json(out, 200, { ...c.headers, "cache-control": "public, max-age=600" });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const c = cors(req, env);
    if (req.method === "OPTIONS") return new Response(null, { status: c.ok ? 204 : 403, headers: { ...c.headers,
      "access-control-allow-methods": "POST, GET", "access-control-allow-headers": "content-type", "access-control-max-age": "86400" } });
    if (req.method === "POST" && url.pathname === "/e") return postEvents(req, env, c);
    if (req.method === "POST" && url.pathname === "/c") return postCampaign(req, env, c);
    const m = url.pathname.match(/^\/r\/([a-z2-9]{8})\/([AB]-[so])$/);
    if (req.method === "GET" && m) return redirect(env, m[1], m[2]);
    if (req.method === "GET" && url.pathname === "/arms") return arms(env, c);
    return new Response("Not found", { status: 404 });
  },
  async scheduled(_evt, env) { await recomputeArms(env); },
};
