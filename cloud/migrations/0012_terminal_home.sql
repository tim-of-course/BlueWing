-- A terminal can use every project. This is the one it was set up from, whose
-- Wingman chat it answers. Older terminals stay limited to project_id.
ALTER TABLE credentials ADD COLUMN home_project_id TEXT REFERENCES projects(id);
