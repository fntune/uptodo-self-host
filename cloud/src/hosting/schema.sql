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
