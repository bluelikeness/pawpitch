// Starts the fundraising Worker locally (wrangler dev --local: workerd + local SQLite D1, nothing in the cloud)
// together with the fake Stripe server. Throwaway secrets go into .dev.vars (git-ignored).
import { spawn, execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeStripe } from "./fake_stripe.mjs";

export const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const PORT = 8797, STRIPE_PORT = 12111;
export const BASE = `http://127.0.0.1:${PORT}`;
export const SECRETS = {
  STRIPE_SECRET_KEY: "sk_test_localfake000000000000",
  STRIPE_WEBHOOK_SECRET: "whsec_localfake0000000000000000",
  LINK_SECRET: "local-link-secret-not-for-production",
  CREATOR_CODE: "local-creator-code",
  STRIPE_API_BASE: `http://127.0.0.1:${STRIPE_PORT}`,
  STRIPE_TIMEOUT_MS: "1500", // week 8: short Stripe time limit so the timeout test runs quickly
  METER: "1", // test-only: per-request D1 usage header (x-d1) and /__meter/cron
  PAYMENTS_MODE: "stripe", // the main tests go through the fake Stripe server; sim_e2e.mjs switches to "simulated"
};
const PERSIST = ".wrangler/state-test";

function run(cmd, timeoutMs) { return execSync(cmd, { cwd: DIR, stdio: "pipe", timeout: timeoutMs, shell: true }).toString(); }
export function d1(sql, timeoutMs = 90000) {
  const out = run(`npx --yes wrangler d1 execute pawpitch-fund --local --persist-to ${PERSIST} --json --command "${sql.replace(/"/g, '\\"')}"`, timeoutMs);
  return JSON.parse(out.slice(out.indexOf("[")))[0].results;
}

export async function start({ log = () => {}, extra = {} } = {}) {
  fs.writeFileSync(path.join(DIR, ".dev.vars"), Object.entries({ ...SECRETS, ...extra }).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
  fs.rmSync(path.join(DIR, PERSIST), { recursive: true, force: true });
  run(`npx --yes wrangler d1 execute pawpitch-fund --local --persist-to ${PERSIST} --file schema.sql`, 120000);
  const stripe = await startFakeStripe({ port: STRIPE_PORT, webhookUrl: `${BASE}/stripe/webhook`, webhookSecret: SECRETS.STRIPE_WEBHOOK_SECRET });
  const dev = spawn("npx", ["--yes", "wrangler", "dev", "--local", "--port", String(PORT), "--ip", "127.0.0.1", "--persist-to", PERSIST, "--test-scheduled"],
    { cwd: DIR, shell: true, env: { ...process.env, WRANGLER_HIDE_BANNER: "true", WRANGLER_SEND_METRICS: "false" } });
  let devLog = "";
  dev.stdout.on("data", (d) => { devLog += d; log(String(d)); });
  dev.stderr.on("data", (d) => { devLog += d; log(String(d)); });
  for (let i = 0; i < 90; i++) {
    try { const r = await fetch(`${BASE}/api/health`); if (r.ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 1000));
    if (i === 89) { stop({ dev, stripe }); throw new Error(`wrangler dev did not start:\n${devLog.slice(-2000)}`); }
  }
  return { dev, stripe, devLog: () => devLog };
}

export function stop({ dev, stripe }) {
  try { stripe?.close(); } catch {}
  if (dev?.pid) {
    try { execSync(process.platform === "win32" ? `taskkill /F /T /PID ${dev.pid}` : `kill -TERM -${dev.pid}`, { stdio: "ignore" }); } catch {}
  }
}
