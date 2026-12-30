-- One running total per organization, so reserving space does not add up every
-- file. Only what cannot expire is counted. Unfinished uploads and new chat
-- images are still added up live, and there are few of them.
CREATE TABLE org_storage (
  org_id TEXT PRIMARY KEY REFERENCES organizations(id),
  bytes INTEGER NOT NULL
) WITHOUT ROWID;

-- D1 includes a trigger's writes in the change count of the statement that
-- fired it. Workers check that saving a chat image changed exactly one row, so
-- that insert must not fire one. The hourly job counts new images instead.
ALTER TABLE attachments ADD COLUMN counted INTEGER NOT NULL DEFAULT 0;
UPDATE attachments SET counted=1;
CREATE INDEX uncounted_attachments ON attachments(project_id,bytes) WHERE counted=0;

-- The size, project and source of a file never change.
CREATE TRIGGER count_added_asset AFTER INSERT ON assets
WHEN NEW.ready=1 AND NEW.source_project_id IS NULL BEGIN
  INSERT INTO org_storage SELECT org_id,NEW.bytes FROM projects WHERE id=NEW.project_id
    ON CONFLICT(org_id) DO UPDATE SET bytes=bytes+excluded.bytes;
END;
CREATE TRIGGER count_ready_asset AFTER UPDATE OF ready ON assets
WHEN NEW.ready<>OLD.ready AND NEW.source_project_id IS NULL BEGIN
  INSERT INTO org_storage SELECT org_id,NEW.bytes*(NEW.ready-OLD.ready) FROM projects WHERE id=NEW.project_id
    ON CONFLICT(org_id) DO UPDATE SET bytes=bytes+excluded.bytes;
END;
CREATE TRIGGER count_removed_asset AFTER DELETE ON assets
WHEN OLD.ready=1 AND OLD.source_project_id IS NULL BEGIN
  UPDATE org_storage SET bytes=bytes-OLD.bytes
    WHERE org_id=(SELECT org_id FROM projects WHERE id=OLD.project_id);
END;
CREATE TRIGGER count_attachment AFTER UPDATE OF counted ON attachments
WHEN NEW.counted<>OLD.counted BEGIN
  INSERT INTO org_storage SELECT org_id,NEW.bytes*(NEW.counted-OLD.counted) FROM projects WHERE id=NEW.project_id
    ON CONFLICT(org_id) DO UPDATE SET bytes=bytes+excluded.bytes;
END;
CREATE TRIGGER count_removed_attachment AFTER DELETE ON attachments
WHEN OLD.counted=1 BEGIN
  UPDATE org_storage SET bytes=bytes-OLD.bytes
    WHERE org_id=(SELECT org_id FROM projects WHERE id=OLD.project_id);
END;

-- Replaces anything the triggers above already counted. +ready avoids looking
-- up each file through the index of ready files.
INSERT INTO org_storage
  SELECT org_id,sum(bytes) FROM (
    SELECT p.org_id,a.bytes FROM assets a CROSS JOIN projects p ON p.id=a.project_id
      WHERE +a.ready=1 AND a.source_project_id IS NULL
    UNION ALL SELECT p.org_id,f.bytes FROM attachments f CROSS JOIN projects p ON p.id=f.project_id
      WHERE f.counted=1
  ) WHERE true GROUP BY org_id
  ON CONFLICT(org_id) DO UPDATE SET bytes=excluded.bytes;

-- The same total as before. CROSS JOIN starts from the few uncounted files, and
-- +p.org_id keeps SQLite from reading every project of the organization for each.
DROP VIEW stored_bytes;
CREATE VIEW stored_bytes AS
  SELECT org_id,bytes FROM org_storage
  UNION ALL SELECT +p.org_id,a.bytes FROM assets a CROSS JOIN projects p ON p.id=a.project_id
    WHERE a.ready=0 AND a.created>unixepoch()-604800 AND a.source_project_id IS NULL
  UNION ALL SELECT +p.org_id,f.bytes FROM attachments f CROSS JOIN projects p ON p.id=f.project_id
    WHERE f.counted=0;

-- Emptying the trash looks up the links to one original by this expression.
DROP INDEX source_references;
CREATE INDEX source_references ON assets(source_project_id,COALESCE(source_asset_id,id)) WHERE source_project_id IS NOT NULL;
-- SQLite prefers the newest of two equal indexes. With statistics, it would
-- otherwise answer whether a project has any links from the index above.
DROP INDEX linked_assets;
CREATE INDEX linked_assets ON assets(project_id) WHERE source_project_id IS NOT NULL;
