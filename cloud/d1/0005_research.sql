CREATE TABLE research_jobs (
  id TEXT PRIMARY KEY NOT NULL,
  workspace TEXT NOT NULL,
  connection_id TEXT NOT NULL REFERENCES cloud_connections(id) ON DELETE CASCADE,
  project_id TEXT,
  request_id TEXT NOT NULL,
  query TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','completed','failed','cancelled')),
  attempt INTEGER NOT NULL DEFAULT 0,
  lease TEXT,
  due_at INTEGER NOT NULL DEFAULT (unixepoch()),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  expires_at INTEGER NOT NULL DEFAULT (unixepoch('now','+7 days')),
  UNIQUE (connection_id,request_id),
  CHECK ((state='running') = (lease IS NOT NULL))
);
CREATE INDEX research_ready ON research_jobs(due_at) WHERE state IN ('queued','running');
CREATE INDEX research_expiry ON research_jobs(expires_at);
CREATE TABLE research_matches (
  job_id TEXT NOT NULL REFERENCES research_jobs(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  evidence_id TEXT,
  occurrence_id TEXT,
  PRIMARY KEY (job_id,item_id)
);

CREATE TABLE cloud_processing (
  workspace TEXT PRIMARY KEY NOT NULL,
  providers TEXT NOT NULL CHECK (json_type(providers)='array'),
  approved_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- Each view supplies the original text for snippets without storing a second copy.
-- Delete the old terms while the old row is still visible. Index the new terms after the write.
CREATE VIEW item_text AS
  SELECT rowid AS rowid,fields->>'title' AS title,fields->>'tags' AS tags,fields->>'body' AS body
  FROM cloud_items WHERE NOT deleted;
CREATE VIRTUAL TABLE item_search USING fts5(title,tags,body,content='item_text',tokenize='porter unicode61');
INSERT INTO item_search(item_search) VALUES('rebuild');
CREATE TRIGGER item_insert_search AFTER INSERT ON cloud_items BEGIN
  INSERT INTO item_search(rowid,title,tags,body) SELECT * FROM item_text WHERE rowid=NEW.rowid;
END;
CREATE TRIGGER item_delete_search BEFORE DELETE ON cloud_items BEGIN
  INSERT INTO item_search(item_search,rowid,title,tags,body) SELECT 'delete',* FROM item_text WHERE rowid=OLD.rowid;
END;
CREATE TRIGGER item_remove_terms BEFORE UPDATE OF fields,deleted ON cloud_items BEGIN
  INSERT INTO item_search(item_search,rowid,title,tags,body) SELECT 'delete',* FROM item_text WHERE rowid=OLD.rowid;
END;
CREATE TRIGGER item_replace_terms AFTER UPDATE OF fields,deleted ON cloud_items BEGIN
  INSERT INTO item_search(rowid,title,tags,body) SELECT * FROM item_text WHERE rowid=NEW.rowid;
END;

CREATE VIEW evidence_text AS
  SELECT rowid AS rowid,metadata->>'title' AS title,metadata->>'description' AS description,body FROM cloud_evidence;
CREATE VIRTUAL TABLE evidence_search USING fts5(title,description,body,content='evidence_text');
INSERT INTO evidence_search(evidence_search) VALUES('rebuild');
CREATE TRIGGER evidence_insert_search AFTER INSERT ON cloud_evidence BEGIN
  INSERT INTO evidence_search(rowid,title,description,body) SELECT * FROM evidence_text WHERE rowid=NEW.rowid;
END;
CREATE TRIGGER evidence_delete_search BEFORE DELETE ON cloud_evidence BEGIN
  INSERT INTO evidence_search(evidence_search,rowid,title,description,body) SELECT 'delete',* FROM evidence_text WHERE rowid=OLD.rowid;
END;
CREATE TRIGGER evidence_remove_terms BEFORE UPDATE OF metadata,body ON cloud_evidence BEGIN
  INSERT INTO evidence_search(evidence_search,rowid,title,description,body) SELECT 'delete',* FROM evidence_text WHERE rowid=OLD.rowid;
END;
CREATE TRIGGER evidence_replace_terms AFTER UPDATE OF metadata,body ON cloud_evidence BEGIN
  INSERT INTO evidence_search(rowid,title,description,body) SELECT * FROM evidence_text WHERE rowid=NEW.rowid;
END;

CREATE VIEW occurrence_text AS
  SELECT rowid AS rowid,trim(coalesce(payload->>'userNote','') || ' ' || coalesce(payload->>'suppliedText','')) AS body
  FROM cloud_capture_occurrences;
CREATE VIRTUAL TABLE occurrence_search USING fts5(body,content='occurrence_text');
INSERT INTO occurrence_search(occurrence_search) VALUES('rebuild');
CREATE TRIGGER occurrence_insert_search AFTER INSERT ON cloud_capture_occurrences BEGIN
  INSERT INTO occurrence_search(rowid,body) SELECT * FROM occurrence_text WHERE rowid=NEW.rowid;
END;
CREATE TRIGGER occurrence_delete_search BEFORE DELETE ON cloud_capture_occurrences BEGIN
  INSERT INTO occurrence_search(occurrence_search,rowid,body) SELECT 'delete',* FROM occurrence_text WHERE rowid=OLD.rowid;
END;
CREATE TRIGGER occurrence_remove_terms BEFORE UPDATE OF payload ON cloud_capture_occurrences BEGIN
  INSERT INTO occurrence_search(occurrence_search,rowid,body) SELECT 'delete',* FROM occurrence_text WHERE rowid=OLD.rowid;
END;
CREATE TRIGGER occurrence_replace_terms AFTER UPDATE OF payload ON cloud_capture_occurrences BEGIN
  INSERT INTO occurrence_search(rowid,body) SELECT * FROM occurrence_text WHERE rowid=NEW.rowid;
END;
