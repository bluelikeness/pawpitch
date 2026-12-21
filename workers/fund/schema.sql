-- PawPitch fundraising backend (week 6, Cloudflare D1 / SQLite). Design: docs/fundraising-flow.md
-- Two kinds of data, kept apart:
--   * campaign content the rescuer chose to publish (pet name, facts, message, photos) -> campaigns, photos.
--     Public by intent; the rescuer can delete it with the edit token.
--   * measurement (events, hits, donations) -> no names, no text, no IP, no user agent.
CREATE TABLE IF NOT EXISTS campaigns (
  cid        TEXT PRIMARY KEY,          -- random 8 chars, not derived from the pet or the rescuer
  name       TEXT NOT NULL,             -- <= 40 chars, shown on the page (escaped)
  facts      TEXT NOT NULL,             -- <= 120 chars, e.g. "Dog · 2 yrs · Female · Selangor"
  message    TEXT NOT NULL,             -- <= 240 chars, written by the rescuer (copy method is undecided)
  target     TEXT,                      -- optional listing link, https + allowlisted host only
  goal_rm    INTEGER NOT NULL,          -- fundraising goal in ringgit
  risk_band  TEXT NOT NULL,             -- low / mid / high, from the coach (for the bandit)
  status     TEXT NOT NULL DEFAULT 'open', -- open / ended (retention: photos + text deleted) / deleted (by the rescuer)
  edit_hash  TEXT NOT NULL,             -- SHA-256 of the edit token (token itself is only given to the creator)
  created_ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS camp_exp ON campaigns(status, created_ts);  -- hourly retention job (week 8)
CREATE TABLE IF NOT EXISTS photos (
  cid   TEXT NOT NULL,
  cover TEXT NOT NULL,                  -- suggested / original
  bytes BLOB NOT NULL,                  -- JPEG <= 128 KB (browser re-encodes to 800 px, <= 100 KB); deleted at retention
  PRIMARY KEY (cid, cover)
);
CREATE TABLE IF NOT EXISTS events (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  v      INTEGER NOT NULL,
  type   TEXT NOT NULL,
  cid    TEXT NOT NULL,
  ts     INTEGER NOT NULL,              -- minute precision
  risk_band TEXT, layout TEXT, cover TEXT, copy TEXT, size TEXT, channel TEXT, outcome TEXT,
  n_suggestions INTEGER, n_photos INTEGER, amount_bucket INTEGER
);
CREATE INDEX IF NOT EXISTS ev_cid ON events(cid, type);
CREATE INDEX IF NOT EXISTS ev_type_ts ON events(type, ts);  -- hourly bandit job reads only recent card_share rows (week 7)
-- requests that did NOT become a counted open, per day: bot / rejected proof / repeat visitor (counted opens are link_open events)
CREATE TABLE IF NOT EXISTS hits (
  cid TEXT NOT NULL, arm TEXT NOT NULL, day INTEGER NOT NULL, cls TEXT NOT NULL, reason TEXT NOT NULL, n INTEGER NOT NULL,
  PRIMARY KEY (cid, arm, day, cls, reason)
);
-- one row per (day, campaign, daily-salted visitor hash): counts a person once per day; deleted after 2 days
CREATE TABLE IF NOT EXISTS seen (
  day INTEGER NOT NULL, cid TEXT NOT NULL, vkey TEXT NOT NULL, PRIMARY KEY (day, cid, vkey)
);
-- rate-limit counters, e.g. "co|<hour>|<vkey>" or "cc|<hour>|<cid>"; deleted after 2 days
CREATE TABLE IF NOT EXISTS rl (
  bucket TEXT PRIMARY KEY, n INTEGER NOT NULL, ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rl_ts ON rl(ts);  -- hourly cleanup
CREATE TABLE IF NOT EXISTS donations (
  session_id TEXT PRIMARY KEY,          -- Stripe Checkout Session id (test mode)
  cid        TEXT NOT NULL,
  arm        TEXT NOT NULL,
  amount_rm  INTEGER NOT NULL,
  status     TEXT NOT NULL,             -- open / paid / expired / failed
  created_ts INTEGER NOT NULL,
  paid_ts    INTEGER
);
CREATE INDEX IF NOT EXISTS don_cid ON donations(cid, status);
CREATE INDEX IF NOT EXISTS don_open ON donations(status, created_ts);  -- hourly expiry of abandoned checkouts
-- Stripe webhook event ids already processed (Stripe retries; each event is applied once)
CREATE TABLE IF NOT EXISTS stripe_events (
  id TEXT PRIMARY KEY, type TEXT NOT NULL, received_ts INTEGER NOT NULL
);
-- bandit totals + posterior, updated incrementally by the cron trigger; read by GET /arms
CREATE TABLE IF NOT EXISTS arm_stats (
  risk_band TEXT NOT NULL, arm TEXT NOT NULL, shares INTEGER NOT NULL, opened REAL NOT NULL,  -- opened = sum of capped rewards
  a REAL NOT NULL, b REAL NOT NULL, updated_ts INTEGER NOT NULL,
  PRIMARY KEY (risk_band, arm)
);
-- cron watermark: share times up to here are already in arm_stats
CREATE TABLE IF NOT EXISTS bandit_state (k TEXT PRIMARY KEY, v INTEGER NOT NULL);
