// Retry helpers (week 8). D1 already retries read-only queries itself (up to 2 more times); writes are not retried by
// D1, so the Worker retries only writes it has made safe to repeat (atomic batches guarded by unique keys or
// "WHERE NOT EXISTS" / "status != 'paid'" conditions). Error texts follow developers.cloudflare.com/d1/observability/debug-d1/.

const TRANSIENT = [
  "Network connection lost",
  "storage caused object to be reset",
  "reset because its code was updated",
  "transient issue on remote node",
  "Replica disconnected from primary",
  "DB overloaded",
  "overloaded",
];
export const isTransient = (e) => TRANSIENT.some((t) => String(e?.message || e).includes(t));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Exponential backoff with jitter: ~50, 100, 200 ms. Only for idempotent work.
export async function withRetry(fn, { tries = 3, baseMs = 50, retryIf = isTransient } = {}) {
  for (let i = 1; ; i++) {
    try { return await fn(); } catch (e) {
      if (i >= tries || !retryIf(e)) throw e;
      await sleep(baseMs * 2 ** (i - 1) * (0.5 + Math.random()));
    }
  }
}

// Reads a request body as text, refusing anything over maxBytes (checks the header first, then the real length).
export async function readText(req, maxBytes) {
  const declared = Number(req.headers.get("content-length") || 0);
  if (declared > maxBytes) return { tooLarge: true };
  const t = await req.text();
  return t.length > maxBytes ? { tooLarge: true } : { text: t };
}
