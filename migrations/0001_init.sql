CREATE TABLE IF NOT EXISTS cloud_items (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  platform TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  text_content TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  filename TEXT NOT NULL DEFAULT '',
  mime_type TEXT NOT NULL DEFAULT '',
  total_bytes INTEGER NOT NULL DEFAULT 0,
  chunk_size INTEGER NOT NULL DEFAULT 0,
  total_chunks INTEGER NOT NULL DEFAULT 0,
  has_cover_chunk INTEGER NOT NULL DEFAULT 0,
  cover_mime TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  synced_at INTEGER,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS cloud_chunks (
  item_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  byte_length INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  uploaded_at INTEGER NOT NULL,
  PRIMARY KEY (item_id, chunk_index)
);

CREATE INDEX IF NOT EXISTS idx_cloud_items_status ON cloud_items(status, created_at);
CREATE INDEX IF NOT EXISTS idx_cloud_items_expires ON cloud_items(expires_at);
