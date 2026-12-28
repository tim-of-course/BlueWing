-- Instructions that an organization's owners write for its connected agents.
CREATE TABLE skills (
  org_id TEXT NOT NULL REFERENCES organizations(id),
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  content TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY(org_id,name)
) WITHOUT ROWID;
