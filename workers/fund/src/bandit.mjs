// Bandit posterior for card variants (week 6). Used by the Worker cron and by the simulation.
// Reward of one share (week 7) = min(human opens within REWARD_WINDOW_S, REWARD_CAP) / REWARD_CAP, a number in [0, 1]
// used as a fractional Beta update (a += r, b += 1 - r). Week 6 used "at least one human open" (0/1), but the
// synthetic traffic test showed that saturates: a card seen by 5-40 people is almost always opened once, so every
// arm scores ~1 and nothing is learned. Capping at 10 keeps one viral share from dominating. Opens are human only
// (bot-filtered view proof). Shares younger than the window are left out until complete; shares older than
// LOOKBACK_S are left out so the hourly job reads a bounded slice of the table (index events(type, ts)).
// Partial pooling: each risk band starts from the arm's pooled rate across the OTHER bands, worth at most
// PRIOR_STRENGTH shares, so a band with little data borrows from the others instead of starting at 50/50.

export const ARMS = ["A-s", "A-o", "B-s", "B-o"];
export const BANDS = ["low", "mid", "high"];
export const REWARD_WINDOW_S = 48 * 3600;
export const PRIOR_STRENGTH = 10;
export const REWARD_CAP = 10;
export const LOOKBACK_S = 90 * 86400;

// rows: [{risk_band, arm, shares, opened}] -> {band: {"A|suggested": {a, b, shares}}}
export function posteriorFromCounts(rows, { priorStrength = PRIOR_STRENGTH } = {}) {
  const pool = {};
  for (const r of rows) { const p = (pool[r.arm] ||= { s: 0, o: 0 }); p.s += r.shares; p.o += r.opened; }
  const out = {};
  for (const r of rows) {
    const p = pool[r.arm];
    const rate = (p.o + 1) / (p.s + 2);
    const m = Math.min(priorStrength, p.s - r.shares); // only the OTHER bands' data counts as prior
    const [layout, cv] = r.arm.split("-");
    (out[r.risk_band] ||= {})[`${layout}|${cv === "s" ? "suggested" : "original"}`] = {
      a: +(1 + m * rate + r.opened).toFixed(3), b: +(1 + m * (1 - rate) + r.shares - r.opened).toFixed(3), shares: r.shares };
  }
  // bands with no data at all still get the pooled prior for every arm that has data elsewhere
  for (const band of BANDS) for (const arm of Object.keys(pool)) {
    const [layout, cv] = arm.split("-"); const k = `${layout}|${cv === "s" ? "suggested" : "original"}`;
    if (out[band]?.[k]) continue;
    const p = pool[arm], rate = (p.o + 1) / (p.s + 2), m = Math.min(priorStrength, p.s);
    (out[band] ||= {})[k] = { a: +(1 + m * rate).toFixed(3), b: +(1 + m * (1 - rate)).toFixed(3), shares: 0 };
  }
  return out;
}

// Indexes are pinned (INDEXED BY): without them SQLite picked (type, ts) for the per-share count and read every
// open in the window for every share (94k rows for 120 shares in the week-7 traffic test).
// ?1 = reward window, ?2 = newest share time counted (now - window), ?3 = exclusive lower bound (last run's watermark), ?4 = cap
export const COUNTS_SQL = `
  WITH shares AS (
    SELECT s.cid, s.layout, s.cover, MIN(s.ts) AS ts,
           (SELECT r.risk_band FROM events r INDEXED BY ev_cid WHERE r.cid = s.cid AND r.type = 'coach_run' ORDER BY r.ts DESC LIMIT 1) AS rb
    FROM events s INDEXED BY ev_type_ts WHERE s.type = 'card_share' AND s.ts > ?3 AND s.ts <= ?2 GROUP BY s.cid, s.layout, s.cover)
  SELECT COALESCE(shares.rb, c.risk_band, 'mid') AS risk_band, shares.layout || '-' || substr(shares.cover, 1, 1) AS arm,
         COUNT(*) AS shares,
         SUM(MIN(?4, (SELECT COUNT(*) FROM events o INDEXED BY ev_cid WHERE o.cid = shares.cid AND o.type = 'link_open' AND o.layout = shares.layout
                      AND o.cover = shares.cover AND o.ts BETWEEN shares.ts AND shares.ts + ?1))) * 1.0 / ?4 AS opened
  FROM shares LEFT JOIN campaigns c ON c.cid = shares.cid
  GROUP BY 1, 2`;
