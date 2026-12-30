-- Run once on a new, empty PostgreSQL database.
BEGIN;
CREATE TABLE IF NOT EXISTS oauth_state(key text PRIMARY KEY, value jsonb NOT NULL, expires timestamptz NOT NULL);
CREATE INDEX IF NOT EXISTS oauth_expiry ON oauth_state(expires);
CREATE TABLE IF NOT EXISTS rate_limits(key text PRIMARY KEY, count integer NOT NULL, expires timestamptz NOT NULL);
CREATE SEQUENCE IF NOT EXISTS item_version;
CREATE TABLE IF NOT EXISTS cloud_items(
  workspace text NOT NULL,
  id text NOT NULL,
  kind text NOT NULL,
  fields jsonb NOT NULL,
  version bigint NOT NULL DEFAULT nextval('item_version'),
  deleted boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  search tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(fields->>'title','')), 'A') ||
    setweight(to_tsvector('english', coalesce(fields->>'tags','')), 'B') ||
    setweight(to_tsvector('english', coalesce(fields->>'body','')), 'C')
  ) STORED,
  PRIMARY KEY(workspace,id)
);
CREATE INDEX IF NOT EXISTS cloud_search ON cloud_items USING gin(search);
CREATE INDEX IF NOT EXISTS cloud_changes ON cloud_items(workspace,version);
ALTER TABLE cloud_items ADD COLUMN IF NOT EXISTS capture_request_hash text;
CREATE TABLE IF NOT EXISTS cloud_workspaces(
  workspace text PRIMARY KEY,
  upgraded_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS cloud_grants(
  workspace text NOT NULL,
  item_id text NOT NULL,
  epoch bigint NOT NULL CHECK(epoch>0),
  state text NOT NULL CHECK(state IN ('active','revoking','revoked','deleted')),
  change_cursor bigint NOT NULL,
  frozen_version bigint,
  preservation_id uuid,
  PRIMARY KEY(workspace,item_id),
  CHECK((state='revoking') = (frozen_version IS NOT NULL AND preservation_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS cloud_grant_changes ON cloud_grants(workspace,change_cursor);
CREATE TABLE IF NOT EXISTS cloud_shared_changes(
  workspace text NOT NULL,
  cursor bigint NOT NULL,
  item_id text NOT NULL,
  epoch bigint NOT NULL,
  state text NOT NULL CHECK(state IN ('active','revoking','revoked','deleted')),
  PRIMARY KEY(workspace,cursor)
);
CREATE TABLE IF NOT EXISTS cloud_shared_commands(
  workspace text NOT NULL,
  command_id uuid NOT NULL,
  root_intent_id uuid NOT NULL,
  request_hash text NOT NULL,
  intent_hash text NOT NULL,
  base_hash text,
  status text NOT NULL CHECK(status IN ('accepted','conflict','grantRevoked')),
  receipt jsonb NOT NULL,
  PRIMARY KEY(workspace,command_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS cloud_shared_commands_accepted ON cloud_shared_commands(workspace,root_intent_id) WHERE status='accepted';
CREATE TABLE IF NOT EXISTS cloud_capture_aliases(
  workspace text NOT NULL,
  id text NOT NULL,
  item_id text NOT NULL,
  PRIMARY KEY(workspace,id),
  CHECK(id<>item_id)
);
CREATE TABLE IF NOT EXISTS cloud_capture_sources(
  workspace text NOT NULL,
  identity_hash text NOT NULL,
  item_id text NOT NULL,
  revoked boolean NOT NULL DEFAULT false,
  PRIMARY KEY(workspace,identity_hash)
);
CREATE TABLE IF NOT EXISTS cloud_capture_receipts(
  workspace text NOT NULL,
  request_id uuid NOT NULL,
  request_hash text NOT NULL,
  occurrence_id uuid NOT NULL,
  item_id text NOT NULL,
  disposition text NOT NULL CHECK(disposition IN ('created','addedCapture')),
  grant_epoch bigint NOT NULL DEFAULT 1,
  version bigint NOT NULL DEFAULT 0,
  PRIMARY KEY(workspace,request_id)
);
ALTER TABLE cloud_capture_receipts ADD COLUMN IF NOT EXISTS grant_epoch bigint NOT NULL DEFAULT 1;
ALTER TABLE cloud_capture_receipts ADD COLUMN IF NOT EXISTS version bigint NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS cloud_capture_occurrences(
  workspace text NOT NULL,
  id uuid NOT NULL,
  item_id text NOT NULL,
  payload jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(workspace,id),
  FOREIGN KEY(workspace,item_id) REFERENCES cloud_items(workspace,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS cloud_capture_occurrences_item ON cloud_capture_occurrences(workspace,item_id);
CREATE TABLE IF NOT EXISTS cloud_revisions(
  workspace text NOT NULL, item_id text NOT NULL, version bigint NOT NULL,
  fields jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(workspace,item_id,version)
);
CREATE TABLE IF NOT EXISTS audit(
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  client_id text NOT NULL, workspace text NOT NULL, operation text NOT NULL,
  item_id text, created_at timestamptz NOT NULL DEFAULT now()
);

WITH adopted AS (
  INSERT INTO cloud_grants(workspace,item_id,epoch,state,change_cursor)
  SELECT DISTINCT i.workspace,i.id,1,CASE WHEN i.deleted THEN 'deleted' ELSE 'active' END,i.version
  FROM cloud_items i JOIN cloud_capture_sources s ON s.workspace=i.workspace AND s.item_id=i.id
  WHERE (NOT s.revoked AND NOT i.deleted) OR (s.revoked AND i.deleted)
  ON CONFLICT(workspace,item_id) DO NOTHING
  RETURNING workspace,item_id,epoch,state,change_cursor
)
INSERT INTO cloud_shared_changes(workspace,cursor,item_id,epoch,state)
SELECT workspace,change_cursor,item_id,epoch,state FROM adopted;
UPDATE cloud_capture_receipts r SET version=g.change_cursor,grant_epoch=g.epoch
FROM cloud_grants g WHERE g.workspace=r.workspace AND g.item_id=r.item_id AND r.version=0;

CREATE TABLE IF NOT EXISTS cloud_accounts(
  id uuid PRIMARY KEY,
  username text NOT NULL UNIQUE CHECK (username=lower(username)),
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS cloud_memberships(
  id uuid PRIMARY KEY,
  workspace text NOT NULL UNIQUE,
  account_id uuid REFERENCES cloud_accounts(id),
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- Reserve existing single-owner workspaces. Signup must never adopt the owner's data.
INSERT INTO cloud_memberships(id,workspace)
SELECT gen_random_uuid(),workspace FROM (
  SELECT DISTINCT workspace FROM cloud_items
  UNION SELECT workspace FROM cloud_workspaces
  UNION SELECT substr(key,11) FROM oauth_state WHERE key LIKE 'workspace:%'
) AS existing ON CONFLICT(workspace) DO NOTHING;

CREATE TABLE IF NOT EXISTS cloud_connections(
  id uuid PRIMARY KEY,
  membership_id uuid NOT NULL REFERENCES cloud_memberships(id),
  client_name text NOT NULL,
  project_id text,
  project_epoch bigint,
  scopes text[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires timestamptz NOT NULL
);
ALTER TABLE cloud_connections ADD COLUMN IF NOT EXISTS project_epoch bigint;
ALTER TABLE cloud_connections ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS cloud_connection_member ON cloud_connections(membership_id);
CREATE INDEX IF NOT EXISTS cloud_connection_expiry ON cloud_connections(expires);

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

CREATE TABLE IF NOT EXISTS cloud_spend_attempts (
  workspace text NOT NULL,
  attempt_id uuid NOT NULL,
  provider text NOT NULL,
  price_version text NOT NULL,
  price_valid_until timestamptz NOT NULL,
  maximum_micros integer NOT NULL CHECK (maximum_micros BETWEEN 1 AND 50000000),
  reserved_month date NOT NULL,
  reserved_at timestamptz NOT NULL,
  state text NOT NULL CHECK (state IN ('reserved','unresolved','settled')),
  provider_operation_id text,
  charged_micros bigint CHECK (charged_micros >= 0),
  charged_at timestamptz,
  basis text CHECK (basis IN ('provider','upperBound')),
  PRIMARY KEY (workspace,attempt_id),
  UNIQUE (workspace,provider,provider_operation_id),
  CHECK ((state='settled') = (charged_micros IS NOT NULL AND charged_at IS NOT NULL AND basis IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS cloud_spend_workspace_state ON cloud_spend_attempts (workspace,state,charged_at);

CREATE TABLE IF NOT EXISTS cloud_routine_runs (
  workspace text NOT NULL,
  id uuid NOT NULL,
  routine text NOT NULL CHECK (routine IN ('bookmark-digest','kb-maintenance','bookmark-reconcile')),
  scheduled_date date NOT NULL,
  window_start timestamptz NOT NULL,
  window_end timestamptz NOT NULL,
  state text NOT NULL CHECK (state IN ('running','complete','partial','blocked')),
  lease uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  completed_at timestamptz,
  result jsonb,
  PRIMARY KEY (workspace,id),
  UNIQUE (workspace,routine,scheduled_date)
);
CREATE TABLE IF NOT EXISTS cloud_routine_dependencies (
  workspace text NOT NULL,
  run_id uuid NOT NULL,
  item_id text NOT NULL,
  epoch bigint NOT NULL,
  PRIMARY KEY (workspace,run_id,item_id),
  FOREIGN KEY (workspace,run_id) REFERENCES cloud_routine_runs(workspace,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS cloud_routine_dependencies_item ON cloud_routine_dependencies(workspace,item_id);

CREATE TABLE IF NOT EXISTS cloud_x_connections (
  workspace text PRIMARY KEY,
  account_id text NOT NULL,
  credentials text NOT NULL,
  revision uuid NOT NULL,
  lease uuid,
  lease_expires_at timestamptz,
  connected_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS cloud_x_scans (
  workspace text NOT NULL,
  account_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('daily','backfill','reconcile')),
  period text NOT NULL,
  scan_id uuid NOT NULL,
  next_token text,
  pages integer NOT NULL DEFAULT 0 CHECK (pages >= 0),
  state text NOT NULL CHECK (state IN ('partial','complete','blocked')),
  started_at timestamptz NOT NULL,
  checkpoint_at timestamptz NOT NULL,
  PRIMARY KEY (workspace,account_id,kind)
);
CREATE TABLE IF NOT EXISTS cloud_x_bookmarks (
  workspace text NOT NULL,
  account_id text NOT NULL,
  post_id text NOT NULL,
  item_id text,
  first_seen_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  reconciliation_id uuid,
  present boolean NOT NULL,
  PRIMARY KEY (workspace,account_id,post_id)
);

CREATE TABLE IF NOT EXISTS cloud_grok_imports (
  workspace text NOT NULL,
  manifest_hash text NOT NULL,
  imported_at timestamptz NOT NULL DEFAULT now(),
  summary jsonb NOT NULL,
  PRIMARY KEY (workspace,manifest_hash)
);
CREATE TABLE IF NOT EXISTS cloud_grok_analysis (
  workspace text NOT NULL,
  item_id text NOT NULL,
  epoch bigint NOT NULL,
  import_id uuid NOT NULL,
  payload jsonb NOT NULL,
  PRIMARY KEY (workspace,import_id)
);
CREATE INDEX IF NOT EXISTS cloud_grok_analysis_item ON cloud_grok_analysis(workspace,item_id);

CREATE TABLE IF NOT EXISTS research_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace text NOT NULL,
  connection_id uuid NOT NULL REFERENCES cloud_connections(id) ON DELETE CASCADE,
  project_id text,
  request_id uuid NOT NULL,
  query text NOT NULL,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','completed','failed','cancelled')),
  attempt integer NOT NULL DEFAULT 0,
  lease uuid,
  due_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '7 days',
  UNIQUE (connection_id,request_id),
  CHECK ((state='running') = (lease IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS research_ready ON research_jobs(due_at) WHERE state IN ('queued','running');
CREATE INDEX IF NOT EXISTS research_expiry ON research_jobs(expires_at);
CREATE TABLE IF NOT EXISTS research_matches (
  job_id uuid REFERENCES research_jobs(id) ON DELETE CASCADE,
  item_id text NOT NULL,
  version bigint NOT NULL,
  evidence_id text,
  occurrence_id uuid,
  PRIMARY KEY (job_id,item_id)
);

-- A different model or endpoint requires fresh consent.
CREATE TABLE IF NOT EXISTS cloud_processing (
  workspace text PRIMARY KEY,
  providers text[] NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT now()
);

COMMIT;
