import { randomUUID } from "node:crypto";
import type { z } from "zod";
import type { Database } from "../db.js";
import type { Claim, ResearchScope } from "../hosting/jobs.js";
import type { reference } from "../hosting/library.js";

const selected = "workspace=?1 AND connection_id=?2 AND project_id IS ?3 AND id=?4 AND expires_at>unixepoch()";

function keys(scope: ResearchScope, id: string) {
  return [scope.workspace, scope.connectionId, scope.projectId ?? null, id];
}

export class D1Jobs {
  constructor(private readonly db: Database) {}

  start(scope: ResearchScope, requestId: string, query: string) {
    return this.db.query(`
      INSERT INTO research_jobs(workspace,connection_id,project_id,request_id,query,id) VALUES(?1,?2,?3,?4,?5,?6)
      ON CONFLICT(connection_id,request_id) DO UPDATE SET request_id=excluded.request_id
        WHERE research_jobs.workspace=excluded.workspace AND research_jobs.query=excluded.query
          AND research_jobs.project_id IS excluded.project_id AND research_jobs.expires_at>unixepoch()
      RETURNING id,state`, [...keys(scope, requestId), query, randomUUID()]);
  }

  cancel(scope: ResearchScope, id: string) {
    return this.db.query(`UPDATE research_jobs SET state='cancelled',lease=NULL
      WHERE ${selected} AND state IN ('queued','running') RETURNING id,state`, keys(scope, id));
  }

  read(scope: ResearchScope, id: string) {
    return this.db.query(`SELECT id,state FROM research_jobs WHERE ${selected}`, keys(scope, id));
  }

  matches(scope: ResearchScope, id: string, after: string, limit: number) {
    return this.db.query(`
      SELECT item_id AS id,version,evidence_id AS evidenceId,occurrence_id AS occurrenceId
      FROM research_matches WHERE job_id IN (SELECT id FROM research_jobs WHERE ${selected} AND state='completed')
        AND item_id>?5 ORDER BY item_id LIMIT ?6`, [...keys(scope, id), after, limit]);
  }

  async recover() {
    const [, due] = await this.db.batch([
      { text: "DELETE FROM research_jobs WHERE expires_at<=unixepoch()" },
      { text: `SELECT id FROM research_jobs WHERE state IN ('queued','running') AND due_at<=unixepoch()
        ORDER BY due_at LIMIT 50` },
    ]);
    return due;
  }

  claim(id: string) {
    return this.db.query(`
      UPDATE research_jobs SET state='running',lease=?2,due_at=unixepoch()+120,attempt=attempt+1
      WHERE id=?1 AND state IN ('queued','running') AND due_at<=unixepoch() AND expires_at>unixepoch()
      RETURNING id,workspace,connection_id AS connectionId,project_id AS projectId,query,state,attempt,lease,
        (SELECT max(item_id) FROM research_matches WHERE job_id=?1) AS after`, [id, randomUUID()]);
  }

  settle(job: Claim, next: "queued" | "failed", delay: number) {
    return this.db.query(`UPDATE research_jobs SET state=?3,lease=NULL,due_at=unixepoch()+?4
      WHERE id=?1 AND lease=?2 AND due_at>unixepoch() AND expires_at>unixepoch() RETURNING id`,
    [job.id, job.lease, next, delay]);
  }

  async complete(job: Claim, matches: z.infer<typeof reference>[], more: boolean) {
    // changes() reads the preceding UPDATE in this atomic batch. A stale lease cannot write any matches.
    const [owned] = await this.db.batch([
      { text: `UPDATE research_jobs SET state=?3,lease=NULL,attempt=0,due_at=unixepoch()
          WHERE id=?1 AND lease=?2 AND due_at>unixepoch() AND expires_at>unixepoch() RETURNING id`,
        params: [job.id, job.lease, more ? "queued" : "completed"] },
      { text: `INSERT INTO research_matches(job_id,item_id,version,evidence_id,occurrence_id)
          SELECT ?1,value->>'id',value->>'version',value->>'evidenceId',value->>'occurrenceId'
          FROM json_each(?2) WHERE changes()=1`,
        params: [job.id, JSON.stringify(matches)] },
    ]);
    return owned.length > 0;
  }
}
