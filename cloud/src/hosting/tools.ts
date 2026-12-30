import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ID } from "../items.js";
import type { Research, ResearchScope } from "./jobs.js";

export const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
export const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;
export const cursor = ID.optional().describe("The nextCursor from the preceding page. Omit on the first request.");
export const query = z.string().trim().min(1).max(1000).describe("Words to find in titles, saved text and current source evidence.");
export const limit = z.number().int().min(1).max(50).default(20).describe("Maximum number of items per page, from 1 to 50.");

export function result<T extends object>(value: T) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], structuredContent: { ...value } };
}

export function researchTools(
  server: McpServer, jobs: Research, scope: ResearchScope,
  requireScope: (scope: string) => void, link: (id: string) => string,
) {
  const jobId = z.uuid().describe("The job identifier returned by start_research on this connection.");
  const receipt = {
    id: z.uuid(), state: z.enum(["queued", "running", "failed", "completed", "cancelled"]),
  };
  server.registerTool("start_research", {
    title: "Search saved sources in the background",
    description: "Find all matching items and evidence in this connection's library. Searches saved material only. Requires write permission. Results expire after seven days.",
    annotations: { ...write, idempotentHint: true },
    inputSchema: { query, requestId: z.uuid().describe("A new UUID for this search. Reuse it on retry.") },
    outputSchema: receipt,
  }, async input => {
    requireScope("uptodo:read");
    requireScope("uptodo:write");
    return result(await jobs.start(scope, input.requestId, input.query));
  });
  server.registerTool("research_status", {
    title: "Read progress and research results",
    description: "Read the search state and one page of live results. Follow nextCursor to finish. Omitted items changed or became private.",
    annotations: read, inputSchema: { jobId, cursor },
    outputSchema: { ...receipt, omitted: z.number().optional(), nextCursor: ID.optional(), results: z.array(z.object({
      id: ID, title: z.string(), version: z.number(), kind: z.string(), evidenceId: z.string().nullable(),
      occurrenceId: z.string().nullable(), url: z.string(), snippet: z.string(),
    })).optional() },
  }, async input => {
    requireScope("uptodo:read");
    const page = await jobs.read(scope, input.jobId, input.cursor);
    if (!("results" in page)) return result(page);
    return result({ ...page, results: page.results.map(item => ({ ...item, url: link(item.id) })) });
  });
  server.registerTool("cancel_research", {
    title: "Stop a background search",
    description: "Stop an outstanding job on this connection. A completed job keeps its results until expiry.",
    annotations: { ...write, idempotentHint: true }, inputSchema: { jobId }, outputSchema: receipt,
  }, async input => {
    requireScope("uptodo:write");
    const { id, state } = await jobs.cancel(scope, input.jobId);
    return result({ id, state });
  });
}
