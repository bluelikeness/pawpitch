-- PawPitch event log (Cloudflare D1 / SQLite). Design: docs/event-logging-design.md
-- No personal data: no IP, no user agent, no names, photos, text or links from users.
CREATE TABLE IF NOT EXISTS campaigns (
  cid        TEXT PRIMARY KEY,           -- random 8 chars, made in the browser, not derived from pet or rescuer
  target     TEXT NOT NULL,              -- redirect target, host must be on the allowlist (no open redirect)
  created_ts INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  v      INTEGER NOT NULL,
  type   TEXT NOT NULL,
  cid    TEXT NOT NULL,
  ts     INTEGER NOT NULL,               -- minute precision
  risk_band TEXT, layout TEXT, cover TEXT, copy TEXT, size TEXT, channel TEXT, outcome TEXT,
  n_suggestions INTEGER, n_photos INTEGER, amount_bucket INTEGER
);
CREATE INDEX IF NOT EXISTS ev_cid ON events(cid, type);
CREATE INDEX IF NOT EXISTS ev_ts ON events(ts);
-- bandit posterior, recomputed by the cron trigger; read by GET /arms
CREATE TABLE IF NOT EXISTS arm_stats (
  risk_band TEXT NOT NULL, arm TEXT NOT NULL, shares INTEGER NOT NULL, opened INTEGER NOT NULL,
  a REAL NOT NULL, b REAL NOT NULL, updated_ts INTEGER NOT NULL,
  PRIMARY KEY (risk_band, arm)
);
