ALTER TABLE photos ADD COLUMN storage_shard INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS photos_shard_idx ON photos(storage_shard, created_at);

