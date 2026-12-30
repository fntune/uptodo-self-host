import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { ID } from "@uptodo/protocol";
import type { Database } from "../db.js";
import { itemRead } from "../d1/item-write.js";
import type { Retrieval, SourceEvidence } from "./model.js";
import { workspaceWriteLock } from "../items.js";

const maxAttempts = 5;
const leaseSeconds = 45;
const lease = z.object({
  id: z.uuid(),
  workspace: ID,
  itemId: ID,
  epoch: z.coerce.number().int().positive(),
  sourceUrl: z.string(),
  token: z.uuid(),
  attempt: z.number().int().positive(),
});
export type LeasedJob = z.infer<typeof lease>;

export const activeGrant = `
  JOIN cloud_items i ON i.workspace=j.workspace AND i.id=j.item_id
    AND NOT i.deleted AND i.fields->>'url'=j.source_url
  JOIN cloud_grants g ON g.workspace=j.workspace AND g.item_id=j.item_id
    AND g.epoch=j.epoch AND g.state='active'
`;

const d1Lease = `SELECT j.id FROM cloud_enrichment_jobs j ${activeGrant}
  WHERE j.id=?1 AND j.workspace=?2 AND j.state='running' AND j.lease_token=?3
    AND j.lease_until>unixepoch()`;

const jobStatus = z.object({
  state: z.enum(["queued", "running", "retryable", "complete", "unavailable"]),
  attempt: z.number().int().nonnegative(),
  availableAt: z.coerce.date(),
  evidenceId: z.string().nullable(),
  reason: z.string().nullable(),
});

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export class EnrichmentJobs {
  constructor(private readonly db: Database) {}

  async claim(): Promise<LeasedJob | undefined> {
    if (this.db.d1) {
      const [, claimed] = await this.db.batch([
        {
          text: `UPDATE cloud_enrichment_jobs SET state='unavailable',reason='unreachable',
            lease_token=NULL,lease_until=NULL,updated_at=unixepoch()
            WHERE state='running' AND lease_until<=unixepoch() AND attempt>=?1`,
          params: [maxAttempts],
        },
        {
          text: `UPDATE cloud_enrichment_jobs SET state='running',attempt=attempt+1,
              lease_token=?1,lease_until=unixepoch()+?2,updated_at=unixepoch()
            WHERE id=(SELECT j.id FROM cloud_enrichment_jobs j ${activeGrant}
              WHERE (j.state IN ('queued','retryable') AND j.available_at<=unixepoch())
                 OR (j.state='running' AND j.lease_until<=unixepoch() AND j.attempt<?3)
              ORDER BY j.available_at,j.id LIMIT 1)
            RETURNING id,workspace,item_id AS itemId,epoch,source_url AS sourceUrl,lease_token AS token,attempt`,
          params: [randomUUID(), leaseSeconds, maxAttempts],
        },
      ]);
      return claimed[0] ? lease.parse(claimed[0]) : undefined;
    }
    const [, claimed] = await this.db.batch([
      {
        text: `UPDATE cloud_enrichment_jobs
          SET state='unavailable', reason='unreachable', lease_token=NULL, lease_until=NULL, updated_at=now()
          WHERE state='running' AND lease_until<=now() AND attempt >= $1`,
        params: [maxAttempts],
      },
      {
        text: `WITH candidate AS (
          SELECT j.id FROM cloud_enrichment_jobs j ${activeGrant}
          WHERE (j.state IN ('queued','retryable') AND j.available_at<=now())
             OR (j.state='running' AND j.lease_until<=now() AND j.attempt < $3)
          ORDER BY j.available_at,j.id LIMIT 1 FOR UPDATE OF j SKIP LOCKED
        )
        UPDATE cloud_enrichment_jobs j
        SET state='running', attempt=attempt+1, lease_token=$1::uuid,
            lease_until=now()+$2::integer*interval '1 second', updated_at=now()
        FROM candidate WHERE j.id=candidate.id
        RETURNING j.id,j.workspace,j.item_id AS "itemId",j.epoch,j.source_url AS "sourceUrl",
                  j.lease_token AS token,j.attempt`,
        params: [randomUUID(), leaseSeconds, maxAttempts],
      },
    ]);
    return claimed?.[0] ? lease.parse(claimed[0]) : undefined;
  }

  async authorized(job: LeasedJob): Promise<boolean> {
    const rows = await this.db.query(this.db.d1 ? d1Lease : `SELECT j.id FROM cloud_enrichment_jobs j ${activeGrant}
      WHERE j.id=$1::uuid AND j.workspace=$2 AND j.state='running' AND j.lease_token=$3::uuid
        AND j.lease_until>now()`, [job.id, job.workspace, job.token]);
    return rows.length === 1;
  }

  async settle(job: LeasedJob, result: Retrieval): Promise<boolean> {
    if (result.kind === "retry") {
      const delay = Math.max(result.delaySeconds ?? 0, 15 * 2 ** (job.attempt - 1));
      if (job.attempt < maxAttempts && delay <= 30 * 86_400) return this.retryLater(job, result.reason, delay);
      return this.commit(job, {
        adapter: "article:v1", body: "", metadata: {}, coverage: { kind: "unavailable", reason: result.reason },
      });
    }
    return this.commit(job, result.evidence);
  }

  async status(workspace: string, itemId: string) {
    const [row] = await itemRead(this.db, `SELECT j.state,j.attempt,j.available_at AS "availableAt",
      j.evidence_id AS "evidenceId",j.reason FROM cloud_enrichment_jobs j ${activeGrant}
      WHERE j.workspace=$1 AND j.item_id=$2`, [workspace, itemId]);
    if (!row) return;
    return jobStatus.parse(this.db.d1 ? { ...row, availableAt: z.number().parse(row.availableAt) * 1000 } : row);
  }

  async requeue(workspace: string, itemId: string): Promise<boolean> {
    if (this.db.d1) {
      const changed = await this.db.query(`INSERT INTO cloud_enrichment_jobs(workspace,item_id,epoch,source_url)
        SELECT i.workspace,i.id,g.epoch,i.fields->>'url'
        FROM cloud_items i JOIN cloud_grants g ON g.workspace=i.workspace AND g.item_id=i.id AND g.state='active'
        WHERE i.workspace=?1 AND i.id=?2 AND NOT i.deleted AND i.kind='resource'
          AND (i.fields->>'url' LIKE 'https://%' OR i.fields->>'url' LIKE 'http://%')
        ON CONFLICT (workspace,item_id,epoch,source_url) DO UPDATE SET
          state='queued',attempt=0,available_at=unixepoch(),reason=NULL,updated_at=unixepoch()
        WHERE cloud_enrichment_jobs.state IN ('complete','unavailable')
          OR (cloud_enrichment_jobs.state='retryable' AND cloud_enrichment_jobs.available_at<=unixepoch())
        RETURNING id`, [workspace, itemId]);
      return changed.length === 1;
    }
    const [, changed] = await this.db.batch([
      { text: workspaceWriteLock, params: [workspace] },
      {
        text: `INSERT INTO cloud_enrichment_jobs(workspace,item_id,epoch,source_url)
          SELECT i.workspace,i.id,g.epoch,i.fields->>'url'
          FROM cloud_items i JOIN cloud_grants g ON g.workspace=i.workspace AND g.item_id=i.id AND g.state='active'
          WHERE i.workspace=$1 AND i.id=$2 AND NOT i.deleted AND i.kind='resource' AND i.fields->>'url' ~ '^https?://'
          ON CONFLICT (workspace,item_id,epoch,source_url) DO UPDATE
            SET state='queued', attempt=0, available_at=now(), reason=NULL, updated_at=now()
            WHERE cloud_enrichment_jobs.state IN ('complete','unavailable')
              OR (cloud_enrichment_jobs.state='retryable' AND cloud_enrichment_jobs.available_at<=now())
          RETURNING id`,
        params: [workspace, itemId],
      },
    ]);
    return changed?.length === 1;
  }

  private async retryLater(job: LeasedJob, reason: string, delaySeconds: number): Promise<boolean> {
    if (this.db.d1) {
      const changed = await this.db.query(`UPDATE cloud_enrichment_jobs SET state='retryable',reason=?4,
        available_at=unixepoch()+?5,lease_token=NULL,lease_until=NULL,updated_at=unixepoch()
        WHERE id=(${d1Lease}) RETURNING id`, [job.id, job.workspace, job.token, reason, Math.ceil(delaySeconds)]);
      return changed.length === 1;
    }
    const [, changed] = await this.db.batch([
      { text: workspaceWriteLock, params: [job.workspace] },
      {
        text: `WITH allowed AS (${this.lockedJob})
          UPDATE cloud_enrichment_jobs j SET state='retryable', reason=$4, available_at=now()+$5::integer*interval '1 second',
            lease_token=NULL, lease_until=NULL, updated_at=now()
          FROM allowed WHERE j.id=allowed.id RETURNING j.id`,
        params: [job.id, job.workspace, job.token, reason, Math.ceil(delaySeconds)],
      },
    ]);
    return changed?.length === 1;
  }

  private get lockedJob() {
    return `SELECT j.id,j.workspace,j.item_id,j.epoch,j.source_url FROM cloud_enrichment_jobs j ${activeGrant}
      WHERE j.id=$1::uuid AND j.workspace=$2 AND j.state='running' AND j.lease_token=$3::uuid
        AND j.lease_until>now() FOR UPDATE OF j`;
  }

  private async commit(job: LeasedJob, evidence: SourceEvidence): Promise<boolean> {
    const fingerprint = hash([evidence.adapter, evidence.body, evidence.metadata, evidence.coverage]);
    const evidenceId = hash([job.workspace, job.itemId, job.epoch, job.sourceUrl, fingerprint]);
    const outcome = evidence.coverage.kind === "unavailable"
      ? { state: "unavailable", reason: evidence.coverage.reason }
      : { state: "complete", reason: null };
    if (this.db.d1) {
      // Only the current lease can publish a content ID. Store its matching
      // evidence in the same batch so readers never observe an incomplete result.
      const [changed] = await this.db.batch([
        {
          text: `UPDATE cloud_enrichment_jobs SET state=?4,reason=?5,evidence_id=?6,
            lease_token=NULL,lease_until=NULL,updated_at=unixepoch()
            WHERE id=(${d1Lease}) RETURNING id`,
          params: [job.id, job.workspace, job.token, outcome.state, outcome.reason, evidenceId],
        },
        {
          text: `INSERT INTO cloud_evidence(workspace,item_id,epoch,source_url,id,adapter,fingerprint,body,metadata,coverage)
            SELECT j.workspace,j.item_id,j.epoch,j.source_url,j.evidence_id,?4,?5,?6,?7,?8
            FROM cloud_enrichment_jobs j ${activeGrant}
            WHERE j.id=?1 AND j.workspace=?2 AND j.evidence_id=?3 AND j.state IN ('complete','unavailable')
            ON CONFLICT(workspace,id) DO NOTHING`,
          params: [job.id, job.workspace, evidenceId, evidence.adapter, fingerprint, evidence.body,
            JSON.stringify(evidence.metadata), JSON.stringify(evidence.coverage)],
        },
      ]);
      return changed.length === 1;
    }
    const [, changed] = await this.db.batch([
      { text: workspaceWriteLock, params: [job.workspace] },
      {
        text: `WITH allowed AS MATERIALIZED (${this.lockedJob}),
          stored AS (
            INSERT INTO cloud_evidence(workspace,item_id,epoch,source_url,id,adapter,fingerprint,body,metadata,coverage)
            SELECT workspace,item_id,epoch,source_url,$4,$5,$6,$7,$8::jsonb,$9::jsonb FROM allowed
            ON CONFLICT (workspace,id) DO NOTHING
          )
          UPDATE cloud_enrichment_jobs j SET state=$10, reason=$11, evidence_id=$4,
            lease_token=NULL, lease_until=NULL, updated_at=now()
          FROM allowed WHERE j.id=allowed.id RETURNING j.id`,
        params: [job.id, job.workspace, job.token, evidenceId, evidence.adapter, fingerprint,
          evidence.body, JSON.stringify(evidence.metadata), JSON.stringify(evidence.coverage), outcome.state, outcome.reason],
      },
    ]);
    return changed?.length === 1;
  }
}
