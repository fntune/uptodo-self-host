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
