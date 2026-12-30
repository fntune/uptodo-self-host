import { z } from "zod";
import type { Connection } from "../db.js";
import { currentEvidence } from "../enrichment/evidence.js";
import type { LibraryScope } from "../hosting/library.js";
import { d1Json, parseD1Item } from "./items.js";

export const itemJoin = "FROM cloud_items i LEFT JOIN cloud_grants g ON g.workspace=i.workspace AND g.item_id=i.id";
export const visible = `i.workspace=?1 AND NOT i.deleted AND (g.state IS NULL OR g.state='active')
  AND (?2 IS NULL OR i.fields->>'project'=?2 OR (i.id=?2 AND i.kind='project'))`;

// Treat user words and quoted phrases as data. FTS5 operators and column selectors cannot pass through.
function terms(query: string) {
  const tokens = query.match(/"[^"]+"|[\p{L}\p{N}\p{M}]+/gu) ?? [];
  return tokens.flatMap(token => {
    const words = token.match(/[\p{L}\p{N}\p{M}]+/gu);
    return words ? ['"' + words.join(" ") + '"'] : [];
  }).join(" ");
}

export async function searchItems(db: Connection, workspace: string, query: string, limit: number) {
  const expression = terms(query);
  if (!expression) return [];
  const rows = await db.query(`
    SELECT i.id,i.kind,i.fields,i.version,i.deleted,snippet(item_search,-1,'','','…',40) AS snippet
    ${itemJoin} JOIN item_search ON item_search.rowid=i.rowid
    WHERE ${visible} AND item_search MATCH ?3
    ORDER BY bm25(item_search,4,2,1),i.version DESC LIMIT ?4`, [workspace, null, expression, limit]);
  return rows.map(row => ({ ...parseD1Item(row), snippet: z.string().parse(row.snippet) }));
}

// Keep one set of source checks for ranked evidence search and ID-ordered research pages.
function hits() {
  return `WITH hits AS MATERIALIZED (
  SELECT i.id AS resourceId,i.version,i.kind,coalesce(i.fields->>'title','Untitled') AS title,
    NULL AS evidenceId,NULL AS occurrenceId,i.fields->>'url' AS sourceUrl,NULL AS coverage,
    snippet(item_search,-1,'','','…',40) AS snippet,bm25(item_search,4,2,1) AS score,0 AS priority
  ${itemJoin} JOIN item_search ON item_search.rowid=i.rowid
  WHERE ${visible} AND i.id>?4 AND item_search MATCH ?3 AND (?5=0 OR g.state='active')
  UNION ALL
  SELECT i.id,i.version,i.kind,coalesce(i.fields->>'title','Untitled'),
    e.id,NULL,e.source_url,e.coverage,snippet(evidence_search,-1,'','','…',40),bm25(evidence_search,4,2,1),2
  ${itemJoin} JOIN cloud_evidence e ON e.workspace=i.workspace AND e.item_id=i.id AND e.epoch=g.epoch
    JOIN evidence_search ON evidence_search.rowid=e.rowid
  WHERE ${visible} AND i.id>?4 AND evidence_search MATCH ?3 AND g.state='active' AND (${currentEvidence})
  UNION ALL
  SELECT i.id,i.version,i.kind,coalesce(i.fields->>'title','Untitled'),
    NULL,o.id,o.payload->>'url',NULL,snippet(occurrence_search,-1,'','','…',40),bm25(occurrence_search),1
  ${itemJoin} JOIN cloud_capture_occurrences o ON o.workspace=i.workspace AND o.item_id=i.id
    JOIN occurrence_search ON occurrence_search.rowid=o.rowid
  WHERE ${visible} AND i.id>?4 AND occurrence_search MATCH ?3 AND g.state='active'
)`;
}

export async function searchEvidence(db: Connection, workspace: string, query: string) {
  const expression = terms(query);
  if (!expression) return [];
  const rows = await db.query(`${hits()}
    SELECT resourceId,version,evidenceId,occurrenceId,sourceUrl,coverage,snippet FROM hits
    ORDER BY score,resourceId,evidenceId,occurrenceId LIMIT 25`, [workspace, null, expression, "", 1]);
  return rows.map(row => ({ ...row, coverage: row.coverage === null ? null : d1Json(row.coverage) }));
}

export async function searchLibrary(db: Connection, scope: LibraryScope, query: string, limit: number, after: string) {
  const expression = terms(query);
  if (!expression) return [];
  return db.query(`${hits()}, ranked AS (
      SELECT *,row_number() OVER (PARTITION BY resourceId ORDER BY priority DESC,evidenceId,occurrenceId) AS position
      FROM hits
    ) SELECT resourceId AS id,version,kind,title,evidenceId,occurrenceId,snippet
      FROM ranked WHERE position=1 ORDER BY resourceId LIMIT ?6`,
  [scope.workspace, scope.projectId ?? null, expression, after, 0, limit]);
}
