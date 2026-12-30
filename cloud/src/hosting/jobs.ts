import { randomUUID } from "node:crypto";
import { z } from "zod";
import { runDurableJob, parseJobWakeup, type JobWakeup } from "../../vendor/fntune/portable.js";
import { D1Jobs } from "../d1/jobs.js";
import type { Database } from "../db.js";
import { connectionActive } from "../accounts.js";
import { ID } from "../items.js";
import { Library, reference, type LibraryScope } from "./library.js";

export type Wakeup = (message: JobWakeup, delaySeconds?: number) => Promise<void>;
export interface ResearchScope extends LibraryScope { connectionId: string }
const state = z.enum(["queued", "running", "completed", "failed", "cancelled"]);
const status = z.object({ id: z.uuid(), state });
const claim = status.extend({
  workspace: ID, projectId: ID.nullable(), connectionId: z.uuid(), lease: z.uuid(),
  attempt: z.number().int().positive(), query: z.string(), after: ID.nullable(),
});
export type Claim = z.infer<typeof claim>;
const pageSize = 50;
const selected = "workspace=$1 AND connection_id=$2 AND project_id IS NOT DISTINCT FROM $3 AND id=$4 AND expires_at>now()";

function keys(scope: ResearchScope, id: string) {
  return [scope.workspace, scope.connectionId, scope.projectId ?? null, id];
}

export class Research {
  private readonly d1?: D1Jobs;
  constructor(private readonly db: Database, private readonly wake: Wakeup) {
    if (db.d1) this.d1 = new D1Jobs(db);
  }

  async start(scope: ResearchScope, requestId: string, query: string) {
    const [row] = this.d1 ? await this.d1.start(scope, requestId, query) : await this.db.query(`
      INSERT INTO research_jobs(workspace,connection_id,project_id,request_id,query) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT (connection_id,request_id) DO UPDATE SET request_id=excluded.request_id
        WHERE research_jobs.workspace=excluded.workspace AND research_jobs.query=excluded.query
          AND research_jobs.project_id IS NOT DISTINCT FROM excluded.project_id AND research_jobs.expires_at>now()
      RETURNING id,state`, [...keys(scope, requestId), query]);
    if (!row) throw new Error("Use a new request ID for a different or expired search.");
    const job = status.parse(row);
    if (job.state === "queued") await this.send(job.id);
    return job;
  }

  async cancel(scope: ResearchScope, jobId: string) {
    const [row] = this.d1 ? await this.d1.cancel(scope, jobId) : await this.db.query(`UPDATE research_jobs SET state='cancelled',lease=NULL
      WHERE ${selected} AND state IN ('queued','running') RETURNING id,state`, keys(scope, jobId));
    return row ? status.parse(row) : this.read(scope, jobId);
  }

  async read(scope: ResearchScope, jobId: string, after = "") {
    const params = keys(scope, jobId);
    const [row] = this.d1 ? await this.d1.read(scope, jobId) : await this.db.query(`SELECT id,state FROM research_jobs WHERE ${selected}`, params);
    if (!row) throw new Error("Research unavailable.");
    const job = status.parse(row);
    if (job.state !== "completed") return job;
    const refs = z.array(reference).parse(this.d1 ? await this.d1.matches(scope, jobId, after, pageSize + 1) : await this.db.query(`
      SELECT item_id AS id,version,evidence_id AS "evidenceId",occurrence_id AS "occurrenceId"
      FROM research_matches WHERE job_id IN (SELECT id FROM research_jobs WHERE ${selected})
        AND item_id>$5 ORDER BY item_id LIMIT $6`, [...params, after, pageSize + 1]));
    const page = refs.slice(0, pageSize);
    const results = await new Library(this.db, scope).resolve(page);
    return { ...job, results, omitted: page.length - results.length, nextCursor: refs.length > pageSize ? page.at(-1)?.id : undefined };
  }

  private send(jobId: string, delaySeconds = 0) {
    return this.wake({ jobId, deliveryId: randomUUID() }, delaySeconds);
  }

  // A committed job survives an interrupted queue send. Scheduled maintenance republishes it.
  async recover() {
    if (!this.d1) await this.db.query("DELETE FROM research_jobs WHERE expires_at<=now()");
    const due = z.array(z.object({ id: z.uuid() })).parse(this.d1 ? await this.d1.recover() : await this.db.query(`
      SELECT id FROM research_jobs WHERE state IN ('queued','running') AND due_at<=now() ORDER BY due_at LIMIT 50`));
    await Promise.all(due.map(job => this.send(job.id)));
    return due.length;
  }

  private async claim(id: string) {
    const [row] = this.d1 ? await this.d1.claim(id) : await this.db.query(`
      UPDATE research_jobs SET state='running',lease=gen_random_uuid(),due_at=now()+interval '2 minutes',attempt=attempt+1
      WHERE id=$1 AND state IN ('queued','running') AND due_at<=now() AND expires_at>now()
      RETURNING id,workspace,connection_id AS "connectionId",project_id AS "projectId",query,state,attempt,lease,
        (SELECT max(item_id) FROM research_matches WHERE job_id=$1) AS after`, [id]);
    return row ? claim.parse(row) : null;
  }

  private async settle(job: Claim, next: "queued" | "failed", delay: number) {
    const rows = this.d1 ? await this.d1.settle(job, next, delay) : await this.db.query(`UPDATE research_jobs SET state=$3,lease=NULL,due_at=now()+$4*interval '1 second'
      WHERE id=$1 AND lease=$2 AND due_at>now() RETURNING id`, [job.id, job.lease, next, delay]);
    if (rows.length && next === "queued") await this.send(job.id, delay);
  }

  async consume(body: unknown) {
    const { jobId } = parseJobWakeup(body);
    return runDurableJob<Claim, z.infer<typeof reference>[]>(z.uuid().parse(jobId), {
      maxAttempts: 3, timeoutMs: 45000,
      claim: id => this.claim(id),
      authorize: job => connectionActive(this.db, job.connectionId, job.workspace, job.projectId ?? undefined, "uptodo:write"),
      execute: async (job, signal) => {
        const library = new Library(this.db, { workspace: job.workspace, projectId: job.projectId ?? undefined });
        const matches = await library.search(job.query, pageSize + 1, job.after ?? "");
        signal.throwIfAborted();
        return matches.map(match => reference.parse(match));
      },
      complete: async (job, matches) => {
        const more = matches.length > pageSize;
        const page = matches.slice(0, pageSize);
        const saved = this.d1 ? await this.d1.complete(job, page, more) : await this.db.transaction(async tx => {
          const owned = await tx.query(`UPDATE research_jobs SET state=$3,lease=NULL,attempt=0,due_at=now()
            WHERE id=$1 AND lease=$2 AND due_at>now() AND expires_at>now() RETURNING id`,
          [job.id, job.lease, more ? "queued" : "completed"]);
          if (!owned.length) return false;
          await tx.query(`INSERT INTO research_matches(job_id,item_id,version,evidence_id,occurrence_id)
            SELECT $1,id,version,"evidenceId","occurrenceId" FROM jsonb_to_recordset($2::jsonb)
              AS r(id text,version bigint,"evidenceId" text,"occurrenceId" uuid)`,
          [job.id, JSON.stringify(page)]);
          return true;
        });
        if (saved && more) await this.send(job.id);
      },
      fail: job => this.settle(job, "failed", 0),
      retry: job => this.settle(job, "queued", 10 * job.attempt),
      shouldRetry: error => !(error instanceof z.ZodError),
    });
  }
}
