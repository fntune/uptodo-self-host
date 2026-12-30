import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { CloudCaptureReceipt, CloudItem, SharedChange, SharedReceipt } from "@uptodo/protocol";
import { schemaScripts } from "../src/migrations.js";
import { createApp } from "../src/routes.js";
import { hash, passwordHash, secret } from "../src/auth.js";
import { mcp } from "../src/mcp.js";
import { Conflict, Items } from "../src/items.js";
import { State, type Database } from "../src/db.js";

let postgres: PGlite, db: Database, server: Server, origin: string;
const captureKey = secret();
const password = "delivery-owner-password-keep-private";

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
      for (const { text, params } of statements) results.push((await tx.query<Record<string, unknown>>(text, params)).rows);
      return results;
    }),
  };
  server = createServer();
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test address");
  origin = `http://127.0.0.1:${address.port}`;
  server.on("request", createApp(db, { origin, passwordHash: passwordHash(password), cronSecret: secret(), captureV2Key: captureKey }));
}, 20000);
afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); await postgres.close(); });

async function token(workspace: string, path: "/api/device" | "/api/session" = "/api/device") {
  const response = await fetch(origin + path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ workspace, password }),
  });
  return z.object({ token: z.string() }).parse(await response.json()).token;
}
function call(path: string, credential: string, body?: unknown, method = body === undefined ? "GET" : "POST") {
  return fetch(origin + path, {
    method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${credential}` },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
}

it("confirms only live sharing grants and legacy copies in the authenticated workspace", async () => {
  const workspace = "ask-sharing";
  const web = secret();
  const [device, other] = await Promise.all([
    token(workspace), token("ask-other"), new State(db).put(`web:${hash(web)}`, { workspace }, 60),
  ]);
  const path = "/api/sharing-state";
  const ids = { itemIds: ["shared", "legacy", "missing"] };
  const legacy = CloudItem.parse(await (await call("/api/items/legacy", device, {
    kind: "note", fields: { body: "Legacy text" }, expectedVersion: 0, deleted: false,
  }, "PUT")).json());
  const grant = await receipt(await call("/api/v2/commands", device, {
    version: 2, commandId: randomUUID(), op: "share", itemId: "shared", grantEpoch: 0,
    baseVersion: 0, kind: "note", fields: { body: "Shared text" },
  }));
  expect((await call(path, "invalid", ids)).status).toBe(401);
  expect((await call(path, device, { itemIds: [] })).status).toBe(400);
  expect(await (await call(path, other, ids)).json()).toEqual({ active: [] });
  const response = await call(path, device, ids);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const state: unknown = await response.json();
  expect(state).toEqual({ active: [
    { itemId: "legacy", grantEpoch: 0, version: legacy.version },
    { itemId: "shared", grantEpoch: grant.grantEpoch, version: grant.version },
  ] });

  const withdrawn = await receipt(await call("/api/v2/commands", web, {
    version: 2, commandId: randomUUID(), op: "beginPrivate", itemId: "shared",
    grantEpoch: grant.grantEpoch, baseVersion: grant.version,
  }));
  expect(withdrawn.state).toBe("revoking");
  expect(await (await call(path, device, ids)).json()).toEqual({ active: [
    { itemId: "legacy", grantEpoch: 0, version: legacy.version },
  ] });
});

it("checks a restored command's receipt and accepts at most one delivery for that draft", async () => {
  const device = await token("restored-commands");
  const other = await token("other-commands");
  const web = await token("restored-commands", "/api/session");
  const share = await receipt(await call("/api/v2/commands", device, {
    version: 2, commandId: randomUUID(), op: "share", itemId: "draft", grantEpoch: 0, baseVersion: 0,
    kind: "note", fields: { body: "Base" },
  }));
  const first = { version: 2, commandId: randomUUID(), op: "edit", itemId: share.itemId,
    grantEpoch: share.grantEpoch, baseVersion: share.version, patch: { body: "First" } };
  const path = (id: string) => `/api/v2/command-receipts/${id}`;
  expect(await (await call(path(first.commandId), device)).json()).toEqual({ receipt: null });
  const accepted = await receipt(await call("/api/v2/commands", device, first));
  expect(await (await call(path(first.commandId), device)).json()).toEqual({ receipt: accepted });
  expect(await (await call(path(first.commandId), other)).json()).toEqual({ receipt: null });
  expect((await call(path(first.commandId), web)).status).toBe(403);
  const lateRecovery = await receipt(await call("/api/v2/commands", device, {
    ...first, commandId: randomUUID(), recoversCommandId: first.commandId, baseVersion: accepted.version,
  }));
  expect(lateRecovery.status).toBe("conflict");
  expect(lateRecovery.replacementId).toBe(first.commandId);

  const second = { ...first, commandId: randomUUID(), baseVersion: accepted.version, patch: { body: "Second" } };
  const recovered = await receipt(await call("/api/v2/commands", device, {
    ...second, commandId: randomUUID(), recoversCommandId: second.commandId,
  }));
  expect(recovered.status).toBe("accepted");
  const lateOriginal = await receipt(await call("/api/v2/commands", device, second));
  expect(lateOriginal.status).toBe("conflict");
  expect(lateOriginal.replacementId).toBe(recovered.commandId);
});

it("answers an oversized or malformed command with a terminal client error, not a retryable failure", async () => {
  const device = await token("delivery-limits");
  const oversized = await call("/api/v2/commands", device, {
    version: 2, commandId: randomUUID(), op: "edit", itemId: "large", grantEpoch: 1, baseVersion: 1,
    patch: { body: "x".repeat(2_200_000) },
  });
  expect(oversized.status).toBe(413);
  expect((await call("/api/v2/commands", device, "{not json")).status).toBe(400);
  const invalid = await call("/api/v2/commands", device, {
    version: 2, commandId: randomUUID(), op: "edit", itemId: "large", grantEpoch: 1, baseVersion: 1,
    patch: { title: "x".repeat(1001) },
  });
  expect(invalid.status).toBe(400);
});

async function receipt(response: Response) {
  expect(response.status).toBe(200);
  return SharedReceipt.parse(await response.json());
}

it("looks up a lost edit receipt within its workspace and still rejects a changed retry", async () => {
  const device = await token("lost-edit-receipt"), peer = await token("other-edit-receipt");
  const itemId = "lost-receipt-note";
  const shared = await receipt(await call("/api/v2/commands", device, {
    version: 2, commandId: randomUUID(), op: "share", itemId, grantEpoch: 0, baseVersion: 0,
    kind: "note", fields: { title: "Original" },
  }));
  const edit = {
    version: 2, commandId: randomUUID(), op: "edit", itemId, grantEpoch: shared.grantEpoch,
    baseVersion: shared.version, patch: { title: "Accepted" },
  };
  const accepted = await receipt(await call("/api/v2/commands", device, edit));
  expect(accepted.status).toBe("accepted");
  const path = "/api/v2/command-receipts";
  const commandIds = [edit.commandId, randomUUID()];
  const recovered = await call(path, device, { commandIds });
  expect(recovered.status).toBe(200);
  expect(await recovered.json()).toEqual([accepted]);
  expect(await (await call(path, peer, { commandIds })).json()).toEqual([]);
  expect((await call(path, device, { commandIds: ["invalid-id"] })).status).toBe(400);
  expect((await call("/api/v2/commands", device, { ...edit, baseVersion: accepted.version })).status).toBe(409);
  expect(await receipt(await call("/api/v2/commands", device, edit))).toEqual(accepted);
});

function link(url: string, extra: Record<string, unknown> = {}) {
  return {
    version: 2, requestId: randomUUID(), visibility: "cloud", intent: "save",
    input: { type: "link", url }, provenance: { entrypoint: "web" }, ...extra,
  };
}
function toolResult(result: unknown): unknown {
  const [content] = z.object({ content: z.array(z.object({ text: z.string() })) }).parse(result).content;
  if (!content) throw new Error("The tool returned no content");
  return JSON.parse(content.text);
}
async function connectMcp(workspace: string) {
  const client = new Client({ name: "delivery", version: "1" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await mcp(db, { token: "test", clientId: "delivery", scopes: ["uptodo:read", "uptodo:write"], extra: { workspace } }, captureKey)
    .connect(serverSide);
  await client.connect(clientSide);
  return client;
}

it("lets fresh web and MCP saves use a re-shared generation while stale queued saves stay fenced", async () => {
  const workspace = "regrant";
  const device = await token(workspace), web = await token(workspace, "/api/session");
  const url = "https://example.com/regrant";
  const first = CloudCaptureReceipt.parse(await (await call("/api/v2/captures", web,
    link(url, { workspaceId: workspace, grantEpoch: "current" }))).json());
  const command = { version: 2, itemId: first.itemId };
  const revoking = await receipt(await call("/api/v2/commands", web,
    { ...command, commandId: randomUUID(), op: "beginPrivate", grantEpoch: first.grantEpoch, baseVersion: first.version }));
  const frozen = z.object({ preservationId: z.uuid(), version: z.number(), grantEpoch: z.number() })
    .parse(await (await call(`/api/v2/preservation/${first.itemId}`, device)).json());
  const revoked = await receipt(await call("/api/v2/commands", device, {
    ...command, commandId: randomUUID(), op: "finalizePrivate", grantEpoch: frozen.grantEpoch,
    baseVersion: frozen.version, preservationId: frozen.preservationId,
  }));
  const shared = await receipt(await call("/api/v2/commands", device, {
    ...command, commandId: randomUUID(), op: "share", grantEpoch: revoked.grantEpoch, baseVersion: revoked.version,
    kind: "resource", fields: { title: "Shared again", url },
  }));
  expect([revoking.grantEpoch, shared.grantEpoch]).toEqual([2, 3]);

  const fresh = await call("/api/v2/captures", web, link(url, { workspaceId: workspace, grantEpoch: "current", userNote: "After re-share" }));
  expect(fresh.status).toBe(200);
  expect(CloudCaptureReceipt.parse(await fresh.json())).toMatchObject({ itemId: first.itemId, grantEpoch: 3, disposition: "addedCapture" });
  for (const stale of [{}, { grantEpoch: 1 }, { grantEpoch: 2 }]) {
    const queued = await call("/api/v2/captures", device, link(url, { workspaceId: workspace, ...stale }));
    expect(queued.status).toBe(409);
    expect(await queued.json()).toMatchObject({ errorCode: "grantRevoked" });
  }

  expect((await call("/api/v2/workspace", device, {})).status).toBe(200);
  const client = await connectMcp(workspace);
  try {
    const saved = await client.callTool({ name: "capture", arguments: { requestId: randomUUID(), kind: "resource", title: "From MCP", url } });
    expect(saved.isError).not.toBe(true);
    expect(toolResult(saved)).toMatchObject({ receipt: { itemId: first.itemId, grantEpoch: 3 } });
  } finally {
    await client.close();
  }
});

it("pages every cloud occurrence and keeps request IDs on the preserved history", async () => {
  const workspace = "history-pages";
  const device = await token(workspace);
  const url = "https://example.com/history";
  const requests = Array.from({ length: 30 }, (_, index) => link(url, { workspaceId: workspace, userNote: `Note ${index}` }));
  const receipts = [];
  for (const request of requests) receipts.push(CloudCaptureReceipt.parse(await (await call("/api/v2/captures", device, request)).json()));
  const itemId = receipts[0]!.itemId;
  const page = z.object({ occurrences: z.array(z.object({ id: z.uuid(), requestId: z.uuid() })), cursor: z.uuid(), hasMore: z.boolean() });
  const first = page.parse(await (await call(`/api/v2/occurrences/${itemId}`, device)).json());
  const second = page.parse(await (await call(`/api/v2/occurrences/${itemId}?after=${first.cursor}`, device)).json());
  expect([first.occurrences.length, first.hasMore, second.occurrences.length, second.hasMore]).toEqual([25, true, 5, false]);
  expect(new Set([...first.occurrences, ...second.occurrences].map(row => row.requestId)))
    .toEqual(new Set(requests.map(request => request.requestId)));
  const last = receipts.at(-1)!;
  await receipt(await call("/api/v2/commands", device,
    { version: 2, itemId, commandId: randomUUID(), op: "beginPrivate", grantEpoch: last.grantEpoch, baseVersion: last.version }));
  const preserved = z.object({ occurrences: z.array(z.object({ requestId: z.uuid() })) })
    .parse(await (await call(`/api/v2/preservation/${itemId}`, device)).json());
  expect(new Set(preserved.occurrences.map(row => row.requestId))).toEqual(new Set(requests.map(request => request.requestId)));
});

it("keeps legacy writes until a native device upgrades the workspace, then puts every write in the hybrid feed", async () => {
  const workspace = "upgrade-flow";
  const device = await token(workspace), web = await token(workspace, "/api/session");
  const put = (id: string, body: unknown) => call(`/api/items/${id}`, web, body, "PUT");
  const legacy = await put("legacy-link", { kind: "resource", expectedVersion: 0, fields: { title: "Legacy", url: "https://example.com/legacy" } });
  expect(legacy.status).toBe(200);
  const published = CloudItem.parse(await legacy.json());
  const unshared = CloudItem.parse(await (await put("legacy-link", { kind: "resource", expectedVersion: published.version, fields: {}, deleted: true })).json());
  expect((await put("legacy-link", { kind: "resource", expectedVersion: unshared.version, fields: published.fields, republish: true })).status).toBe(200);
  expect(await (await call("/api/v2/workspace", web)).json()).toEqual({ protocol: 1 });

  expect((await call("/api/v2/workspace", web, {})).status).toBe(403);
  expect(await (await call("/api/v2/workspace", device, {})).json()).toEqual({ protocol: 2, adopted: 1 });
  expect(await (await call("/api/v2/workspace", device, {})).json()).toEqual({ protocol: 2, adopted: 0 });
  for (const response of [
    await put("legacy-note", { kind: "note", expectedVersion: 0, fields: { title: "Old client" } }),
    await put("legacy-link", { kind: "resource", expectedVersion: published.version + 10, fields: { title: "Old edit" } }),
  ]) {
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ errorCode: "upgradeRequired" });
  }

  const client = await connectMcp(workspace);
  const mcpId = randomUUID();
  try {
    expect((await client.callTool({ name: "capture", arguments: { requestId: mcpId, kind: "task", title: "From MCP" } })).isError).not.toBe(true);
    const refused = await client.callTool({ name: "update_item", arguments: { id: "legacy-link", expectedVersion: published.version, fields: { title: "MCP edit" } } });
    expect(refused.isError).toBe(true);
  } finally {
    await client.close();
  }
  const { RemoteRepository } = await import("../../web/src/storage.js");
  const repository = await RemoteRepository.connect(origin, workspace, password);
  expect(repository.capabilities.sharedCommands).toBe(true);
  const note = await repository.put("web-note", { kind: "note", expectedVersion: 0, deleted: false, fields: { title: "From the web" } });
  const edited = await repository.put(note.id, { kind: "note", expectedVersion: note.version, deleted: false, fields: { body: "Edited" } });
  expect(edited.fields).toMatchObject({ title: "From the web", body: "Edited" });

  const feed = z.object({ changes: z.array(SharedChange) }).parse(await (await call("/api/v2/changes?after=0", device)).json());
  const delivered = new Map(feed.changes.map(change => [change.itemId, change]));
  expect(delivered.get(mcpId)).toMatchObject({ state: "active", snapshot: { kind: "task", fields: { title: "From MCP" } } });
  expect(delivered.get("web-note")).toMatchObject({ state: "active", snapshot: { fields: { body: "Edited" } } });
  expect(delivered.get("legacy-link")).toMatchObject({ state: "active", grantEpoch: 1, snapshot: { fields: { title: "Legacy" } } });
});

it("adopts each live legacy item once at the upgrade so the feed delivers it and web and MCP can edit it", async () => {
  const workspace = "adoption";
  const device = await token(workspace), web = await token(workspace, "/api/session");
  const put = (id: string, body: unknown) => call(`/api/items/${id}`, web, body, "PUT");
  const url = "https://example.com/adopted";
  const legacyLink = CloudItem.parse(await (await put("old-link", { kind: "resource", expectedVersion: 0, fields: { title: "Old link", url } })).json());
  CloudItem.parse(await (await put("old-note", { kind: "note", expectedVersion: 0, fields: { title: "Old note" } })).json());
  const gone = CloudItem.parse(await (await put("old-gone", { kind: "note", expectedVersion: 0, fields: { title: "Unshared" } })).json());
  expect((await put("old-gone", { kind: "note", expectedVersion: gone.version, fields: {}, deleted: true })).status).toBe(200);

  const [before] = z.array(z.object({ cursor: z.coerce.number() }))
    .parse(await db.query("SELECT coalesce(max(cursor),0) AS cursor FROM cloud_shared_changes WHERE workspace=$1", [workspace]));
  expect(await (await call("/api/v2/workspace", device, {})).json()).toEqual({ protocol: 2, adopted: 2 });
  expect(await (await call("/api/v2/workspace", await token(workspace), {})).json()).toEqual({ protocol: 2, adopted: 0 });
  const grants = await db.query("SELECT item_id,epoch,state FROM cloud_grants WHERE workspace=$1 ORDER BY item_id", [workspace]);
  expect(grants.map(grant => [grant.item_id, Number(grant.epoch), grant.state])).toEqual([["old-link", 1, "active"], ["old-note", 1, "active"]]);
  expect(await db.query("SELECT count(*)::int AS count FROM cloud_shared_changes WHERE workspace=$1", [workspace])).toEqual([{ count: 2 }]);

  const feed = z.object({ changes: z.array(SharedChange) }).parse(await (await call(`/api/v2/changes?after=${before!.cursor}`, device)).json());
  const adopted = new Map(feed.changes.map(change => [change.itemId, change]));
  expect([...adopted.keys()].sort()).toEqual(["old-link", "old-note"]);
  const change = adopted.get("old-link")!;
  expect(change).toMatchObject({ state: "active", grantEpoch: 1, snapshot: { fields: { title: "Old link", url } } });
  expect(change.version).toBeGreaterThan(legacyLink.version);

  const edit = await receipt(await call("/api/v2/commands", web, {
    version: 2, commandId: randomUUID(), op: "edit", itemId: "old-link", grantEpoch: 1, baseVersion: change.version, patch: { title: "Edited on the web" },
  }));
  expect(edit).toMatchObject({ status: "accepted", grantEpoch: 1 });
  const again = CloudCaptureReceipt.parse(await (await call("/api/v2/captures", web,
    link(url, { workspaceId: workspace, grantEpoch: "current", userNote: "Saved again" }))).json());
  expect(again).toMatchObject({ itemId: "old-link", disposition: "addedCapture" });
  const client = await connectMcp(workspace);
  try {
    const fetched = z.object({ grantEpoch: z.number(), metadata: z.object({ version: z.number() }) })
      .parse(toolResult(await client.callTool({ name: "fetch", arguments: { id: "old-note" } })));
    const updated = await client.callTool({ name: "update_item", arguments: {
      id: "old-note", expectedVersion: fetched.metadata.version, grantEpoch: fetched.grantEpoch, commandId: randomUUID(), fields: { body: "From MCP" },
    } });
    expect(updated.isError).not.toBe(true);
  } finally {
    await client.close();
  }
  const legacy = await put("old-note", { kind: "note", expectedVersion: change.version, fields: { title: "Old client" } });
  expect(legacy.status).toBe(409);
});

it("lets a browser in a legacy workspace keep saving links through the legacy API", async () => {
  const { RemoteRepository } = await import("../../web/src/storage.js");
  const repository = await RemoteRepository.connect(origin, "legacy-browser", password);
  expect(repository.capabilities.sharedCommands).toBe(false);
  const saved = await repository.captureLink({ requestId: randomUUID(), url: "https://example.com/legacy-browser", title: "Legacy browser", userNote: "" });
  expect(saved.fields.url).toBe("https://example.com/legacy-browser");
  await repository.close();
});

it("reports an existing grant-backed item as a creation conflict so reruns stay idempotent", async () => {
  const workspace = "upgraded-import";
  await call("/api/v2/workspace", await token(workspace), {});
  const items = new Items(db, workspace);
  const topic = await items.capture("project", { title: "Imported topic" }, "topic-id");
  const rerun = await items.capture("project", { title: "Imported topic" }, "topic-id").catch((error: unknown) => error);
  expect(rerun).toBeInstanceOf(Conflict);
  expect(rerun instanceof Conflict && rerun.current).toEqual(topic);
  expect(await db.query("SELECT state FROM cloud_grants WHERE workspace=$1 AND item_id='topic-id'", [workspace])).toEqual([{ state: "active" }]);
});

it("lets a browser tab opened before the upgrade keep saving with the same request IDs", async () => {
  const workspace = "tab-before-upgrade";
  const device = await token(workspace);
  const { RemoteRepository } = await import("../../web/src/storage.js");
  const [links, notes] = await Promise.all([RemoteRepository.connect(origin, workspace, password), RemoteRepository.connect(origin, workspace, password)]);
  expect(links.capabilities.sharedCommands).toBe(false);
  const capture = { requestId: randomUUID(), url: "https://example.com/tab-before-upgrade", title: "Before", userNote: "" };
  const landed = await links.captureLink(capture);
  const fromOldBrowser = { requestId: randomUUID(), url: "https://example.com/old-browser", title: "Original", userNote: "" };
  const session = await token(workspace, "/api/session");
  const oldItem = CloudItem.parse(await (await call(`/api/items/${fromOldBrowser.requestId}`, session, {
    kind: "resource", expectedVersion: 0, deleted: false,
    fields: { title: fromOldBrowser.title, url: fromOldBrowser.url, body: fromOldBrowser.userNote, inbox: true },
  }, "PUT")).json());
  expect((await call(`/api/items/${oldItem.id}`, session, {
    kind: "resource", expectedVersion: oldItem.version, deleted: false, fields: { title: "Edited later" },
  }, "PUT")).status).toBe(200);
  expect((await call("/api/v2/workspace", device, {})).status).toBe(200);
  const retried = await links.captureLink(capture);
  expect(retried.id).toBe(landed.id);
  expect(links.capabilities.sharedCommands).toBe(true);
  expect(await links.captureLink(capture)).toEqual(retried);
  await expect(links.captureLink({ ...capture, userNote: "Different content" })).rejects.toThrow("different capture");
  expect(await links.captureLink(fromOldBrowser)).toMatchObject({ id: oldItem.id, fields: { title: "Edited later" } });
  await expect(links.captureLink({ ...fromOldBrowser, title: "Edited later" })).rejects.toThrow("different capture");
  expect(await db.query("SELECT 1 FROM cloud_capture_occurrences WHERE workspace=$1", [workspace])).toEqual([]);
  const fresh = await links.captureLink({ ...capture, requestId: randomUUID(), userNote: "After" });
  expect(fresh.id).toBe(landed.id);
  const note = await notes.put("tab-note", { kind: "note", expectedVersion: 0, deleted: false, fields: { title: "From an old tab" } });
  expect(notes.capabilities.sharedCommands).toBe(true);
  expect(await db.query("SELECT state FROM cloud_grants WHERE workspace=$1 AND item_id=$2", [workspace, note.id])).toEqual([{ state: "active" }]);
  await Promise.all([links.close(), notes.close()]);
});

it("queries workspace status when the previous v2 server omits the capability flag", async () => {
  const { RemoteRepository } = await import("../../web/src/storage.js");
  const real = globalThis.fetch;
  const older = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) =>
    String(input).endsWith("/api/capabilities")
      ? Response.json({ protocol: 2, sharedCommands: true })
      : real(input, init));
  try {
    const repository = await RemoteRepository.connect(origin, "previous-v2-server", password);
    expect(repository.capabilities.sharedCommands).toBe(false);
    expect(older.mock.calls.filter(([url]) => String(url).endsWith("/api/v2/workspace"))).toHaveLength(1);
    const saved = await repository.captureLink({ requestId: randomUUID(), url: "https://example.com/previous-v2", title: "Legacy", userNote: "" });
    expect(await repository.put(saved.id, { kind: "resource", expectedVersion: saved.version, deleted: false, fields: { title: "Updated" } }))
      .toMatchObject({ fields: { title: "Updated" } });
  } finally {
    older.mockRestore();
  }
});

it("fails negotiation when an unadvertised workspace status endpoint returns an error besides 404", async () => {
  const { RemoteRepository } = await import("../../web/src/storage.js");
  const real = globalThis.fetch;
  const older = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.endsWith("/api/capabilities")) return Response.json({ protocol: 2, sharedCommands: true });
    if (url.endsWith("/api/v2/workspace")) return new Response(null, { status: 401 });
    return real(input, init);
  });
  try {
    await expect(RemoteRepository.connect(origin, "expired-v2-session", password)).rejects.toThrow("Your session ended");
  } finally {
    older.mockRestore();
  }
});

it("treats a v2 server without workspace negotiation as using shared commands", async () => {
  const { RemoteRepository } = await import("../../web/src/storage.js");
  const real = globalThis.fetch;
  const older = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.endsWith("/api/capabilities")) return Response.json({ protocol: 2, sharedCommands: true, semanticSearch: false });
    if (url.endsWith("/api/v2/workspace")) return new Response(null, { status: 404 });
    return real(input, init);
  });
  try {
    const repository = await RemoteRepository.connect(origin, "older-v2-server", password);
    expect(repository.capabilities.sharedCommands).toBe(true);
  } finally {
    older.mockRestore();
  }
});

it("resolves a saved request before it chooses a write path across client versions", async () => {
  const workspace = "retry-versions";
  const device = await token(workspace), web = await token(workspace, "/api/session");
  const client = await connectMcp(workspace);
  const requestId = randomUUID();
  const save = { name: "capture", arguments: { requestId, kind: "resource", title: "Legacy MCP", url: "https://example.com/retry-versions" } };
  try {
    expect((await client.callTool(save)).isError).not.toBe(true);
    expect((await call("/api/v2/workspace", device, {})).status).toBe(200);
    const adopted = await new Items(db, workspace).get(requestId);
    expect(toolResult(await client.callTool(save))).toMatchObject({ reused: true, item: { id: requestId } });
    expect(await new Items(db, workspace).get(requestId)).toEqual(adopted);
    expect(await db.query("SELECT 1 FROM cloud_capture_occurrences WHERE workspace=$1", [workspace])).toEqual([]);
  } finally {
    await client.close();
  }

  const older = link("https://example.com/older-client", { workspaceId: workspace, userNote: "Saved by an older client" });
  const first = CloudCaptureReceipt.parse(await (await call("/api/v2/captures", web, older)).json());
  for (const grantEpoch of ["current", first.grantEpoch]) {
    const retry = await call("/api/v2/captures", web, { ...older, grantEpoch });
    expect(retry.status).toBe(200);
    expect(CloudCaptureReceipt.parse(await retry.json())).toEqual(first);
  }
  const changed = await call("/api/v2/captures", web, { ...older, grantEpoch: "current", userNote: "Different content" });
  expect(changed.status).toBe(409);
  expect(await changed.json()).toMatchObject({ errorCode: "requestMismatch" });
});

it("rejects an MCP retry that changes its item kind in either direction", async () => {
  const workspace = "retry-mcp-kind";
  await call("/api/v2/workspace", await token(workspace), {});
  const client = await connectMcp(workspace);
  try {
    const link = { kind: "resource", url: "https://example.com/retry-mcp-kind", title: "Link" };
    const note = { kind: "note", title: "Note" };
    for (const [original, changed] of [[link, note], [note, link]]) {
      const requestId = randomUUID();
      const save = (fields: typeof original) => client.callTool({ name: "capture", arguments: { requestId, ...fields } });
      const first = await save(original);
      expect(first.isError).not.toBe(true);
      const retry = await save(changed);
      expect(retry.isError).toBe(true);
      expect(JSON.stringify(retry.content)).toContain("different capture");
      expect((await save(original)).isError).not.toBe(true);
    }
    expect(await db.query("SELECT 1 FROM cloud_items WHERE workspace=$1", [workspace])).toHaveLength(2);
    expect(await db.query("SELECT 1 FROM cloud_capture_occurrences WHERE workspace=$1", [workspace])).toHaveLength(1);
  } finally {
    await client.close();
  }
});

it("replays an uppercase legacy MCP capture by its original item ID and content", async () => {
  const workspace = "retry-uppercase-mcp";
  const requestId = randomUUID().toUpperCase();
  const items = new Items(db, workspace);
  const fields = { title: "Original title", body: "Original body", tags: [], inbox: true };
  const original = await items.put(requestId, { kind: "note", expectedVersion: 0, deleted: false, fields });
  await items.put(requestId, { kind: "note", expectedVersion: original.version, deleted: false, fields: { title: "Edited title" } });
  expect((await call("/api/v2/workspace", await token(workspace), {})).status).toBe(200);
  const client = await connectMcp(workspace);
  try {
    const save = (title: string) => client.callTool({ name: "capture", arguments: { requestId, kind: "note", title, body: fields.body } });
    expect(toolResult(await save(fields.title))).toMatchObject({ reused: true, item: { id: requestId, fields: { title: "Edited title" } } });
    expect((await save("Edited title")).isError).toBe(true);
    expect(await db.query("SELECT id FROM cloud_items WHERE workspace=$1", [workspace])).toEqual([{ id: requestId }]);
  } finally {
    await client.close();
  }
});

it("replays legacy links and checks strict URL rules only for new protocol 2 writes", async () => {
  const workspace = "retry-legacy-url";
  const session = await token(workspace, "/api/session");
  const url = "https://placeholder@example.com/path";
  const title = "Saved as protocol 1";
  const requestId = randomUUID();
  const fields = { url, title, body: "", tags: [], inbox: true };
  const items = new Items(db, workspace);
  await items.put(requestId, { kind: "resource", expectedVersion: 0, deleted: false, fields });
  const client = await connectMcp(workspace);
  try {
    const mcpSave = (id: string) => client.callTool({ name: "capture", arguments: { requestId: id, kind: "resource", title, url } });
    const browserId = randomUUID();
    const browserSave = (id: string) => call("/api/v2/browser-captures", session, { requestId: id, url, title, userNote: "" });
    expect(toolResult(await mcpSave(requestId))).toMatchObject({ reused: true, item: { id: requestId } });
    const browser = await browserSave(browserId);
    expect(browser.status).toBe(200);
    expect(await browser.json()).toMatchObject({ protocol: 1, item: { id: browserId, fields: { url } } });
    const anotherLegacyId = randomUUID();
    expect(toolResult(await mcpSave(anotherLegacyId))).toMatchObject({ item: { id: anotherLegacyId, fields: { url } } });
    expect((await call("/api/v2/workspace", await token(workspace), {})).status).toBe(200);
    expect(toolResult(await mcpSave(requestId))).toMatchObject({ reused: true, item: { id: requestId } });
    const replay = await browserSave(browserId);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ protocol: 2, item: { id: browserId } });
    expect((await mcpSave(randomUUID())).isError).toBe(true);
    expect((await browserSave(randomUUID())).status).toBe(400);
    expect(await db.query("SELECT id FROM cloud_items WHERE workspace=$1", [workspace])).toHaveLength(3);
    expect(await db.query("SELECT 1 FROM cloud_capture_occurrences WHERE workspace=$1", [workspace])).toEqual([]);
  } finally {
    await client.close();
  }
});

it("matches an explicit capture retry generation against the saved generation", async () => {
  const workspace = "retry-generation";
  const web = await token(workspace, "/api/session");
  const capture = link("https://example.com/retry-generation", { workspaceId: workspace, grantEpoch: "current" });
  const first = CloudCaptureReceipt.parse(await (await call("/api/v2/captures", web, capture)).json());
  for (const grantEpoch of [undefined, "current", first.grantEpoch]) {
    const replay = await call("/api/v2/captures", web, { ...capture, grantEpoch });
    expect(replay.status).toBe(200);
    expect(CloudCaptureReceipt.parse(await replay.json())).toEqual(first);
  }
  const wrong = await call("/api/v2/captures", web, { ...capture, grantEpoch: 999 });
  expect(wrong.status).toBe(409);
  expect(await wrong.json()).toMatchObject({ errorCode: "requestMismatch" });
});

it("saves a long shared browser URL with a title inside the field limit", async () => {
  const workspace = "long-browser-link";
  await call("/api/v2/workspace", await token(workspace), {});
  const { RemoteRepository } = await import("../../web/src/storage.js");
  const repository = await RemoteRepository.connect(origin, workspace, password);
  try {
    const url = "https://example.com/" + "a".repeat(1200);
    const input = { requestId: randomUUID(), url, title: "", userNote: "" };
    const item = await repository.captureLink(input);
    expect(item.fields).toMatchObject({ url, title: url.slice(0, 1000) });
    expect(await repository.captureLink(input)).toEqual(item);
  } finally {
    await repository.close();
  }
});
