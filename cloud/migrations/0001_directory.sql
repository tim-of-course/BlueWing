-- All project contents, including the revision journal, live in project objects.
-- This directory contains only access, discovery, storage and library metadata.
CREATE TABLE organizations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  storage_limit INTEGER NOT NULL DEFAULT 53687091200 CHECK(storage_limit > 0),
  library TEXT,
  library_revision INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE members (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('owner','editor','viewer')),
  disabled INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX org_members ON members(org_id,disabled);
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  name TEXT NOT NULL,
  creator TEXT NOT NULL REFERENCES members(id),
  created INTEGER NOT NULL DEFAULT (unixepoch()),
  updated INTEGER NOT NULL DEFAULT (unixepoch()),
  revision INTEGER NOT NULL DEFAULT 0,
  ready INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX org_projects ON projects(org_id,ready,updated);
CREATE TABLE credentials (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members(id),
  kind TEXT NOT NULL CHECK(kind IN ('login','session','token','grant')),
  digest TEXT UNIQUE,
  label TEXT NOT NULL,
  project_id TEXT REFERENCES projects(id),
  writable INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL DEFAULT (unixepoch()),
  expires INTEGER NOT NULL
);
CREATE INDEX member_keys ON credentials(member_id,kind);
CREATE INDEX expiry ON credentials(expires);
CREATE TABLE assets (
  project_id TEXT NOT NULL REFERENCES projects(id),
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK(bytes > 0),
  creator TEXT NOT NULL REFERENCES members(id),
  created INTEGER NOT NULL DEFAULT (unixepoch()),
  upload_id TEXT,
  ready INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(project_id,id)
);
CREATE INDEX staged_assets ON assets(ready,created);
