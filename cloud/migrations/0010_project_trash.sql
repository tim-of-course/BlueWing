-- A trashed project (ready 2) keeps everything until its time is up. Then it
-- is erased (ready 4). The empty row keeps its ID from being used again, and
-- holds any original PDF that another project still shows.
ALTER TABLE projects ADD COLUMN trashed INTEGER;
CREATE INDEX trashed_projects ON projects(trashed) WHERE trashed IS NOT NULL;
CREATE INDEX erased_projects ON projects(id) WHERE ready=4;
