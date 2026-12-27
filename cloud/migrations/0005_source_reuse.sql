-- A new browser import can keep its own filename and asset ID while pointing
-- directly to an identical original in a published project in this org.
-- Older copies preserve their source ID and can leave source_asset_id null.
ALTER TABLE assets ADD COLUMN source_asset_id TEXT;
ALTER TABLE assets ADD COLUMN verified_key TEXT;
CREATE INDEX verified_originals ON assets(verified_key) WHERE verified_key IS NOT NULL AND source_project_id IS NULL;
CREATE INDEX linked_assets ON assets(project_id) WHERE source_project_id IS NOT NULL;
