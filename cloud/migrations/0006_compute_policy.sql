-- Prevent a specific MCP credential from starting a hosted compute job.
-- Existing grants and sign-in keys retain their normal routing.
ALTER TABLE credentials ADD COLUMN no_cloud_jobs INTEGER NOT NULL DEFAULT 0
  CHECK(no_cloud_jobs IN (0,1) AND (no_cloud_jobs=0 OR (kind IN ('token','grant') AND compute_only=0)));
