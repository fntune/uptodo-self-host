import type { z } from "zod";
import type { Connection } from "../db.js";
import { currentEvidence } from "../enrichment/evidence.js";
import type { LibraryScope, ListFilters, reference } from "../hosting/library.js";
import { d1Json, parseD1Item } from "./items.js";
import { itemJoin, visible } from "./search.js";

export class D1Library {
  constructor(private readonly db: Connection, private readonly scope: LibraryScope) {}
  private get keys() { return [this.scope.workspace, this.scope.projectId ?? null]; }

  async list(limit: number, filters: ListFilters) {
    const rows = await this.db.query(`SELECT i.id,i.kind,json_remove(i.fields,'$.body','$.prompt','$.answer') AS fields,
      i.version,i.deleted ${itemJoin}
      WHERE ${visible} AND i.id>?3 AND (?4 IS NULL OR i.fields->>'project'=?4)
        AND (NOT ?5 OR (i.kind='task' AND i.fields->>'status' IS NOT 'done' AND i.fields->>'archived' IS NOT 1))
        AND (NOT ?6 OR i.kind='project') ORDER BY i.id LIMIT ?7`,
    [...this.keys, filters.after ?? "", filters.project ?? null, Number(!!filters.tasks), Number(!!filters.projectsOnly), limit]);
    return rows.map(parseD1Item);
  }

  async context(project: string, limit: number, after: string) {
    const rows = await this.db.query(`
      WITH selected AS (
        SELECT i.id,i.workspace,i.kind,i.fields,i.version,g.epoch ${itemJoin}
        WHERE ${visible} AND (
          (i.id=?3 AND i.kind='project') OR (i.id<>?3 AND i.fields->>'project'=?3 AND i.id>?4))
        ORDER BY (i.id=?3) DESC,i.id LIMIT ?5
      )
      SELECT i.id,i.kind,i.version,coalesce(i.fields->>'title','Untitled') AS title,
        substr(coalesce(i.fields->>'body',''),1,1600) AS text,
        length(coalesce(i.fields->>'body',''))>1600 AS truncated,coalesce(i.fields->'tags','[]') AS tags,
        nullif(i.fields->>'sourceId','') AS sourceId,i.fields->>'url' AS sourceUrl,
        (SELECT json_group_array(json_object('id',id,'coverage',json(coverage),'excerpt',excerpt)) FROM (
          SELECT e.id,e.coverage,substr(e.body,1,400) AS excerpt FROM cloud_evidence e
          WHERE e.workspace=i.workspace AND e.item_id=i.id AND e.epoch=i.epoch AND (${currentEvidence})
          ORDER BY e.fetched_at DESC,e.id LIMIT 3
        )) AS evidence
      FROM selected i ORDER BY (i.id=?3) DESC,i.id`, [...this.keys, project, after, limit + 2]);
    return rows.map(row => ({
      ...row, tags: d1Json(row.tags), truncated: row.truncated === 1, evidence: d1Json(row.evidence),
    }));
  }

  resolve(refs: z.infer<typeof reference>[]) {
    return this.db.query(`
      WITH refs AS (
        SELECT value->>'id' AS id,value->>'version' AS version,value->>'evidenceId' AS evidenceId,
          value->>'occurrenceId' AS occurrenceId FROM json_each(?3)
      )
      SELECT i.id,i.version,i.kind,coalesce(i.fields->>'title','Untitled') AS title,
        r.evidenceId,r.occurrenceId,substr(coalesce(nullif(e.body,''),e.metadata->>'description',e.metadata->>'title',
          nullif(trim(coalesce(o.payload->>'userNote','') || ' ' || coalesce(o.payload->>'suppliedText','')),''),
          i.fields->>'body',i.fields->>'title',''),1,400) AS snippet
      ${itemJoin} JOIN refs r ON i.id=r.id AND i.version=r.version
      LEFT JOIN cloud_evidence e ON e.workspace=i.workspace AND e.item_id=i.id AND e.epoch=g.epoch AND e.id=r.evidenceId
      LEFT JOIN cloud_capture_occurrences o ON o.workspace=i.workspace AND o.item_id=i.id AND o.id=r.occurrenceId
      WHERE ${visible} AND (r.evidenceId IS NULL OR (e.id IS NOT NULL AND (${currentEvidence})))
        AND (r.occurrenceId IS NULL OR (g.state='active' AND o.id IS NOT NULL)) ORDER BY i.id`,
    [...this.keys, JSON.stringify(refs)]);
  }
}
