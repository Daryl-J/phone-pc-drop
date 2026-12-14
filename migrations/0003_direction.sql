ALTER TABLE cloud_items ADD COLUMN direction TEXT NOT NULL DEFAULT 'phone_to_pc';

CREATE INDEX IF NOT EXISTS idx_cloud_items_dir_status ON cloud_items(direction, status, created_at);
