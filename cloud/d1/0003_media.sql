CREATE TABLE cloud_evidence (
  workspace TEXT NOT NULL,
  item_id TEXT NOT NULL,
  epoch INTEGER NOT NULL CHECK (epoch > 0),
  id TEXT NOT NULL,
  source_url TEXT NOT NULL,
  adapter TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  body TEXT NOT NULL,
  metadata TEXT NOT NULL,
  coverage TEXT NOT NULL,
  fetched_at INTEGER NOT NULL DEFAULT (unixepoch()),
  rowid INTEGER PRIMARY KEY,
  UNIQUE (workspace,id),
  FOREIGN KEY (workspace,item_id) REFERENCES cloud_items(workspace,id) ON DELETE CASCADE
);
CREATE INDEX cloud_evidence_item ON cloud_evidence(workspace,item_id,epoch);

CREATE TABLE cloud_enrichment_jobs (
  id TEXT PRIMARY KEY NOT NULL DEFAULT (lower(
    hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)),2) ||
    '-' || substr('89ab',1+(random() & 3),1) || substr(hex(randomblob(2)),2) || '-' || hex(randomblob(6))
  )),
  workspace TEXT NOT NULL,
  item_id TEXT NOT NULL,
  epoch INTEGER NOT NULL CHECK (epoch > 0),
  source_url TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued','running','retryable','complete','unavailable')),
  attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  available_at INTEGER NOT NULL DEFAULT (unixepoch()),
  lease_token TEXT,
  lease_until INTEGER,
  evidence_id TEXT,
  reason TEXT,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK (
    (state = 'running' AND lease_token IS NOT NULL AND lease_until IS NOT NULL) OR
    (state <> 'running' AND lease_token IS NULL AND lease_until IS NULL)
  ),
  UNIQUE (workspace,item_id,epoch,source_url),
  FOREIGN KEY (workspace,item_id) REFERENCES cloud_items(workspace,id) ON DELETE CASCADE
);
CREATE INDEX cloud_enrichment_ready
  ON cloud_enrichment_jobs(available_at,id) WHERE state IN ('queued','retryable');
CREATE INDEX cloud_enrichment_lease
  ON cloud_enrichment_jobs(lease_until,id) WHERE state = 'running';
CREATE INDEX cloud_enrichment_evidence
  ON cloud_enrichment_jobs(workspace,evidence_id) WHERE evidence_id IS NOT NULL;

CREATE TABLE cloud_media (
  id TEXT NOT NULL,
  workspace TEXT NOT NULL,
  item_id TEXT NOT NULL,
  epoch INTEGER NOT NULL CHECK (epoch > 0),
  role TEXT NOT NULL CHECK (role IN ('original','preview','screenshot')),
  media_type TEXT NOT NULL,
  byte_length INTEGER NOT NULL CHECK (byte_length BETWEEN 1 AND 52428800),
  content_hash TEXT NOT NULL,
  storage_key TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL DEFAULT 'staged' CHECK (state IN ('staged','ready','erasing')),
  issued_until INTEGER NOT NULL,
  next_check_at INTEGER NOT NULL DEFAULT (unixepoch()),
  etag TEXT,
  CHECK (state <> 'ready' OR etag IS NOT NULL),
  PRIMARY KEY (workspace,id),
  UNIQUE (workspace,item_id,epoch,role,content_hash)
);
CREATE INDEX cloud_media_item ON cloud_media(workspace,item_id,epoch);
CREATE INDEX cloud_media_reconcile ON cloud_media(state,next_check_at,id) WHERE state<>'ready';
CREATE TABLE cloud_media_occurrences (
  workspace TEXT NOT NULL,
  request_id TEXT NOT NULL,
  attachment_id TEXT NOT NULL,
  occurrence_id TEXT NOT NULL,
  PRIMARY KEY (workspace,request_id),
  FOREIGN KEY (workspace,attachment_id) REFERENCES cloud_media(workspace,id) ON DELETE CASCADE,
  FOREIGN KEY (workspace,occurrence_id) REFERENCES cloud_capture_occurrences(workspace,id) ON DELETE CASCADE
);

CREATE TABLE cloud_media_jobs (
  workspace TEXT NOT NULL,
  attachment_id TEXT NOT NULL,
  offset_seconds INTEGER NOT NULL DEFAULT 0 CHECK (offset_seconds >= 0),
  state TEXT NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued','running','waitingBudget','complete','unavailable')),
  failures INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0),
  available_at INTEGER NOT NULL DEFAULT (unixepoch()),
  lease_token TEXT,
  lease_until INTEGER,
  reason TEXT,
  CHECK (
    (state = 'running' AND lease_token IS NOT NULL AND lease_until IS NOT NULL) OR
    (state <> 'running' AND lease_token IS NULL AND lease_until IS NULL)
  ),
  PRIMARY KEY (workspace,attachment_id),
  FOREIGN KEY (workspace,attachment_id) REFERENCES cloud_media(workspace,id) ON DELETE CASCADE
);
CREATE INDEX cloud_media_jobs_ready ON cloud_media_jobs(available_at,attachment_id) WHERE state<>'complete' AND state<>'unavailable';
