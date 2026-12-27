ALTER TABLE credentials ADD COLUMN terminal INTEGER NOT NULL DEFAULT 0;
ALTER TABLE credentials ADD COLUMN parent_id TEXT REFERENCES credentials(id) ON DELETE CASCADE;
CREATE INDEX terminal_workers ON credentials(parent_id) WHERE parent_id IS NOT NULL;

CREATE TABLE terminal_pairings (
 id TEXT PRIMARY KEY,
 member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 writable INTEGER NOT NULL CHECK(writable IN (0,2)),
 no_cloud_jobs INTEGER NOT NULL,
 expires INTEGER NOT NULL,
 digest TEXT UNIQUE,
 device TEXT,
 code TEXT
);
CREATE INDEX pairing_expiry ON terminal_pairings(expires);
