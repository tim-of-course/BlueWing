-- A saved copy owns its records and refers directly to the immutable originals.
-- Reference chains are flattened when a copy of a copy is created.
ALTER TABLE projects ADD COLUMN copied_from TEXT REFERENCES projects(id);
ALTER TABLE projects ADD COLUMN copied_revision INTEGER;
ALTER TABLE assets ADD COLUMN source_project_id TEXT REFERENCES projects(id);
CREATE INDEX source_references ON assets(source_project_id,id) WHERE source_project_id IS NOT NULL;

DROP VIEW stored_bytes;
CREATE VIEW stored_bytes AS
  SELECT p.org_id, a.bytes FROM projects p JOIN assets a ON p.id=a.project_id
    WHERE a.source_project_id IS NULL AND (a.ready=1 OR a.created>unixepoch()-604800)
  UNION ALL SELECT p.org_id, f.bytes FROM projects p JOIN attachments f ON p.id=f.project_id;
