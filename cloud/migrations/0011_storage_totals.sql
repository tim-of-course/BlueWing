-- One running total per organization, so reserving space does not add up every
-- file. Only what cannot expire is counted. Unfinished uploads and new chat
-- images are still added up live, and there are few of them.
CREATE TABLE org_storage (
  org_id TEXT PRIMARY KEY REFERENCES organizations(id),
  bytes INTEGER NOT NULL
) WITHOUT ROWID;

-- D1 includes the writes of a trigger in the change count of the statement that
-- fired it. Workers check that saving a chat image changed exactly one row, so
-- that insert must not fire one. The hourly job counts new images instead.
ALTER TABLE attachments ADD COLUMN counted INTEGER NOT NULL DEFAULT 0;
UPDATE attachments SET counted=1;
CREATE INDEX uncounted_attachments ON attachments(project_id,bytes) WHERE counted=0;

-- These hold for any update or delete of a file, and any insert that leaves
-- counted alone. REPLACE skips delete triggers, so never use it on these tables.
CREATE TRIGGER count_added_asset AFTER INSERT ON assets
WHEN NEW.ready=1 AND NEW.source_project_id IS NULL BEGIN
  INSERT INTO org_storage SELECT org_id,NEW.bytes FROM projects WHERE id=NEW.project_id
    ON CONFLICT(org_id) DO UPDATE SET bytes=bytes+excluded.bytes;
END;
CREATE TRIGGER count_changed_asset AFTER UPDATE OF project_id,bytes,ready,source_project_id ON assets BEGIN
  UPDATE org_storage SET bytes=bytes-OLD.bytes
    WHERE OLD.ready=1 AND OLD.source_project_id IS NULL
      AND org_id=(SELECT org_id FROM projects WHERE id=OLD.project_id);
  INSERT INTO org_storage SELECT org_id,NEW.bytes FROM projects
    WHERE id=NEW.project_id AND NEW.ready=1 AND NEW.source_project_id IS NULL
    ON CONFLICT(org_id) DO UPDATE SET bytes=bytes+excluded.bytes;
END;
CREATE TRIGGER count_removed_asset AFTER DELETE ON assets
WHEN OLD.ready=1 AND OLD.source_project_id IS NULL BEGIN
  UPDATE org_storage SET bytes=bytes-OLD.bytes
    WHERE org_id=(SELECT org_id FROM projects WHERE id=OLD.project_id);
END;
CREATE TRIGGER count_changed_attachment AFTER UPDATE OF project_id,bytes,counted ON attachments BEGIN
  UPDATE org_storage SET bytes=bytes-OLD.bytes
    WHERE OLD.counted=1 AND org_id=(SELECT org_id FROM projects WHERE id=OLD.project_id);
  INSERT INTO org_storage SELECT org_id,NEW.bytes FROM projects
    WHERE id=NEW.project_id AND NEW.counted=1
    ON CONFLICT(org_id) DO UPDATE SET bytes=bytes+excluded.bytes;
END;
CREATE TRIGGER count_removed_attachment AFTER DELETE ON attachments
WHEN OLD.counted=1 BEGIN
  UPDATE org_storage SET bytes=bytes-OLD.bytes
    WHERE org_id=(SELECT org_id FROM projects WHERE id=OLD.project_id);
END;

-- Sets each total, whatever the triggers above already counted. cloud/README.md
-- has the same statement to check and repair the totals. +ready keeps SQLite on
-- the project key, not the index of all ready files.
INSERT INTO org_storage
  SELECT o.id,
    (SELECT COALESCE(sum(a.bytes),0) FROM projects p JOIN assets a ON a.project_id=p.id
      WHERE p.org_id=o.id AND +a.ready=1 AND a.source_project_id IS NULL)
    +(SELECT COALESCE(sum(f.bytes),0) FROM projects p JOIN attachments f ON f.project_id=p.id
      WHERE p.org_id=o.id AND f.counted=1)
  FROM organizations o WHERE true
  ON CONFLICT(org_id) DO UPDATE SET bytes=excluded.bytes WHERE bytes<>excluded.bytes
  RETURNING org_id;

-- The same total as before. CROSS JOIN starts from the few uncounted files, and
-- +p.org_id keeps SQLite from reading every project of the organization for each.
DROP VIEW stored_bytes;
CREATE VIEW stored_bytes AS
  SELECT org_id,bytes FROM org_storage
  UNION ALL SELECT +p.org_id,a.bytes FROM assets a CROSS JOIN projects p ON p.id=a.project_id
    WHERE a.ready=0 AND a.created>unixepoch()-604800 AND a.source_project_id IS NULL
  UNION ALL SELECT +p.org_id,f.bytes FROM attachments f CROSS JOIN projects p ON p.id=f.project_id
    WHERE f.counted=0;
