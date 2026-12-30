CREATE TABLE cloud_spend_attempts (
  workspace TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  price_version TEXT NOT NULL,
  price_valid_until INTEGER NOT NULL,
  maximum_micros INTEGER NOT NULL CHECK (maximum_micros BETWEEN 1 AND 50000000),
  reserved_month TEXT NOT NULL,
  reserved_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('reserved','unresolved','settled')),
  provider_operation_id TEXT,
  charged_micros INTEGER CHECK (charged_micros >= 0),
  charged_at INTEGER,
  basis TEXT CHECK (basis IN ('provider','upperBound')),
  PRIMARY KEY (workspace,attempt_id),
  UNIQUE (workspace,provider,provider_operation_id),
  CHECK ((state='settled') = (charged_micros IS NOT NULL AND charged_at IS NOT NULL AND basis IS NOT NULL))
);
CREATE INDEX cloud_spend_workspace_state ON cloud_spend_attempts (workspace,state,charged_at);

CREATE TABLE cloud_routine_runs (
  workspace TEXT NOT NULL,
  id TEXT NOT NULL,
  routine TEXT NOT NULL CHECK (routine IN ('bookmark-digest','kb-maintenance','bookmark-reconcile')),
  scheduled_date TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  window_end INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('running','complete','partial','blocked')),
  lease TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  completed_at INTEGER,
  result TEXT,
  PRIMARY KEY (workspace,id),
  UNIQUE (workspace,routine,scheduled_date)
);
CREATE TABLE cloud_routine_dependencies (
  workspace TEXT NOT NULL,
  run_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  PRIMARY KEY (workspace,run_id,item_id),
  FOREIGN KEY (workspace,run_id) REFERENCES cloud_routine_runs(workspace,id) ON DELETE CASCADE
);
CREATE INDEX cloud_routine_dependencies_item ON cloud_routine_dependencies(workspace,item_id);

CREATE TABLE cloud_x_connections (
  workspace TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  credentials TEXT NOT NULL,
  revision TEXT NOT NULL,
  lease TEXT,
  lease_expires_at INTEGER,
  connected_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE TABLE cloud_x_scans (
  workspace TEXT NOT NULL,
  account_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('daily','backfill','reconcile')),
  period TEXT NOT NULL,
  scan_id TEXT NOT NULL,
  next_token TEXT,
  pages INTEGER NOT NULL DEFAULT 0 CHECK (pages >= 0),
  state TEXT NOT NULL CHECK (state IN ('partial','complete','blocked')),
  started_at INTEGER NOT NULL,
  checkpoint_at INTEGER NOT NULL,
  PRIMARY KEY (workspace,account_id,kind)
);
CREATE TABLE cloud_x_bookmarks (
  workspace TEXT NOT NULL,
  account_id TEXT NOT NULL,
  post_id TEXT NOT NULL,
  item_id TEXT,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  reconciliation_id TEXT,
  present INTEGER NOT NULL,
  PRIMARY KEY (workspace,account_id,post_id)
);

CREATE TABLE cloud_grok_imports (
  workspace TEXT NOT NULL,
  manifest_hash TEXT NOT NULL,
  imported_at INTEGER NOT NULL DEFAULT (unixepoch()),
  summary TEXT NOT NULL,
  PRIMARY KEY (workspace,manifest_hash)
);
CREATE TABLE cloud_grok_analysis (
  workspace TEXT NOT NULL,
  item_id TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  import_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY (workspace,import_id)
);
CREATE INDEX cloud_grok_analysis_item ON cloud_grok_analysis(workspace,item_id);
