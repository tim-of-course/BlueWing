-- A compute key is scoped to a single project and cannot sign in or use MCP.
ALTER TABLE credentials ADD COLUMN compute_only INTEGER NOT NULL DEFAULT 0
  CHECK(compute_only IN (0,1) AND (compute_only=0 OR (kind='token' AND project_id IS NOT NULL AND writable=0)));

CREATE TABLE attachments (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  owner TEXT NOT NULL REFERENCES members(id),
  bytes INTEGER NOT NULL CHECK(bytes > 0),
  created INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX project_attachments ON attachments(project_id);
-- Pending uploads reserve space until the R2 incomplete multipart expiry.
CREATE VIEW stored_bytes AS
  SELECT p.org_id, a.bytes FROM projects p JOIN assets a ON p.id=a.project_id
    WHERE a.ready=1 OR a.created>unixepoch()-604800
  UNION ALL SELECT p.org_id, f.bytes FROM projects p JOIN attachments f ON p.id=f.project_id;
