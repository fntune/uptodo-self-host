CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS cloud_evidence_embeddings (
  workspace text NOT NULL,
  evidence_id text NOT NULL,
  profile text NOT NULL,
  chunk integer NOT NULL CHECK (chunk >= 0),
  input_hash text NOT NULL,
  embedding vector,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  ready_at timestamptz NOT NULL,
  lease_token uuid,
  PRIMARY KEY (workspace,evidence_id,profile,chunk,input_hash),
  FOREIGN KEY (workspace,evidence_id) REFERENCES cloud_evidence(workspace,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS cloud_evidence_embeddings_lookup
  ON cloud_evidence_embeddings(workspace,profile) WHERE embedding IS NOT NULL;
