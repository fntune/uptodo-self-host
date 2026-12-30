import { z } from "zod";
import { itemRead } from "../d1/item-write.js";
import { parseD1Item } from "../d1/items.js";
import { D1Library } from "../d1/library.js";
import { searchLibrary } from "../d1/search.js";
import type { Connection } from "../db.js";
import { CloudItem, ID, Kind, plainExcerptOptions } from "../items.js";
import { currentEvidence, evidenceId, joinedEvidence } from "../enrichment/evidence.js";
import { coverage } from "../enrichment/model.js";

export interface ListFilters { after?: string; project?: string; tasks?: boolean; projectsOnly?: boolean }
export interface LibraryScope { workspace: string; projectId?: string }
export const reference = z.object({
  id: ID, version: z.coerce.number().int().positive(),
  evidenceId: evidenceId.nullable(), occurrenceId: z.uuid().nullable(),
});
const match = reference.extend({ title: z.string(), kind: Kind, snippet: z.string() });
export const contextItem = z.object({
  id: ID, kind: Kind, title: z.string(), version: z.coerce.number().int().positive(),
  text: z.string(), truncated: z.boolean(), tags: z.array(z.string()),
  sourceId: z.string().max(128).nullable(), sourceUrl: z.string().nullable(),
  evidence: z.array(z.object({ id: evidenceId, coverage, excerpt: z.string() })),
});
const visible = `i.workspace=$1 AND NOT i.deleted
  AND (g.state IS NULL OR g.state='active')
  AND (CAST($2 AS TEXT) IS NULL OR i.fields->>'project'=$2 OR (i.id=$2 AND i.kind='project'))`;
const itemJoin = "FROM cloud_items i LEFT JOIN cloud_grants g ON g.workspace=i.workspace AND g.item_id=i.id";

// Limit after checking visibility. A project with many matches in other projects still gets full pages.
export class Library {
  private readonly d1?: D1Library;
  constructor(private readonly db: Connection, private readonly scope: LibraryScope) {
    if (db.d1) this.d1 = new D1Library(db, scope);
  }
  private get keys() { return [this.scope.workspace, this.scope.projectId ?? null]; }

  async get(id: string) {
    const [row] = await itemRead(this.db, `SELECT i.id,i.kind,i.fields,i.version,i.deleted ${itemJoin}
      WHERE ${visible} AND i.id=$3`, [...this.keys, id]);
    if (!row) return undefined;
    return this.d1 ? parseD1Item(row) : CloudItem.parse(row);
  }

  async list(limit: number, filters: ListFilters = {}) {
    if (this.d1) return this.d1.list(limit, filters);
    const rows = await this.db.query(`SELECT i.id,i.kind,i.fields-'body'-'prompt'-'answer' AS fields,i.version,i.deleted ${itemJoin}
      WHERE ${visible} AND i.id>$3 AND ($4::text IS NULL OR i.fields->>'project'=$4)
      AND (NOT $5::boolean OR (i.kind='task' AND i.fields->>'status' IS DISTINCT FROM 'done'
        AND i.fields->>'archived' IS DISTINCT FROM 'true')) AND (NOT $7::boolean OR i.kind='project') ORDER BY i.id LIMIT $6`,
    [...this.keys, filters.after ?? "", filters.project ?? null, filters.tasks ?? false, limit, filters.projectsOnly ?? false]);
    return z.array(CloudItem).parse(rows);
  }

  async related(id: string, limit: number, after = "") {
    const position = this.d1 ? "instr" : "strpos";
    const rows = await itemRead(this.db, `
      WITH available AS NOT MATERIALIZED (
        SELECT i.id,i.kind,i.fields ${itemJoin} WHERE ${visible}
      ), source AS (SELECT * FROM available WHERE id=$3),
      edges AS (
        SELECT CASE WHEN fields->>'sourceId'=$3 THEN fields->>'targetId' ELSE fields->>'sourceId' END AS id
        FROM available WHERE kind='relation' AND (fields->>'sourceId'=$3 OR fields->>'targetId'=$3)
      )
      SELECT a.id,a.kind,coalesce(a.fields->>'title','Untitled') AS title
      FROM available a CROSS JOIN source s
      WHERE a.id<>s.id AND a.kind<>'relation' AND a.id>$4 AND (
        a.fields->>'sourceId'=s.id OR a.fields->>'targetId'=s.id OR a.fields->>'project'=s.id
        OR s.fields->>'sourceId'=a.id OR s.fields->>'targetId'=a.id OR s.fields->>'project'=a.id
        OR a.id IN (SELECT id FROM edges)
        OR ${position}(lower(a.fields->>'body'),'[['||lower(nullif(s.fields->>'title',''))||']]')>0
        OR ${position}(lower(s.fields->>'body'),'[['||lower(nullif(a.fields->>'title',''))||']]')>0
      ) ORDER BY a.id LIMIT $5`, [...this.keys, id, after, limit]);
    return z.array(z.object({ id: ID, kind: Kind, title: z.string() })).parse(rows);
  }

  async context(project: string, limit: number, after = "") {
    // Return the brief and each page in one snapshot. Keep long documents and media out of the response.
    const rows = this.d1 ? await this.d1.context(project, limit, after) : await this.db.query(`
      WITH selected AS (
        SELECT i.id,i.workspace,i.kind,i.fields,i.version,g.epoch ${itemJoin}
        WHERE ${visible} AND (
          (i.id=$3 AND i.kind='project') OR (i.id<>$3 AND i.fields->>'project'=$3 AND i.id>$4))
        ORDER BY (i.id=$3) DESC,i.id LIMIT $5
      )
      SELECT i.id,i.kind,i.version,coalesce(i.fields->>'title','Untitled') AS title,
        left(coalesce(i.fields->>'body',''),1600) AS text,
        length(coalesce(i.fields->>'body',''))>1600 AS truncated,coalesce(i.fields->'tags','[]'::jsonb) AS tags,
        nullif(i.fields->>'sourceId','') AS "sourceId",i.fields->>'url' AS "sourceUrl",
        coalesce((SELECT jsonb_agg(revision) FROM (
          SELECT e.id,e.coverage,left(e.body,400) AS excerpt FROM cloud_evidence e
          WHERE e.workspace=i.workspace AND e.item_id=i.id AND e.epoch=i.epoch AND (${currentEvidence})
          ORDER BY e.fetched_at DESC,e.id LIMIT 3
        ) revision),'[]'::jsonb) AS evidence
      FROM selected i ORDER BY (i.id=$3) DESC,i.id`, [...this.keys, project, after, limit + 2]);
    const [brief, ...items] = z.array(contextItem).parse(rows);
    if (!brief || brief.id !== project || brief.kind !== "project") throw new Error("Project unavailable.");
    const page = items.slice(0, limit);
    return { brief, items: page, nextCursor: items.length > limit ? page.at(-1)?.id : undefined };
  }

  async search(query: string, limit: number, after = "") {
    const rows = this.d1 ? await searchLibrary(this.db, this.scope, query, limit, after) : await this.db.query(`
      WITH terms AS (SELECT websearch_to_tsquery('english',$3) english,websearch_to_tsquery('simple',$3) simple),
      hits AS (
        SELECT i.id,i.version,NULL::text AS "evidenceId",NULL::uuid AS "occurrenceId",
          coalesce(nullif(i.fields->>'body',''),i.fields->>'title','') AS body,0 AS priority
        ${itemJoin} CROSS JOIN terms
        WHERE ${visible} AND i.id>$4 AND i.search @@ terms.english
        UNION ALL
        SELECT i.id,i.version,e.id,NULL,coalesce(nullif(e.body,''),e.metadata->>'description',e.metadata->>'title',''),2
        FROM cloud_evidence e ${joinedEvidence} CROSS JOIN terms
        WHERE ${visible} AND i.id>$4 AND e.search @@ terms.simple AND (${currentEvidence})
        UNION ALL
        SELECT i.id,i.version,NULL,o.id,notes.body,1
        ${itemJoin} JOIN cloud_capture_occurrences o ON o.workspace=i.workspace AND o.item_id=i.id
        CROSS JOIN LATERAL (SELECT coalesce(o.payload->>'userNote','') || ' ' || coalesce(o.payload->>'suppliedText','') AS body) notes
        CROSS JOIN terms WHERE ${visible} AND g.state='active' AND i.id>$4 AND to_tsvector('simple',notes.body) @@ terms.simple
      ), selected AS (
        SELECT DISTINCT ON (id) * FROM hits ORDER BY id,priority DESC,"evidenceId","occurrenceId" LIMIT $5
      )
      SELECT s.id,s.version,s."evidenceId",s."occurrenceId",i.kind,coalesce(i.fields->>'title','Untitled') AS title,
        ts_headline('english',s.body,terms.english,'${plainExcerptOptions}') AS snippet
      FROM selected s JOIN cloud_items i ON i.id=s.id AND i.workspace=$1 CROSS JOIN terms ORDER BY s.id`,
    [...this.keys, query, after, limit]);
    return z.array(match).parse(rows);
  }

  async occurrence(id: string, occurrenceId: string) {
    const [row] = await itemRead(this.db, `SELECT coalesce(o.payload->>'userNote','') || $5 ||
      coalesce(o.payload->>'suppliedText','') AS text ${itemJoin}
      JOIN cloud_capture_occurrences o ON o.workspace=i.workspace AND o.item_id=i.id
      WHERE ${visible} AND g.state='active' AND i.id=$3 AND o.id=$4`, [...this.keys, id, occurrenceId, "\n"]);
    return row ? z.string().parse(row.text) : undefined;
  }

  // A job stores references only. Recheck the source, version and sharing grant at delivery.
  async resolve(refs: z.infer<typeof reference>[]) {
    if (!refs.length) return [];
    const rows = this.d1 ? await this.d1.resolve(refs) : await this.db.query(`
      SELECT i.id,i.version,i.kind,coalesce(i.fields->>'title','Untitled') AS title,
        r."evidenceId",r."occurrenceId",left(coalesce(nullif(e.body,''),e.metadata->>'description',e.metadata->>'title',
          nullif(concat_ws(' ',o.payload->>'userNote',o.payload->>'suppliedText'),''),i.fields->>'body',i.fields->>'title',''),400) AS snippet
      ${itemJoin}
      JOIN jsonb_to_recordset($3::jsonb) AS r(id text,version bigint,"evidenceId" text,"occurrenceId" uuid)
        ON i.id=r.id AND i.version=r.version
      LEFT JOIN cloud_evidence e ON e.workspace=i.workspace AND e.item_id=i.id AND e.epoch=g.epoch AND e.id=r."evidenceId"
      LEFT JOIN cloud_capture_occurrences o ON o.workspace=i.workspace AND o.item_id=i.id AND o.id=r."occurrenceId"
      WHERE ${visible} AND (r."evidenceId" IS NULL OR (e.id IS NOT NULL AND (${currentEvidence})))
        AND (r."occurrenceId" IS NULL OR (g.state='active' AND o.id IS NOT NULL)) ORDER BY i.id`,
    [...this.keys, JSON.stringify(refs)]);
    return z.array(match).parse(rows);
  }
}
