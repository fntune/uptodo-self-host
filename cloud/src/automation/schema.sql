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
