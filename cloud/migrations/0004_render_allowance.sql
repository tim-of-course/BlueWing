-- One bounded rolling counter per organization. Changing the limit preserves
-- the day's usage and midnight rollover needs no cron or scheduled job.
CREATE TABLE render_allowances (
  org_id TEXT PRIMARY KEY REFERENCES organizations(id),
  day TEXT NOT NULL DEFAULT (date('now')),
  jobs INTEGER NOT NULL DEFAULT 0 CHECK(jobs>=0),
  max_jobs INTEGER CHECK(max_jobs>=0),
  revision INTEGER NOT NULL DEFAULT 0
);
