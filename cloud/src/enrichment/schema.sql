CREATE TABLE IF NOT EXISTS cloud_evidence (
  workspace text NOT NULL,
  item_id text NOT NULL,
  epoch bigint NOT NULL CHECK (epoch > 0),
  id text NOT NULL,
  source_url text NOT NULL,
  adapter text NOT NULL,
  fingerprint text NOT NULL,
  body text NOT NULL,
  metadata jsonb NOT NULL,
  coverage jsonb NOT NULL,
  fetched_at timestamptz NOT NULL DEFAULT now(),
  search tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('simple', coalesce(metadata->>'title','')), 'A') ||
    setweight(to_tsvector('simple', coalesce(metadata->>'description','')), 'B') ||
    setweight(to_tsvector('simple', body), 'C')
  ) STORED,
  PRIMARY KEY (workspace,id),
  FOREIGN KEY (workspace,item_id) REFERENCES cloud_items(workspace,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS cloud_evidence_item ON cloud_evidence(workspace,item_id,epoch);
CREATE INDEX IF NOT EXISTS cloud_evidence_search ON cloud_evidence USING gin(search);

CREATE TABLE IF NOT EXISTS cloud_enrichment_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace text NOT NULL,
  item_id text NOT NULL,
  epoch bigint NOT NULL CHECK (epoch > 0),
  source_url text NOT NULL,
  state text NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued','running','retryable','complete','unavailable')),
  attempt integer NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_token uuid,
  lease_until timestamptz,
  evidence_id text,
  reason text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (state = 'running' AND lease_token IS NOT NULL AND lease_until IS NOT NULL) OR
    (state <> 'running' AND lease_token IS NULL AND lease_until IS NULL)
  ),
  UNIQUE (workspace,item_id,epoch,source_url),
  FOREIGN KEY (workspace,item_id) REFERENCES cloud_items(workspace,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS cloud_enrichment_ready
  ON cloud_enrichment_jobs(available_at,id) WHERE state IN ('queued','retryable');
CREATE INDEX IF NOT EXISTS cloud_enrichment_lease
  ON cloud_enrichment_jobs(lease_until,id) WHERE state = 'running';
CREATE INDEX IF NOT EXISTS cloud_enrichment_evidence
  ON cloud_enrichment_jobs(workspace,evidence_id) WHERE evidence_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS cloud_occurrence_note_search
  ON cloud_capture_occurrences USING gin (
    to_tsvector('simple', coalesce(payload->>'userNote','') || ' ' || coalesce(payload->>'suppliedText',''))
  );

CREATE TABLE IF NOT EXISTS cloud_media (
  id uuid NOT NULL,
  workspace text NOT NULL,
  item_id text NOT NULL,
  epoch bigint NOT NULL CHECK (epoch > 0),
  role text NOT NULL CHECK (role IN ('original','preview','screenshot')),
  media_type text NOT NULL,
  byte_length integer NOT NULL CHECK (byte_length BETWEEN 1 AND 52428800),
  content_hash text NOT NULL,
  storage_key text NOT NULL UNIQUE,
  state text NOT NULL DEFAULT 'staged' CHECK (state IN ('staged','ready','erasing')),
  issued_until timestamptz NOT NULL,
  next_check_at timestamptz NOT NULL DEFAULT now(),
  etag text,
  CHECK (state <> 'ready' OR etag IS NOT NULL),
  PRIMARY KEY (workspace,id),
  UNIQUE (workspace,item_id,epoch,role,content_hash)
);
CREATE INDEX IF NOT EXISTS cloud_media_item ON cloud_media(workspace,item_id,epoch);
CREATE INDEX IF NOT EXISTS cloud_media_reconcile ON cloud_media(state,next_check_at,id) WHERE state<>'ready';
CREATE TABLE IF NOT EXISTS cloud_media_occurrences (
  workspace text NOT NULL,
  request_id uuid NOT NULL,
  attachment_id uuid NOT NULL,
  occurrence_id uuid NOT NULL,
  PRIMARY KEY (workspace,request_id),
  FOREIGN KEY (workspace,attachment_id) REFERENCES cloud_media(workspace,id) ON DELETE CASCADE,
  FOREIGN KEY (workspace,occurrence_id) REFERENCES cloud_capture_occurrences(workspace,id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS cloud_media_jobs (
  workspace text NOT NULL,
  attachment_id uuid NOT NULL,
  offset_seconds integer NOT NULL DEFAULT 0 CHECK (offset_seconds >= 0),
  state text NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued','running','waitingBudget','complete','unavailable')),
  failures integer NOT NULL DEFAULT 0 CHECK (failures >= 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_token uuid,
  lease_until timestamptz,
  reason text,
  CHECK (
    (state = 'running' AND lease_token IS NOT NULL AND lease_until IS NOT NULL) OR
    (state <> 'running' AND lease_token IS NULL AND lease_until IS NULL)
  ),
  PRIMARY KEY (workspace,attachment_id),
  FOREIGN KEY (workspace,attachment_id) REFERENCES cloud_media(workspace,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS cloud_media_jobs_ready ON cloud_media_jobs(available_at,attachment_id) WHERE state<>'complete' AND state<>'unavailable';
