import { z } from "zod";
import { ID } from "@uptodo/protocol";
import type { Database } from "../db.js";
import { coverage, metadata } from "./model.js";
import { searchEvidence } from "../d1/search.js";

export const evidenceId = z.string().regex(/^[a-f0-9]{64}$/);
const evidence = z.object({
  id: evidenceId,
  resourceId: ID,
  sourceUrl: z.string(),
  adapter: z.string(),
  fingerprint: evidenceId,
  body: z.string(),
  metadata,
  coverage,
  fetchedAt: z.coerce.date(),
});

const hit = z.object({
  resourceId: ID,
  version: z.coerce.number().int().positive(),
  evidenceId: evidenceId.nullable(),
  occurrenceId: z.uuid().nullable(),
  sourceUrl: z.string().nullable(),
  snippet: z.string(),
  coverage: coverage.nullable(),
});

const occurrenceSearch = "to_tsvector('simple',coalesce(o.payload->>'userNote','') || ' ' || coalesce(o.payload->>'suppliedText',''))";
const headlineOptions = "'StartSel=«, StopSel=», MaxWords=36, MinWords=10'";
const activeItems = `JOIN cloud_grants g ON g.workspace=i.workspace AND g.item_id=i.id AND g.state='active'`;
export const joinedEvidence = `
  JOIN cloud_items i ON i.workspace=e.workspace AND i.id=e.item_id AND NOT i.deleted
  ${activeItems} AND g.epoch=e.epoch
`;
const matchingAttachment = `EXISTS (
  SELECT 1 FROM cloud_media m WHERE m.workspace=e.workspace AND m.item_id=e.item_id AND m.epoch=e.epoch
    AND m.state='ready' AND CAST(m.id AS TEXT)=e.coverage->>'attachmentId'
)`;
const attachmentEvidence = "e.coverage->>'kind' IN ('transcript','ocr','pdfText')";
export const currentEvidence = `CASE WHEN ${attachmentEvidence} THEN ${matchingAttachment} ELSE EXISTS (
  SELECT 1 FROM cloud_enrichment_jobs j WHERE j.workspace=e.workspace AND j.item_id=e.item_id
    AND j.epoch=e.epoch AND j.evidence_id=e.id AND j.source_url=i.fields->>'url' AND j.source_url=e.source_url
) END`;

export class Evidence {
  constructor(private readonly db: Database) {}

  async get(workspace: string, id: string) {
    const sqlite = !!this.db.d1;
    const [row] = await this.db.query(`
      SELECT e.id,e.item_id AS "resourceId",e.source_url AS "sourceUrl",e.adapter,e.fingerprint,e.body,
        e.metadata,e.coverage,e.fetched_at AS "fetchedAt"
      FROM cloud_evidence e ${joinedEvidence}
      WHERE e.workspace=${sqlite ? "?1" : "$1"} AND e.id=${sqlite ? "?2" : "$2"} AND
        (CASE WHEN ${attachmentEvidence} THEN ${matchingAttachment} ELSE i.fields->>'url'=e.source_url END)`,
    [workspace, id]);
    if (!row) return;
    return evidence.parse(sqlite ? {
      ...row, metadata: JSON.parse(z.string().parse(row.metadata)),
      coverage: JSON.parse(z.string().parse(row.coverage)), fetchedAt: z.number().parse(row.fetchedAt) * 1000,
    } : row);
  }

  async search(workspace: string, query: string) {
    if (this.db.d1) return z.array(hit).parse(await searchEvidence(this.db, workspace, query));
    const rows = await this.db.query(`
      WITH terms AS (
        SELECT websearch_to_tsquery('simple',$2) AS simple,websearch_to_tsquery('english',$2) AS english
      ), matches AS (
        SELECT e.item_id AS "resourceId",i.version,e.id AS "evidenceId",NULL::uuid AS "occurrenceId",
          e.source_url AS "sourceUrl",
          ts_headline('simple', coalesce(nullif(e.body,''),e.metadata->>'description',e.metadata->>'title',''),
            terms.simple,${headlineOptions}) AS snippet,
          e.coverage,ts_rank_cd(e.search,terms.simple) AS score
        FROM cloud_evidence e ${joinedEvidence} CROSS JOIN terms
        WHERE e.workspace=$1 AND e.search @@ terms.simple AND (${currentEvidence})
        UNION ALL
        SELECT o.item_id,i.version,NULL,o.id,o.payload->>'url',
          ts_headline('simple',coalesce(o.payload->>'userNote','') || ' ' || coalesce(o.payload->>'suppliedText',''),
            terms.simple,${headlineOptions}),NULL,ts_rank_cd(${occurrenceSearch},terms.simple)
        FROM cloud_capture_occurrences o JOIN cloud_items i ON i.workspace=o.workspace AND i.id=o.item_id
        ${activeItems} CROSS JOIN terms
        WHERE o.workspace=$1 AND NOT i.deleted AND ${occurrenceSearch} @@ terms.simple
        UNION ALL
        SELECT i.id,i.version,NULL,NULL,i.fields->>'url',
          ts_headline('english',coalesce(nullif(i.fields->>'body',''),i.fields->>'title',''),
            terms.english,${headlineOptions}),NULL,ts_rank_cd(i.search,terms.english)
        FROM cloud_items i ${activeItems} CROSS JOIN terms
        WHERE i.workspace=$1 AND NOT i.deleted AND i.search @@ terms.english
      )
      SELECT * FROM matches ORDER BY score DESC,"resourceId","evidenceId","occurrenceId" LIMIT 25`,
    [workspace, query]);
    return z.array(hit).parse(rows);
  }
}
