CREATE TABLE oauth_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL CHECK(json_valid(value)),
  expires INTEGER NOT NULL
) STRICT;
CREATE INDEX oauth_expiry ON oauth_state(expires);
CREATE TABLE rate_limits (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  expires INTEGER NOT NULL
) STRICT;
CREATE INDEX rate_limit_expiry ON rate_limits(expires);
CREATE TABLE cloud_accounts (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE CHECK(username=lower(username)),
  password_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
) STRICT;
CREATE TABLE cloud_memberships (
  id TEXT PRIMARY KEY,
  workspace TEXT NOT NULL UNIQUE,
  account_id TEXT NOT NULL REFERENCES cloud_accounts(id),
  revoked_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
) STRICT;
CREATE TABLE cloud_connections (
  id TEXT PRIMARY KEY,
  membership_id TEXT NOT NULL REFERENCES cloud_memberships(id),
  client_name TEXT NOT NULL,
  project_id TEXT,
  project_epoch INTEGER,
  scopes TEXT NOT NULL CHECK(json_type(scopes)='array'),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  expires INTEGER NOT NULL
) STRICT;
CREATE INDEX cloud_connection_member ON cloud_connections(membership_id);
CREATE INDEX cloud_connection_expiry ON cloud_connections(expires);
CREATE TABLE audit (
  id INTEGER PRIMARY KEY,
  client_id TEXT NOT NULL,
  workspace TEXT NOT NULL,
  operation TEXT NOT NULL,
  item_id TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
) STRICT;
CREATE INDEX audit_expiry ON audit(created_at);

-- A missing row never reopens registration. Only the initial migration creates it.
CREATE TABLE setup (
  id INTEGER PRIMARY KEY CHECK(id=1),
  digest TEXT,
  etag TEXT,
  expires INTEGER NOT NULL DEFAULT 0,
  claimed_at INTEGER,
  purged_at INTEGER
) STRICT;
INSERT INTO setup(id) VALUES(1);
