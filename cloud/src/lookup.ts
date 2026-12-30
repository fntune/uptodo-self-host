import type { SearchResult } from "@uptodo/protocol";
import type { Database } from "./db.js";
import type { SemanticSearch } from "./semantic/search.js";
import { Evidence } from "./enrichment/evidence.js";
import { Items } from "./items.js";

export async function lookup(
  db: Database, workspace: string, query: string, limit: number, shared: boolean, semantic?: SemanticSearch,
): Promise<{ results: SearchResult[]; mode: "keyword" | "hybrid" }> {
  const items = new Items(db, workspace);
  if (!shared) return { results: await items.search(query, limit), mode: "keyword" as const };
  const vectors = await semantic?.search(workspace, query, limit).catch(() => undefined);
  const [ordinary, hits] = await Promise.all([items.search(query, limit), new Evidence(db).search(workspace, query)]);
  const ids = new Set([...ordinary.map(item => item.id), ...hits.map(hit => hit.resourceId), ...(vectors ?? []).map(hit => hit.resourceId)]);
  const records = new Map((await items.getVisible([...ids])).map(item => [item.id, item]));
  const lexical = new Map<string, SearchResult>();
  for (const hit of hits) {
    const item = records.get(hit.resourceId);
    if (!item || item.version !== hit.version || lexical.has(item.id)) continue;
    lexical.set(item.id, {
      ...item, snippet: hit.snippet, evidenceId: hit.evidenceId ?? undefined, occurrenceId: hit.occurrenceId ?? undefined,
    });
  }
  for (const item of ordinary) {
    if (records.get(item.id)?.version === item.version && !lexical.has(item.id)) lexical.set(item.id, item);
  }
  if (!vectors) return { results: [...lexical.values()].slice(0, limit), mode: "keyword" as const };
  // Fuse the two rankings without comparing cosine similarity with full-text scores.
  const fused = new Map([...lexical.values()].map((item, rank) => [item.id, { item, score: 1 / (30 + rank) }]));
  for (const [rank, hit] of vectors.entries()) {
    const item = records.get(hit.resourceId);
    if (!item || item.version !== hit.version) continue;
    const previous = fused.get(item.id);
    const prior = previous?.item;
    fused.set(item.id, {
      item: prior?.evidenceId || prior?.occurrenceId ? prior : { ...item, snippet: hit.snippet, evidenceId: hit.evidenceId },
      score: (previous?.score ?? 0) + 1 / (30 + rank),
    });
  }
  const results = [...fused.values()].sort((a, b) => b.score - a.score).slice(0, limit).map(value => value.item);
  return { results, mode: "hybrid" as const };
}
