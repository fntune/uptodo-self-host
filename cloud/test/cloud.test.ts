import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CloudCaptureReceipt, CloudLinkCapture, SharedReceipt } from "@uptodo/protocol";
import type { Database } from "../src/db.js";
import { schemaScripts } from "../src/migrations.js";
import { createApp } from "../src/routes.js";
import { passwordHash, secret } from "../src/auth.js";
import { CloudItem, Conflict, Items, ManagedItem } from "../src/items.js";

let postgres: PGlite, db: Database, server: Server, origin: string, device: string;
const password = "test-owner-password-keep-private";

it("matches the native capture URL identities", async () => {
  const fixtures = z.array(z.tuple([z.string(), z.string().nullable()])).parse(
    JSON.parse(await readFile(new URL("../../protocol/fixtures/link-identity.json", import.meta.url), "utf8")),
  );
  for (const [url, expected] of fixtures) {
    const request = CloudLinkCapture.safeParse({
      version: 2,
      requestId: "83f9ccfe-0a16-4e2b-82b6-89919729141c",
      workspaceId: "link-identity",
      visibility: "cloud",
      intent: "save",
      input: { type: "link", url },
      provenance: { entrypoint: "web" },
    });
    expect(request.success ? request.data.input.url.identity : null).toBe(expected);
  }
});

beforeAll(async () => {
  postgres = new PGlite();
  for (const script of await schemaScripts()) await postgres.exec(script);
  db = {
    query: async (text, params) => (await postgres.query<Record<string, unknown>>(text, params)).rows,
    transaction: operation => postgres.transaction(tx => operation({
      query: async (text, params) => (await tx.query<Record<string, unknown>>(text, params)).rows,
    })),
    batch: statements => postgres.transaction(async tx => {
      const results: Record<string, unknown>[][] = [];
      for (const { text, params } of statements) {
        results.push((await tx.query<Record<string, unknown>>(text, params)).rows);
      }
      return results;
    }),
  };
  server = createServer(); await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("Missing test address");
  origin = `http://127.0.0.1:${address.port}`;
  server.on("request", createApp(db, { origin, passwordHash: passwordHash(password), cronSecret: secret(), webOrigins: ["https://app.uptodo.ai"] }));
  const response = await fetch(`${origin}/api/device`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ workspace: "test-workspace", password }) });
  device = z.object({ token: z.string() }).parse(await response.json()).token;
}, 20000);
afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); await postgres.close(); });

async function authorize(scope: string) {
  const client = z.object({ client_id: z.string() }).parse(await (await fetch(`${origin}/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "Test MCP client", redirect_uris: ["http://127.0.0.1/callback"], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }) })).json());
  const verifier = secret(), challenge = createHash("sha256").update(verifier).digest("base64url");
  const query = new URLSearchParams({ client_id: client.client_id, redirect_uri: "http://127.0.0.1/callback", response_type: "code", code_challenge: challenge, code_challenge_method: "S256", resource: `${origin}/mcp`, scope });
  const started = await fetch(`${origin}/authorize?${query}`, { redirect: "manual" });
  expect(started.status).toBe(302);
  const id = new URL(started.headers.get("location")!, origin).searchParams.get("id")!;
  const cookie = started.headers.get("set-cookie")!.split(";")[0];
  const consent = await fetch(`${origin}/consent`, { method: "POST", redirect: "manual", headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ id, password, workspace: "test-workspace", decision: "allow" }) });
  expect(consent.status).toBe(302);
  const code = new URL(consent.headers.get("location")!).searchParams.get("code")!;
  const exchange = new URLSearchParams({ client_id: client.client_id, grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: "http://127.0.0.1/callback", resource: `${origin}/mcp` });
  const token = await fetch(`${origin}/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: exchange });
  expect(token.status).toBe(200);
  const result = z.object({ access_token: z.string(), refresh_token: z.string() }).parse(await token.json());
  return { ...result, clientId: client.client_id, exchange };
}
describe("selected cloud workspace", () => {
  it("returns plain text around a matching word in a search excerpt", async () => {
    const items = new Items(db, "excerpt-test");
    const body = "Test note for the robotics video collection.";
    const note = await items.capture("note", { title: "Launch", body });
    expect(await items.search("robotics")).toMatchObject([{ id: note.id, snippet: body }]);
  });

  it("preserves revisions, rejects stale edits and purges content when unshared", async () => {
    const items = new Items(db, "revision-test");
    const initial = await items.capture("note", { title: "Reading notes", body: "Original" });
    const edited = await items.put(initial.id, { kind: "note", fields: { body: "New body" }, expectedVersion: initial.version, deleted: false });
    await expect(items.put(initial.id, { kind: "note", fields: { body: "Stale" }, expectedVersion: initial.version, deleted: false })).rejects.toBeInstanceOf(Conflict);
    expect((await db.query("SELECT fields FROM cloud_revisions WHERE item_id=$1", [initial.id]))[0]?.fields).toEqual(initial.fields);
    const removed = await items.put(initial.id, { kind: "note", fields: {}, expectedVersion: edited.version, deleted: true });
    expect(removed.fields).toEqual({});
    expect(await db.query("SELECT * FROM cloud_revisions WHERE item_id=$1", [initial.id])).toEqual([]);
    await expect(items.put(initial.id, { kind: "note", fields: initial.fields, expectedVersion: removed.version, deleted: false })).rejects.toBeInstanceOf(Conflict);
    expect(await items.search("Reading")).toEqual([]);
    const sharedAgain = await items.put(initial.id, { kind: "note", fields: edited.fields, expectedVersion: removed.version, deleted: false, republish: true });
    expect(sharedAgain.fields.body).toBe("New body");
  });
  it("paginates changes and enforces workspace isolation and explicit supported fields", async () => {
    expect((await fetch(`${origin}/api/items`)).status).toBe(401);
    const headers = { Authorization: `Bearer ${device}`, "Content-Type": "application/json" };
    const first = await fetch(`${origin}/api/items/cloud-note`, { method: "PUT", headers, body: JSON.stringify({ kind: "note", expectedVersion: 0, fields: { title: "Calmer work", body: "Reading and remembering a lasting idea", tags: ["learning"] } }) });
    expect(first.status).toBe(200); const item = CloudItem.parse(await first.json());
    expect(await new Items(db, "other-workspace").get(item.id)).toBeUndefined();
    const forbidden = await fetch(`${origin}/api/items/private-history`, { method: "PUT", headers, body: JSON.stringify({ kind: "history", expectedVersion: 0, fields: { body: "secret" } }) });
    expect(forbidden.status).toBe(400);
    const blob = await fetch(`${origin}/api/items/blob`, { method: "PUT", headers, body: JSON.stringify({ kind: "note", expectedVersion: 0, fields: { blobId: "private-image" } }) });
    expect(blob.status).toBe(400);
    const page = await fetch(`${origin}/api/items?after=0`, { headers });
    expect(z.object({ items: z.array(CloudItem) }).parse(await page.json()).items.map(item => item.id)).toEqual(["cloud-note"]);
  });
  it("supports MCP discovery, real search, resources, prompts and scoped writes with the Mac offline", async () => {
    const unauthorized = await fetch(`${origin}/mcp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(unauthorized.status).toBe(401); expect(unauthorized.headers.get("www-authenticate")).toContain("resource_metadata");
    const metadata = await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`); expect(metadata.status).toBe(200);
    const grant = await authorize("uptodo:read");
    const client = new Client({ name: "acceptance", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${grant.access_token}` } } }));
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(expect.arrayContaining(["search", "fetch", "capture", "update_item", "today", "connections"]));
    const found = await client.callTool({ name: "search", arguments: { query: "remember" } });
    expect(JSON.stringify(found)).toContain("cloud-note");
    expect(JSON.stringify(await client.readResource({ uri: "uptodo://item/cloud-note" }))).toContain("lasting idea");
    expect((await client.listPrompts()).prompts).toHaveLength(2);
    const refused = await client.callTool({ name: "capture", arguments: { requestId: "abed2020-9087-4fb1-b47b-00a71c275fd0", kind: "note", title: "Unauthorized" } });
    expect(refused.isError).toBe(true);
    await client.close();
    expect((await fetch(`${origin}/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: grant.exchange })).status).toBe(400);
  });
  it("rotates refresh tokens and revokes a token family on reuse", async () => {
    const grant = await authorize("uptodo:read uptodo:write");
    const refresh = new URLSearchParams({ grant_type: "refresh_token", client_id: grant.clientId, refresh_token: grant.refresh_token, resource: `${origin}/mcp` });
    const response = await fetch(`${origin}/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: refresh });
    expect(response.status).toBe(200);
    const rotated = z.object({ access_token: z.string() }).parse(await response.json());
    const reuse = await fetch(`${origin}/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: refresh });
    expect(reuse.status).toBe(400);
    const rejected = await fetch(`${origin}/mcp`, { headers: { Authorization: `Bearer ${rotated.access_token}` } }); expect(rejected.status).toBe(401);
  });
  it("captures and edits through the MCP protocol and returns a version conflict on stale writes", async () => {
    const grant = await authorize("uptodo:read uptodo:write");
    const client = new Client({ name: "writer", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${grant.access_token}` } } }));
    const requestId = "73ac6cc9-4c21-4492-92fe-a61e10250d0f";
    const captured = await client.callTool({ name: "capture", arguments: { requestId, kind: "task", title: "Review lasting ideas", body: "Revisit the source note", sourceId: "cloud-note" } });
    expect(captured.isError).not.toBe(true);
    const items = new Items(db, "test-workspace"), item = (await items.get(requestId))!;
    expect(item.fields.sourceId).toBe("cloud-note");
    const again = await client.callTool({ name: "capture", arguments: { requestId, kind: "task", title: "Review lasting ideas", body: "Revisit the source note", sourceId: "cloud-note" } });
    expect(again.isError).not.toBe(true);
    const edit = { name: "update_item", arguments: { id: requestId, expectedVersion: item.version, fields: { status: "done" } } };
    expect((await client.callTool(edit)).isError).not.toBe(true);
    expect((await client.callTool(edit)).isError).toBe(true);
    expect((await items.get(requestId))?.fields.status).toBe("done");
    await client.close();
  });
  it("walks more than one page without skipping changes", async () => {
    await db.query("INSERT INTO cloud_items(workspace,id,kind,fields) SELECT 'paging', 'p-'||i::text, 'note', jsonb_build_object('title','Page '||i::text) FROM generate_series(1,205) i");
    const items = new Items(db, "paging");
    const first = await items.changes(0), second = await items.changes(first.at(-1)!.version), third = await items.changes(second.at(-1)!.version);
    expect(first.length).toBe(100); expect(second.length).toBe(100); expect(third.length).toBe(5);
    expect(new Set([...first, ...second, ...third].map(item => item.id)).size).toBe(205);
  });
});

describe("browser API", () => {
  it("allows configured web origins, rejects other origins and revokes browser sessions", async () => {
    const preflight = { method: "OPTIONS", headers: { Origin: "https://app.uptodo.ai", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" } };
    const allowed = await fetch(`${origin}/api/session`, preflight);
    expect(allowed.status).toBe(204); expect(allowed.headers.get("access-control-allow-origin")).toBe("https://app.uptodo.ai");
    expect((await fetch(`${origin}/api/session`, { ...preflight, headers: { ...preflight.headers, Origin: "https://untrusted.example" } })).status).toBe(403);
    const login = await fetch(`${origin}/api/session`, { method: "POST", headers: { Origin: "https://app.uptodo.ai", "Content-Type": "application/json" }, body: JSON.stringify({ workspace: "web-workspace", password }) });
    const session = z.object({ token: z.string(), expiresIn: z.number() }).parse(await login.json()); expect(session.expiresIn).toBe(28800);
    const headers = { Authorization: `Bearer ${session.token}`, "Content-Type": "application/json", Origin: "https://app.uptodo.ai" };
    const capture = await fetch(`${origin}/api/items/web-note`, { method: "PUT", headers, body: JSON.stringify({ kind: "note", fields: { title: "Portable work", body: "Your own infrastructure" }, expectedVersion: 0 }) });
    expect(capture.status).toBe(200);
    expect(JSON.stringify(await (await fetch(`${origin}/api/search?q=infrastructure`, { headers })).json())).toContain("web-note");
    expect(await (await fetch(`${origin}/api/items/absent`, { headers })).json()).toBeNull();
    expect((await fetch(`${origin}/api/session`, { method: "DELETE", headers })).status).toBe(204);
    expect((await fetch(`${origin}/api/items`, { headers })).status).toBe(401);
  });
});

describe("gated cloud link capture", () => {
  const capturePath = "/api/v2/captures";
  let captureServer: Server, captureOrigin: string;
  beforeAll(async () => {
    captureServer = createServer();
    await new Promise<void>(resolve => captureServer.listen(0, "127.0.0.1", resolve));
    const address = captureServer.address();
    if (!address || typeof address === "string") throw new Error("Missing capture test address");
    captureOrigin = `http://127.0.0.1:${address.port}`;
    captureServer.on("request", createApp(db, {
      origin: captureOrigin, passwordHash: passwordHash(password), cronSecret: secret(), captureV2Key: secret(),
    }));
  });
  afterAll(async () => { await new Promise<void>(resolve => captureServer.close(() => resolve())); });

  function request(url = "https://example.com/article", workspaceId = "test-workspace") {
    return {
      version: 2, requestId: randomUUID(), workspaceId, visibility: "cloud", intent: "save",
      input: { type: "link", url, suppliedText: "Text from the source app" },
      provenance: { entrypoint: "share", sourceApp: "browser", capturedAt: 1_800_000_000 },
      title: "Saved article", userNote: "A note for the first capture",
    };
  }
  function post(body: unknown, target = captureOrigin, token: string | null = device) {
    return fetch(target + capturePath, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
  }
  async function save(body: unknown, token = device) {
    const response = await post(body, captureOrigin, token);
    expect(response.status).toBe(200);
    return CloudCaptureReceipt.parse(await response.json());
  }
  function cloudRequest(path: string, token = device, body?: unknown) {
    return fetch(captureOrigin + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  async function sendCommand(body: unknown, token = device) {
    const response = await cloudRequest("/api/v2/commands", token, body);
    expect(response.status).toBe(200);
    return SharedReceipt.parse(await response.json());
  }

  it("stays off by default and rejects unauthorized, private and unsupported input before writing", async () => {
    const input = request();
    expect((await post(input, origin)).status).toBe(404);
    expect((await post(input, captureOrigin, null)).status).toBe(401);
    expect((await post({ ...input, workspaceId: "another-workspace" })).status).toBe(403);
    expect((await post({ ...input, visibility: "private" })).status).toBe(400);
    expect((await post({ ...input, userNote: "Invalid\0note" })).status).toBe(400);
    expect((await post({ ...input, input: { ...input.input, url: "https://name:secret@example.com" } })).status).toBe(400);
    expect((await post({ ...input, input: { ...input.input, attachments: [{ id: "unsupported" }] } })).status).toBe(400);
    expect(await db.query("SELECT request_id FROM cloud_capture_receipts WHERE request_id=$1", [input.requestId])).toEqual([]);
  });

  it("replays safely and retains every distinct note when concurrent captures match a resource", async () => {
    const input = request("https://youtu.be/AbcDef12345?t=15");
    const [first, replay] = await Promise.all([save(input), save(input)]);
    expect(first).toEqual(replay);
    expect(first.disposition).toBe("created");
    const [another, third] = await Promise.all([
      save({ ...request("https://www.youtube.com/watch?v=AbcDef12345"), userNote: "A second capture" }),
      save({ ...request("https://www.youtube.com/shorts/AbcDef12345"), userNote: "A third capture" }),
    ]);
    expect([another.itemId, third.itemId]).toEqual([first.itemId, first.itemId]);
    expect([another.disposition, third.disposition]).toEqual(["addedCapture", "addedCapture"]);
    const occurrences = await db.query("SELECT id, payload FROM cloud_capture_occurrences WHERE workspace=$1 AND item_id=$2", [input.workspaceId, first.itemId]);
    expect(occurrences).toHaveLength(3);
    expect(occurrences).toContainEqual({ id: first.occurrenceId, payload: {
      url: input.input.url, suppliedText: input.input.suppliedText, title: input.title, userNote: input.userNote, provenance: input.provenance,
    } });
    expect(occurrences.map(row => JSON.stringify(row.payload))).toEqual(expect.arrayContaining([
      expect.stringContaining("A second capture"), expect.stringContaining("A third capture"),
    ]));
    const items = new Items(db, input.workspaceId);
    expect((await items.get(first.itemId))?.fields).toEqual({
      title: input.title, body: input.userNote, url: input.input.url, inbox: true,
    });
    const mismatch = await post({ ...input, userNote: "Modified request" });
    expect(mismatch.status).toBe(409);
    expect(await mismatch.json()).toMatchObject({ errorCode: "requestMismatch" });
  });

  it("keeps receipts workspace-scoped and removes occurrence content on a committed tombstone", async () => {
    const input = request("https://example.com/deletion#section");
    const first = await save(input);
    const session = await fetch(`${captureOrigin}/api/device`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password, workspace: "capture-separate" }),
    });
    const token = z.object({ token: z.string() }).parse(await session.json()).token;
    const other = await save({ ...input, workspaceId: "capture-separate" }, token);
    expect(other.requestId).toBe(first.requestId);
    expect(other.itemId).not.toBe(first.itemId);
    const items = new Items(db, input.workspaceId);
    const item = CloudItem.parse(await items.get(first.itemId));
    const command = { version: 2, itemId: item.id, grantEpoch: first.grantEpoch };
    const edited = await sendCommand({ ...command, commandId: randomUUID(), op: "edit", baseVersion: item.version, patch: { title: "User edit" } });
    const deleteItem = (baseVersion: number) => sendCommand({ ...command, commandId: randomUUID(), op: "delete", baseVersion });
    expect((await deleteItem(item.version)).status).toBe("conflict");
    const occurrence = () => db.query("SELECT id FROM cloud_capture_occurrences WHERE workspace=$1 AND item_id=$2", [input.workspaceId, first.itemId]);
    expect(await occurrence()).toHaveLength(1);
    expect(await db.query("SELECT version FROM cloud_revisions WHERE workspace=$1 AND item_id=$2", [input.workspaceId, first.itemId])).toHaveLength(1);
    const deleted = await deleteItem(edited.version);
    expect(deleted).toMatchObject({ status: "accepted", state: "deleted" });
    expect((await items.get(item.id))?.fields).toEqual({});
    expect(await occurrence()).toEqual([]);
    expect(await save(input)).toEqual(first);
    const resave = await post({ ...input, requestId: randomUUID() });
    expect(resave.status).toBe(409);
    expect(await resave.json()).toMatchObject({ errorCode: "grantRevoked" });
    await expect(items.put(item.id, { kind: "resource", fields: item.fields, expectedVersion: deleted.version, deleted: false, republish: true }))
      .rejects.toBeInstanceOf(ManagedItem);
    expect((await post({ ...input, requestId: randomUUID() })).status).toBe(409);
    expect((await new Items(db, "capture-separate").get(other.itemId))?.deleted).toBe(false);
  });

  it("resolves independent edits once and preserves conflicts on overlapping fields", async () => {
    const capture = await save(request("https://example.com/conflicts"));
    const command = { version: 2, itemId: capture.itemId, grantEpoch: capture.grantEpoch };
    const initial = { ...command, commandId: randomUUID(), op: "edit", baseVersion: capture.version, patch: { title: "New title" } };
    const first = await sendCommand(initial);
    expect(first.status).toBe("accepted");
    expect(await sendCommand(initial)).toEqual(first);
    const mismatch = await cloudRequest("/api/v2/commands", device, { ...initial, patch: { title: "Reused ID" } });
    expect(mismatch.status).toBe(409);
    const overlapping = await sendCommand({ ...initial, commandId: randomUUID(), patch: { title: "Offline title" } });
    expect(overlapping).toMatchObject({ status: "conflict", safeRebase: false });
    const independent = { ...command, commandId: randomUUID(), op: "edit", baseVersion: capture.version, patch: { archived: true } };
    const original = await sendCommand(independent);
    expect(original).toMatchObject({ status: "conflict", safeRebase: true });
    const replacement = { ...independent, baseVersion: original.version, rootIntentId: original.commandId, replacesCommandId: original.commandId };
    const results = await Promise.all([sendCommand({ ...replacement, commandId: randomUUID() }), sendCommand({ ...replacement, commandId: randomUUID() })]);
    expect(results.map(row => row.status).sort()).toEqual(["accepted", "conflict"]);
    const accepted = results.find(result => result.status === "accepted");
    expect(results.find(result => result.status === "conflict")?.replacementId).toBe(accepted?.commandId);
    expect(await sendCommand(independent)).toEqual(original);
    const item = await new Items(db, "test-workspace").get(capture.itemId);
    expect(item?.fields).toMatchObject({ title: "New title", archived: true });
  });

  it("hides revoking content from ordinary readers and erases it after native preservation", async () => {
    const input = request("https://example.com/private-transition");
    const captured = await save(input);
    const command = { version: 2, itemId: captured.itemId, grantEpoch: captured.grantEpoch };
    const session = await cloudRequest("/api/session", device, { password, workspace: "test-workspace" });
    const webToken = z.object({ token: z.string() }).parse(await session.json()).token;
    const before = await cloudRequest(`/api/v2/occurrences/${captured.itemId}`, webToken);
    expect(await before.text()).toContain(input.userNote);
    const begin = { ...command, commandId: randomUUID(), op: "beginPrivate", baseVersion: captured.version };
    const revoking = await sendCommand(begin, webToken);
    expect(revoking).toMatchObject({ status: "accepted", state: "revoking", grantEpoch: captured.grantEpoch + 1 });
    expect(JSON.stringify(revoking)).not.toContain(input.userNote);
    const item = await new Items(db, input.workspaceId).get(captured.itemId);
    expect(item).toMatchObject({ fields: {}, deleted: true });
    const feed = await cloudRequest(`/api/v2/changes?after=${captured.version - 1}`, webToken);
    const changes = await feed.json();
    expect(changes).toMatchObject({ changes: [
      { itemId: captured.itemId, state: "revoking", version: revoking.version, grantEpoch: revoking.grantEpoch },
    ] });
    expect(JSON.stringify(changes)).not.toContain(input.userNote);
    const hidden = await cloudRequest(`/api/v2/occurrences/${captured.itemId}`, webToken);
    expect(await hidden.json()).toMatchObject({ occurrences: [] });
    const frozenPath = `/api/v2/preservation/${captured.itemId}`;
    expect((await cloudRequest(frozenPath, webToken)).status).toBe(403);
    const preserved = await cloudRequest(frozenPath);
    const frozen = z.object({ preservationId: z.uuid(), version: z.number(), grantEpoch: z.number(), snapshot: CloudItem }).parse(await preserved.json());
    expect(frozen.snapshot.fields.body).toBe(input.userNote);
    const finalize = { ...command, commandId: randomUUID(), op: "finalizePrivate", baseVersion: frozen.version,
      grantEpoch: frozen.grantEpoch, preservationId: frozen.preservationId };
    expect((await cloudRequest("/api/v2/commands", webToken, finalize)).status).toBe(403);
    const revoked = await sendCommand(finalize);
    expect(revoked).toMatchObject({ status: "accepted", state: "revoked", grantEpoch: revoking.grantEpoch });
    expect((await cloudRequest(frozenPath)).status).toBe(404);
    expect(await db.query("SELECT payload FROM cloud_capture_occurrences WHERE item_id=$1", [captured.itemId])).toEqual([]);
    expect(await save(input)).toEqual(captured);
    expect((await post({ ...input, requestId: randomUUID() })).status).toBe(409);
    const stale = await sendCommand({ ...command, commandId: randomUUID(), op: "edit", baseVersion: captured.version, patch: { body: "Stale private content" } });
    expect(stale).toMatchObject({ status: "grantRevoked", state: "revoked" });
    const regrant = await sendCommand({ ...command, commandId: randomUUID(), op: "share", baseVersion: revoked.version,
      grantEpoch: revoked.grantEpoch, kind: "resource", fields: { title: "Fresh", url: input.input.url } });
    expect(regrant).toMatchObject({ status: "accepted", state: "active", grantEpoch: revoked.grantEpoch + 1 });
    expect(await sendCommand(begin)).toEqual(revoking);
    const fresh = await new Items(db, input.workspaceId).get(captured.itemId);
    expect(fresh?.fields).toEqual({ title: "Fresh", url: input.input.url });
  });

  it("fences capture by provisional ID when privacy is chosen before the upload", async () => {
    const itemId = randomUUID();
    const input = { ...request("https://example.com/pre-upload-privacy"), provisionalItemId: itemId };
    const hidden = await sendCommand({ version: 2, itemId, commandId: randomUUID(), op: "beginPrivate", baseVersion: 0, grantEpoch: 0 });
    expect(hidden).toMatchObject({ status: "accepted", state: "revoked", grantEpoch: 1 });
    const delayed = await post(input);
    expect(delayed.status).toBe(409);
    expect(await delayed.json()).toMatchObject({ errorCode: "grantRevoked" });
    expect(await new Items(db, input.workspaceId).get(itemId)).toBeUndefined();
  });

  it("uses managed captures, edits, note search and privacy through the browser repository", async () => {
    const { RemoteRepository } = await import("../../web/src/storage.js");
    const native = await fetch(`${captureOrigin}/api/device`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password, workspace: "shared-browser" }) });
    expect((await cloudRequest("/api/v2/workspace", z.object({ token: z.string() }).parse(await native.json()).token, {})).status).toBe(200);
    const repository = await RemoteRepository.connect(captureOrigin, "shared-browser", password);
    try {
      expect(repository.capabilities.sharedCommands).toBe(true);
      const input = { requestId: randomUUID(), url: "https://example.com/shared-browser", title: "Shared link", userNote: "First thought" };
      const item = await repository.captureLink(input);
      expect((await repository.captureLink(input)).id).toBe(item.id);
      const repeated = await repository.captureLink({ ...input, requestId: randomUUID(), userNote: "Occurrence-specific browser evidence" });
      expect(repeated.id).toBe(item.id);
      expect(await repository.search("specific browser evidence")).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: item.id, occurrenceId: expect.any(String) }),
      ]));
      const edited = await repository.put(item.id, { kind: "resource", expectedVersion: repeated.version, fields: { title: "Updated in browser" }, deleted: false });
      expect(edited.fields.title).toBe("Updated in browser");
      const hidden = await repository.makePrivate(edited);
      expect(hidden).toMatchObject({ id: item.id, deleted: true, fields: {} });
      expect(await repository.search("specific browser evidence")).toEqual([]);
    } finally {
      await repository.close();
    }
  });
});

describe("web storage adapter against the server", () => {
  it("reads every page, writes with versions, searches and closes the session through the shared API", async () => {
    const { RemoteRepository, VersionConflict } = await import("../../web/src/storage.js");
    const repository = await RemoteRepository.connect(origin, "remote-adapter", password);
    const first = await repository.put("from-web", { kind: "note", fields: { title: "Same contract", body: "Portable adapters" }, expectedVersion: 0, deleted: false });
    expect(await repository.get("missing")).toBeUndefined();
    await db.query("INSERT INTO cloud_items(workspace,id,kind,fields) SELECT 'remote-adapter', 'page-'||i::text, 'note', jsonb_build_object('title','Page '||i::text) FROM generate_series(1,205) i");
    expect(await repository.list()).toHaveLength(206);
    expect((await repository.search("portable"))[0]?.id).toBe(first.id);
    await repository.put(first.id, { kind: first.kind, fields: { body: "An independent server" }, expectedVersion: first.version, deleted: false });
    await expect(repository.put(first.id, { kind: first.kind, fields: { body: "Stale" }, expectedVersion: first.version, deleted: false })).rejects.toBeInstanceOf(VersionConflict);
    await repository.close(); await expect(repository.list()).rejects.toThrow("session ended");
  });
});
