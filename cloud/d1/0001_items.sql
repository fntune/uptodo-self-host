-- The revision guards all decisions made before a D1 batch. The cursor advances
-- only for changes that a device can observe in its workspace.
CREATE TABLE cloud_item_clocks (
  workspace TEXT PRIMARY KEY NOT NULL,
  revision INTEGER NOT NULL CONSTRAINT current_workspace_revision CHECK(revision > 0),
  cursor INTEGER NOT NULL CHECK(cursor >= 0)
);
CREATE TABLE cloud_items (
  rowid INTEGER PRIMARY KEY,
  workspace TEXT NOT NULL,
  id TEXT NOT NULL,
  kind TEXT NOT NULL,
  fields TEXT NOT NULL CHECK(json_valid(fields)),
  version INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0,1)),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  capture_request_hash TEXT,
  UNIQUE(workspace,id)
);
CREATE UNIQUE INDEX cloud_changes ON cloud_items(workspace,version);
CREATE TABLE cloud_workspaces (
  workspace TEXT PRIMARY KEY NOT NULL,
  upgraded_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE TABLE cloud_grants (
  workspace TEXT NOT NULL,
  item_id TEXT NOT NULL,
  epoch INTEGER NOT NULL CHECK(epoch>0),
  state TEXT NOT NULL CHECK(state IN ('active','revoking','revoked','deleted')),
  change_cursor INTEGER NOT NULL,
  frozen_version INTEGER,
  preservation_id TEXT,
  PRIMARY KEY(workspace,item_id),
  CHECK((state='revoking') = (frozen_version IS NOT NULL AND preservation_id IS NOT NULL))
);
CREATE UNIQUE INDEX cloud_grant_changes ON cloud_grants(workspace,change_cursor);
CREATE TABLE cloud_shared_changes (
  workspace TEXT NOT NULL,
  cursor INTEGER NOT NULL,
  item_id TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('active','revoking','revoked','deleted')),
  PRIMARY KEY(workspace,cursor)
);
CREATE TABLE cloud_shared_commands (
  workspace TEXT NOT NULL,
  command_id TEXT NOT NULL,
  root_intent_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  intent_hash TEXT NOT NULL,
  base_hash TEXT,
  status TEXT NOT NULL CHECK(status IN ('accepted','conflict','grantRevoked')),
  receipt TEXT NOT NULL CHECK(json_valid(receipt)),
  PRIMARY KEY(workspace,command_id)
);
CREATE UNIQUE INDEX cloud_shared_commands_accepted ON cloud_shared_commands(workspace,root_intent_id) WHERE status='accepted';
CREATE TABLE cloud_capture_aliases (
  workspace TEXT NOT NULL,
  id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  PRIMARY KEY(workspace,id),
  CHECK(id<>item_id)
);
CREATE TABLE cloud_capture_sources (
  workspace TEXT NOT NULL,
  identity_hash TEXT NOT NULL,
  item_id TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0,1)),
  PRIMARY KEY(workspace,identity_hash)
);
CREATE INDEX cloud_capture_sources_item ON cloud_capture_sources(workspace,item_id);
CREATE TABLE cloud_capture_receipts (
  workspace TEXT NOT NULL,
  request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  occurrence_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  disposition TEXT NOT NULL CHECK(disposition IN ('created','addedCapture')),
  grant_epoch INTEGER NOT NULL,
  version INTEGER NOT NULL,
  PRIMARY KEY(workspace,request_id),
  UNIQUE(workspace,occurrence_id)
);
CREATE TABLE cloud_capture_occurrences (
  rowid INTEGER PRIMARY KEY,
  workspace TEXT NOT NULL,
  id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  payload TEXT NOT NULL CHECK(json_valid(payload)),
  received_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE(workspace,id),
  FOREIGN KEY(workspace,item_id) REFERENCES cloud_items(workspace,id) ON DELETE CASCADE
);
CREATE INDEX cloud_capture_occurrences_item ON cloud_capture_occurrences(workspace,item_id,id);
CREATE TABLE cloud_revisions (
  workspace TEXT NOT NULL,
  item_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  fields TEXT NOT NULL CHECK(json_valid(fields)),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY(workspace,item_id,version)
);
