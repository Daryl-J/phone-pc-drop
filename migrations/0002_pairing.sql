CREATE TABLE IF NOT EXISTS cloud_pair_codes (
  code TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  claimed_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_cloud_pair_codes_expires ON cloud_pair_codes(expires_at);
