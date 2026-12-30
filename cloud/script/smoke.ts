import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { database } from "../src/db.js";
import { secret } from "../src/auth.js";

const { values: { staging, settings } } = parseArgs({ options: {
  staging: { type: "boolean" }, settings: { type: "string" },
} });
const input = z.object({
  UPTODO_ORIGIN: z.url({ protocol: /^https?$/ }),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  DATABASE_DRIVER: z.enum(["postgres", "neon"]).default("postgres"),
  UPTODO_REGISTRATION_KEY: z.string().min(32).optional(),
}).parse(settings === undefined ? process.env : JSON.parse(await readFile(settings, "utf8")));
const origin = input.UPTODO_ORIGIN;
const target = new URL(origin);
const local = ["127.0.0.1", "localhost"].includes(target.hostname);
check(origin === target.origin && (local || target.protocol === "https:"), "Use the exact HTTPS server origin.");
const features = z.object({
  authMode: z.enum(["accounts", "owner"]).optional(), research: z.boolean().optional(),
  registrationKeyRequired: z.boolean().optional(), sharedCommands: z.boolean().optional(),
}).parse(await (await fetch(new URL("/api/capabilities", origin), { redirect: "error" })).json());
if (staging) {
  check(features.authMode === "accounts" && features.registrationKeyRequired === true &&
    features.sharedCommands === true && features.research === true,
    "Staging requires private registration, shared commands and a research queue.");
  check(!!input.UPTODO_REGISTRATION_KEY, "The staging invitation key is missing.");
}
const username = features.authMode === "accounts" ? "check-" + randomUUID() : undefined;
const password = username ? secret() : z.object({ password: z.string() })
  .parse(JSON.parse(await readFile(new URL("../../build/cloud-credentials.json", import.meta.url), "utf8"))).password;
const workspace = `validation-${randomUUID()}`;
const db = database(input.DATABASE_URL, input.DATABASE_DRIVER);
let clientId = "";
const client = new Client({ name: "UpTodo deployment verification", version: "1" });
async function json(path: string, body: unknown) { return fetch(`${origin}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), redirect: "manual" }); }
function check(condition: boolean, message: string): asserts condition { if (!condition) throw new Error(message); }

async function verifyDelivery(requestId: string) {
  const expected = new Set([requestId]);
  if (staging) {
    // The capture must exist in the connected test database before seeding this disposable workspace.
    const extra = await db.query(`INSERT INTO cloud_items(workspace,id,kind,fields)
      SELECT i.workspace, 'video-' || n, 'resource', '{"title":"Lighthouse robotics"}'::jsonb
      FROM cloud_items i CROSS JOIN generate_series(1,92) n
      WHERE i.workspace=$1 AND i.id=$2 AND NOT i.deleted RETURNING id`, [workspace, requestId]);
    check(extra.length === 92, "The staging database does not contain the test capture.");
    for (const row of extra) expected.add(z.string().parse(row.id));
  }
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
    for (const row of result.data.results) check(expected.delete(row.id), "Unexpected or duplicate search result.");
    return result.data;
  }
  const first = await page();
  check(first.results.length === (staging ? 50 : 1), "Incorrect first page size.");
  if (staging) {
    check(!!first.nextCursor, "Missing second search page.");
    const second = await page(first.nextCursor);
    check(second.results.length === 43 && !second.nextCursor, "Incorrect second page.");
  } else check(!first.nextCursor, "Unexpected additional page.");
  check(!expected.size, "Background search missed test records.");
  console.log(staging ? "Queue delivered 93 unique matches in pages of 50 and 43." : "Queue delivered the test capture.");
}
try {
  check((await fetch(`${origin}/health`)).status === 200, "Health check failed");
  check((await json("/mcp", {})).status === 401, "MCP must require authentication");
  const credentials = { workspace, username, password };
  if (staging) {
    const blocked = await json("/api/device", { ...credentials, action: "signup" });
    check(blocked.status === 401, `Expected refusal without an invitation. Received HTTP ${blocked.status}.`);
  }
  const login = await json("/api/device", { ...credentials, action: username ? "signup" : undefined, registrationKey: input.UPTODO_REGISTRATION_KEY });
  check(login.ok, `Device registration failed with HTTP ${login.status}.`);
  const session = z.object({ token: z.string().min(1), workspace: z.literal(workspace) });
  const device = session.parse(await login.json());
  if (staging) {
    const web = await json("/api/session", credentials);
    check(web.ok, `Web sign-in failed with HTTP ${web.status}.`);
    session.parse(await web.json());
  }
  const registration = await json("/register", { client_name: "Deployment verification", redirect_uris: ["http://127.0.0.1/callback"], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] });
  check(registration.ok, `Client registration failed with HTTP ${registration.status}.`);
  const registered = z.object({ client_id: z.string() }).parse(await registration.json());
  clientId = registered.client_id;
  const verifier = secret(), challenge = createHash("sha256").update(verifier).digest("base64url");
  const query = new URLSearchParams({ client_id: clientId, response_type: "code", redirect_uri: "http://127.0.0.1/callback", code_challenge: challenge, code_challenge_method: "S256", resource: `${origin}/mcp`, scope: "uptodo:read uptodo:write" });
  const auth = await fetch(`${origin}/authorize?${query}`, { redirect: "manual" }); check(auth.status === 302, "Authorization failed");
  const id = new URL(auth.headers.get("location")!, origin).searchParams.get("id")!;
  const consent = await fetch(`${origin}/consent`, { method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: auth.headers.get("set-cookie")!.split(";")[0], Origin: origin }, body: new URLSearchParams({ id, workspace, ...(username ? { username } : {}), password, decision: "allow" }) });
  check(consent.status === 302, `Consent failed with HTTP ${consent.status}.`);
  const code = new URL(consent.headers.get("location")!).searchParams.get("code")!;
  const response = await fetch(`${origin}/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: "http://127.0.0.1/callback", resource: `${origin}/mcp` }) });
  check(response.status === 200, "Token exchange failed");
  const grant = z.object({ access_token: z.string() }).parse(await response.json());
  await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${grant.access_token}` } } }));
  const requestId = randomUUID();
  check(!(await client.callTool({ name: "capture", arguments: { requestId, kind: "note", title: "Verification fixture", body: "A lighthouse guides a fictional expedition." } })).isError, "Remote capture failed");
  const found = await client.callTool({ name: "search", arguments: { query: "lighthouse" } });
  check(z.object({ results: z.array(z.object({
    id: z.literal(requestId), snippet: z.literal("A lighthouse guides a fictional expedition."),
  })).length(1) }).safeParse(found.structuredContent).success, "Remote search missed the capture or changed its excerpt");
  check(JSON.stringify(await client.callTool({ name: "fetch", arguments: { id: requestId } })).includes("fictional expedition"), "Source fetch failed");
  const downloaded = await fetch(`${origin}/api/items?after=0`, { headers: { Authorization: `Bearer ${device.token}` } });
  check(JSON.stringify(await downloaded.json()).includes(requestId), "Native change feed missed the remote capture");
  if (features.research) await verifyDelivery(requestId);
  if (staging) {
    const revoke = await fetch(`${origin}/revoke`, { method: "POST", redirect: "error",
      body: new URLSearchParams({ client_id: clientId, token: grant.access_token, token_type_hint: "access_token" }) });
    check(revoke.ok, `Revocation failed with HTTP ${revoke.status}.`);
    const revoked = await fetch(`${origin}/mcp`, { method: "POST", redirect: "error", headers: { Authorization: `Bearer ${grant.access_token}` } });
    check(revoked.status === 401, "The server accepted a revoked token.");
    console.log("Passed invitation, web sign-in and revocation checks.");
  }
} finally {
  try {
    await client.close();
  } finally {
    await db.transaction(async tx => {
      await tx.query("DELETE FROM cloud_connections WHERE membership_id IN (SELECT id FROM cloud_memberships WHERE workspace=$1)", [workspace]);
      await tx.query("DELETE FROM cloud_memberships WHERE workspace=$1", [workspace]);
      if (username) await tx.query("DELETE FROM cloud_accounts WHERE username=$1", [username]);
      await tx.query("DELETE FROM cloud_revisions WHERE workspace=$1", [workspace]);
      await tx.query("DELETE FROM cloud_items WHERE workspace=$1", [workspace]);
      await tx.query("DELETE FROM audit WHERE workspace=$1", [workspace]);
      await tx.query("DELETE FROM oauth_state WHERE key=$1 OR key=$2 OR value->>'workspace'=$3 OR ($4<>'' AND value->>'clientId'=$4)", [`workspace:${workspace}`, `client:${clientId}`, workspace, clientId]);
      await tx.query("DELETE FROM cloud_grants WHERE workspace=$1", [workspace]);
      await tx.query("DELETE FROM cloud_shared_changes WHERE workspace=$1", [workspace]);
      await tx.query("DELETE FROM cloud_workspaces WHERE workspace=$1", [workspace]);
    });
    console.log("Removed deployment verification fixtures and credentials.");
  }
}
console.log("Passed health, authentication, OAuth, MCP, capture, search, source and native change checks.");
