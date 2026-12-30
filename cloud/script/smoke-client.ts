import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { secret } from "../src/credentials.js";

export class CheckError extends Error {}
export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new CheckError(message);
}

interface Credentials { workspace: string; username?: string; password: string }

const callback = "http://127.0.0.1/callback";
const text = "A lighthouse guides a fictional expedition.";
const title = "Verification fixture";

export function json(origin: string, path: string, body: unknown) {
  return fetch(origin + path, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body), redirect: "manual", signal: AbortSignal.timeout(30_000) });
}

export async function register(origin: string) {
  const registration = await json(origin, "/register", {
    client_name: "Deployment verification", redirect_uris: [callback], token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
  });
  check(registration.ok, `Client registration failed with HTTP ${registration.status}.`);
  return z.object({ client_id: z.string().min(1) }).parse(await registration.json()).client_id;
}

export async function connect(client: Client, origin: string, clientId: string, { workspace, username, password }: Credentials) {
  const verifier = secret();
  const resource = origin + "/mcp";
  const query = new URLSearchParams({
    client_id: clientId, response_type: "code", redirect_uri: callback,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    resource, scope: "uptodo:read uptodo:write",
  });
  const auth = await fetch(`${origin}/authorize?${query}`, { redirect: "manual" });
  check(auth.status === 302, `Authorization failed with HTTP ${auth.status}.`);
  const location = auth.headers.get("location");
  const cookie = auth.headers.get("set-cookie")?.split(";")[0];
  check(location && cookie, "Missing consent redirect or cookie.");
  const consentUrl = new URL(location, origin);
  const id = consentUrl.searchParams.get("id");
  check(consentUrl.origin === origin && id, "Invalid consent redirect.");
  const consent = await fetch(origin + "/consent", {
    method: "POST", redirect: "manual", headers: { Cookie: cookie, Origin: origin },
    body: new URLSearchParams({ id, workspace, ...(username ? { username } : {}), password, decision: "allow" }),
  });
  check(consent.status === 302, `Consent failed with HTTP ${consent.status}.`);
  const redirect = consent.headers.get("location");
  check(redirect, "Missing authorization code redirect.");
  const result = new URL(redirect);
  const code = result.searchParams.get("code");
  check(result.origin + result.pathname === callback && code, "Missing authorization code or unexpected redirect.");
  const response = await fetch(origin + "/token", {
    method: "POST", redirect: "error",
    body: new URLSearchParams({ grant_type: "authorization_code", client_id: clientId, code,
      code_verifier: verifier, redirect_uri: callback, resource }),
  });
  check(response.ok, `Token exchange failed with HTTP ${response.status}.`);
  const { access_token } = z.object({ access_token: z.string().min(1) }).parse(await response.json());
  await client.connect(new StreamableHTTPClientTransport(new URL(resource), {
    requestInit: { headers: { Authorization: `Bearer ${access_token}` }, redirect: "error" },
  }));
  return access_token;
}

export async function verifyFeed(origin: string, token: string, requestId?: string) {
  const response = await fetch(origin + "/api/items?after=0", { headers: { Authorization: `Bearer ${token}` }, redirect: "error" });
  check(response.ok, `Device feed failed with HTTP ${response.status}.`);
  const record = z.object({ id: z.uuid(), kind: z.literal("note"), deleted: z.literal(false),
    fields: z.object({ title: z.literal(title), body: z.literal(text) }) });
  const feed = z.object({ items: z.array(z.unknown()) }).parse(await response.json());
  const notes = feed.items.flatMap(item => {
    const parsed = record.safeParse(item);
    return parsed.success ? [parsed.data.id] : [];
  });
  check(notes.length === 1 && (!requestId || requestId === notes[0]), "Device feed missed the exact test note.");
}

export async function verifyCapture(client: Client, origin: string, token: string) {
  const requestId = randomUUID();
  const capture = await client.callTool({ name: "capture", arguments: { requestId, kind: "note", title, body: text } });
  check(!capture.isError, "Remote capture failed.");
  const found = await client.callTool({ name: "search", arguments: { query: "lighthouse" } });
  check(z.object({ results: z.array(z.object({
    id: z.literal(requestId), snippet: z.literal(text),
  })).length(1) }).safeParse(found.structuredContent).success, "Remote search missed the capture or changed its excerpt.");
  const source = await client.callTool({ name: "fetch", arguments: { id: requestId } });
  check(z.object({ id: z.literal(requestId), text: z.literal(text) }).safeParse(source.structuredContent).success,
    "Source fetch did not return the exact capture.");
  await verifyFeed(origin, token, requestId);
  return requestId;
}

export async function revoke(origin: string, clientId: string, token: string) {
  const response = await fetch(origin + "/revoke", { method: "POST", redirect: "error",
    body: new URLSearchParams({ client_id: clientId, token, token_type_hint: "access_token" }) });
  check(response.ok, `Revocation failed with HTTP ${response.status}.`);
  const revoked = await fetch(origin + "/mcp", { method: "POST", redirect: "error", headers: { Authorization: `Bearer ${token}` } });
  check(revoked.status === 401, "The server accepted a revoked token.");
}

export async function verifyDelivery(client: Client, expected: ReadonlySet<string>, local: boolean) {
  const missing = new Set(expected);
  const pageSize = 50;
  const start = await client.callTool({ name: "start_research", arguments: { requestId: randomUUID(), query: "lighthouse" } });
  const job = z.object({ id: z.uuid(), state: z.enum(["queued", "running", "completed"]) }).parse(start.structuredContent);
  // The remote MCP transport has no completion callback. Wait once, then require a terminal result.
  if (job.state !== "completed") await delay(local ? 5_000 : 45_000);
  const completed = z.object({
    id: z.literal(job.id), state: z.literal("completed"), omitted: z.literal(0),
    results: z.array(z.object({ id: z.string() })), nextCursor: z.string().optional(),
  });
  async function page(cursor?: string) {
    const reply = await client.callTool({ name: "research_status", arguments: { jobId: job.id, cursor } });
    const result = completed.safeParse(reply.structuredContent);
    check(result.success, "The queue did not deliver a complete search. Check the consumer and retry.");
    for (const row of result.data.results) check(missing.delete(row.id), "Unexpected or duplicate search result.");
    return result.data;
  }
  const first = await page();
  check(first.results.length === Math.min(pageSize, expected.size), "Incorrect first page size.");
  if (expected.size > pageSize) {
    check(!!first.nextCursor, "Missing second search page.");
    const second = await page(first.nextCursor);
    check(second.results.length === expected.size - pageSize && !second.nextCursor, "Incorrect second page.");
    console.log(`Queue delivered ${expected.size} unique matches in pages of ${pageSize} and ${second.results.length}.`);
  } else check(!first.nextCursor, "Unexpected additional page.");
  check(!missing.size, "Background search missed test records.");
  if (expected.size === 1) console.log("Queue delivered the test capture.");
}
