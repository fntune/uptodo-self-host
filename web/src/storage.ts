import { openDB } from "idb";
import { z } from "zod";
import { CloudCaptureReceipt, CloudItem, Mutation, ID, SearchResult, SharedChange, SharedReceipt, matches } from "@uptodo/protocol";
import type { DBSchema, IDBPDatabase } from "idb";
import type { Capabilities, LinkCapture, Repository, SharedCommand } from "@uptodo/protocol";

interface Vault extends DBSchema {
  items: { key: string; value: CloudItem };
  revisions: { key: string; value: CloudItem };
  meta: { key: string; value: number };
}
export class VersionConflict extends Error {
  constructor(readonly current?: CloudItem) { super("This item changed elsewhere. Your draft is still here; save a copy or load the latest version."); }
}
function linkMutation(capture: LinkCapture): Mutation {
  return {
    kind: "resource", expectedVersion: 0, deleted: false,
    fields: { title: capture.title || capture.url, url: capture.url, body: capture.userNote, inbox: true },
  };
}
type BrowserCommand = SharedCommand extends infer Command
  ? Command extends SharedCommand ? Omit<Command, "version" | "commandId"> : never
  : never;
export class LocalRepository implements Repository {
  readonly capabilities = { location: "device", keywordSearch: true, semanticSearch: false, remoteMCP: false } as const;
  private constructor(readonly db: IDBPDatabase<Vault>) {}
  static async open(name = "uptodo-personal-v1"): Promise<LocalRepository> {
    return new LocalRepository(await openDB<Vault>(name, 1, { upgrade(db) { db.createObjectStore("items", { keyPath: "id" }); db.createObjectStore("revisions"); db.createObjectStore("meta"); } }));
  }
  async list(): Promise<CloudItem[]> { return z.array(CloudItem).parse(await this.db.getAll("items")).filter(item => !item.deleted).sort((a, b) => b.version - a.version); }
  async get(id: string): Promise<CloudItem | undefined> { const item = await this.db.get("items", ID.parse(id)); return item ? CloudItem.parse(item) : undefined; }
  async put(id: string, mutation: Mutation): Promise<CloudItem> {
    ID.parse(id); mutation = Mutation.parse(mutation);
    const tx = this.db.transaction(["items", "revisions", "meta"], "readwrite");
    const store = tx.objectStore("items"), current = await store.get(id);
    if ((current?.version ?? 0) !== mutation.expectedVersion || (current?.deleted && !mutation.republish)) { await tx.done; throw new VersionConflict(current); }
    const version = (await tx.objectStore("meta").get("version") ?? 0) + 1;
    const item = CloudItem.parse({ id, kind: current?.kind ?? mutation.kind, fields: mutation.deleted ? {} : { ...current?.fields, ...mutation.fields }, version, deleted: mutation.deleted });
    if (current) await tx.objectStore("revisions").put(current, `${id}:${current.version}`);
    await store.put(item); await tx.objectStore("meta").put(version, "version"); await tx.done; return item;
  }
  async search(query: string): Promise<CloudItem[]> { return (await this.list()).filter(item => matches(item, query)); }
  captureLink(capture: LinkCapture): Promise<CloudItem> { return this.put(capture.requestId, linkMutation(capture)); }
  async close(): Promise<void> { this.db.close(); }
}

export interface CloudAccount {
  action: "signup" | "login" | "enroll";
  username: string;
  registrationKey?: string;
}
const Connection = z.object({
  id: z.uuid(), clientName: z.string(), projectId: ID.nullable(), scopes: z.array(z.string()),
  createdAt: z.coerce.date(), expires: z.coerce.date(),
});
export type AssistantConnection = z.infer<typeof Connection>;
const Processing = z.object({
  aiEnabled: z.boolean(),
  providers: z.array(z.string().min(1)),
  monthlyLimitMicros: z.number().int().nonnegative(),
});
export type Processing = z.infer<typeof Processing>;
const ServerCapabilities = z.object({
  sharedCommands: z.boolean().optional(), semanticSearch: z.boolean().optional(), workspaceProtocol: z.boolean().optional(),
  captureReplay: z.boolean().optional(),
});
class UpgradeRequired extends Error {}
class RequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
export class RemoteRepository implements Repository {
  private readonly pendingCommands = new Map<string, string>();
  private sharedCommands = false;
  private semantic = false;
  private captureReplay = false;
  private constructor(readonly origin: string, private readonly token: string, readonly workspace: string) {}
  get capabilities(): Capabilities {
    return { location: "server", keywordSearch: true, semanticSearch: this.semantic, remoteMCP: true, sharedCommands: this.sharedCommands };
  }
  static async connect(origin: string, workspace: string, password: string, account?: CloudAccount): Promise<RemoteRepository> {
    const url = new URL(origin);
    if ((url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new Error("Use an HTTPS server origin, or HTTP on localhost.");
    const response = await fetch(`${url.origin}/api/session`, {
      method: "POST", mode: "cors", credentials: "omit", redirect: "error", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...account, workspace: ID.parse(workspace), password }), signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) {
      if (response.status === 401) throw new Error(account?.action === "signup"
        ? "Check the registration key and account details." : "Check your sign-in details and workspace ID.");
      if (response.status === 409) throw new Error("The username or workspace is unavailable. Sign in if you already have an account.");
      if (response.status === 429) throw new Error("Too many attempts. Try again in one minute.");
      throw new Error("Could not connect. Check the server address, browser origin settings and connection.");
    }
    const result = z.object({ token: z.string(), workspace: ID }).parse(await response.json());
    const repository = new RemoteRepository(url.origin, result.token, result.workspace);
    await repository.negotiate();
    return repository;
  }
  async connections(): Promise<AssistantConnection[]> {
    const result = await this.request("/api/connections");
    return z.object({ connections: z.array(Connection) }).parse(await result.json()).connections;
  }
  async revokeConnection(id: string): Promise<void> {
    await this.request(`/api/connections/${z.uuid().parse(id)}`, "DELETE");
  }
  async processing(): Promise<Processing | undefined> {
    try {
      return Processing.parse(await (await this.request("/api/processing")).json());
    } catch (error) {
      if (error instanceof RequestError && error.status === 404) return;
      throw error;
    }
  }
  async setProcessing(aiEnabled: boolean, providers: string[]): Promise<Processing> {
    const response = await this.request("/api/processing", "PUT", { aiEnabled, providers });
    return Processing.parse(await response.json());
  }
  private async negotiate(): Promise<boolean> {
    const response = await fetch(`${this.origin}/api/capabilities`, { mode: "cors", credentials: "omit", signal: AbortSignal.timeout(10000) });
    const options = response.ok ? ServerCapabilities.parse(await response.json()) : {};
    this.semantic = options.semanticSearch === true;
    this.captureReplay = options.captureReplay === true;
    if (!options.sharedCommands) this.sharedCommands = false;
    else if (options.workspaceProtocol === false) this.sharedCommands = true;
    else {
      try {
        const state = z.object({ protocol: z.union([z.literal(1), z.literal(2)]) }).parse(await (await this.request("/api/v2/workspace")).json());
        this.sharedCommands = state.protocol === 2;
      } catch (error) {
        if (options.workspaceProtocol !== undefined || !(error instanceof RequestError) || error.status !== 404) throw error;
        this.sharedCommands = true;
      }
    }
    return this.sharedCommands;
  }
  // The workspace can upgrade between negotiation and the first write.
  private async legacyOr<T>(legacy: () => Promise<T>, shared: () => Promise<T>): Promise<T> {
    try {
      return await legacy();
    } catch (error) {
      if (!(error instanceof UpgradeRequired) || !await this.negotiate()) throw error;
      return shared();
    }
  }
  // A previous write can succeed even when its response is lost.
  private async savedOr(id: string, write: () => Promise<CloudItem>): Promise<CloudItem> {
    const saved = await this.get(id);
    return saved && !saved.deleted ? saved : write();
  }
  private async request(path: string, method = "GET", body?: unknown, callerSignal?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(20000);
    const signal = callerSignal ? AbortSignal.any([timeout, callerSignal]) : timeout;
    const response = await fetch(`${this.origin}${path}`, { method, mode: "cors", credentials: "omit", headers: { Authorization: `Bearer ${this.token}`, ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), signal });
    if (response.status === 409) {
      const result = z.object({ current: CloudItem.optional(), errorCode: z.string().optional(), error: z.string().optional() }).parse(await response.json());
      if (result.errorCode === "upgradeRequired") throw new UpgradeRequired(result.error ?? "This workspace now uses shared commands.");
      if (result.errorCode) throw new Error(result.error ?? "The server rejected this operation.");
      throw new VersionConflict(result.current);
    }
    if (!response.ok) throw new RequestError(response.status, response.status === 401 ? "Your session ended. Reconnect in Data & connections. Your unsaved draft is still here." : "Could not reach your server. Your draft is still here; retry when online.");
    return response;
  }
  async list(): Promise<CloudItem[]> {
    const items = new Map<string, CloudItem>(); let cursor = 0;
    for (;;) {
      const page = z.object({ items: z.array(CloudItem), cursor: z.number(), hasMore: z.boolean() }).parse(await (await this.request(`/api/items?after=${cursor}`)).json());
      for (const item of page.items) items.set(item.id, item);
      if (!page.hasMore) break;
      if (page.cursor <= cursor) throw new Error("The server returned a non-advancing cursor.");
      cursor = page.cursor;
    }
    return [...items.values()].filter(item => !item.deleted).sort((a, b) => b.version - a.version);
  }
  async get(id: string): Promise<CloudItem | undefined> { return CloudItem.nullable().parse(await (await this.request(`/api/items/${ID.parse(id)}`)).json()) ?? undefined; }
  private async sharedItem(id: string): Promise<SharedChange | null> {
    return SharedChange.nullable().parse(await (await this.request(`/api/v2/items/${ID.parse(id)}`)).json());
  }
  private async submitCommand(input: BrowserCommand): Promise<SharedReceipt> {
    const key = JSON.stringify(input);
    const commandId = this.pendingCommands.get(key) ?? crypto.randomUUID();
    this.pendingCommands.set(key, commandId);
    return SharedReceipt.parse(await (await this.request("/api/v2/commands", "POST", { version: 2, commandId, ...input })).json());
  }
  private async itemAfter(receipt: SharedReceipt): Promise<CloudItem> {
    const item = await this.get(receipt.itemId);
    for (const [key, id] of this.pendingCommands) if (id === receipt.commandId) this.pendingCommands.delete(key);
    const expectedDeleted = receipt.state !== "active";
    if (receipt.status !== "accepted" || !item || item.deleted !== expectedDeleted) throw new VersionConflict(item);
    return item;
  }
  async captureLink(capture: LinkCapture): Promise<CloudItem> {
    if (this.captureReplay) {
      const result = z.object({ item: CloudItem, protocol: z.union([z.literal(1), z.literal(2)]) })
        .parse(await (await this.request("/api/v2/browser-captures", "POST", capture)).json());
      this.sharedCommands = result.protocol === 2;
      return result.item;
    }
    if (this.sharedCommands) return this.captureShared(capture);
    return this.legacyOr(() => this.putLegacy(capture.requestId, linkMutation(capture)),
      () => this.savedOr(capture.requestId, () => this.captureShared(capture)));
  }
  private async captureShared(capture: LinkCapture): Promise<CloudItem> {
    const receipt = CloudCaptureReceipt.parse(await (await this.request("/api/v2/captures", "POST", {
      version: 2, requestId: capture.requestId, workspaceId: this.workspace, grantEpoch: "current", visibility: "cloud", intent: "save",
      input: { type: "link", url: capture.url }, title: capture.title, userNote: capture.userNote, provenance: { entrypoint: "web" },
    })).json());
    const item = await this.get(receipt.itemId);
    if (!item || item.deleted) throw new VersionConflict(item);
    return item;
  }
  async put(id: string, mutation: Mutation): Promise<CloudItem> {
    id = ID.parse(id);
    mutation = Mutation.parse(mutation);
    if (this.sharedCommands) return this.putShared(id, mutation);
    return this.legacyOr(() => this.putLegacy(id, mutation),
      () => mutation.expectedVersion ? this.putShared(id, mutation) : this.savedOr(id, () => this.putShared(id, mutation)));
  }
  private async putShared(id: string, mutation: Mutation): Promise<CloudItem> {
    if (!mutation.expectedVersion && !mutation.deleted) {
      return this.itemAfter(await this.submitCommand({ op: "share", itemId: id, grantEpoch: 0, baseVersion: 0, kind: mutation.kind, fields: mutation.fields }));
    }
    const current = mutation.expectedVersion ? await this.sharedItem(id) : null;
    if (!current) return this.putLegacy(id, mutation);
    if (current.state !== "active") throw new VersionConflict(await this.get(id));
    if (mutation.deleted) return this.itemAfter(await this.submitCommand({
      op: "delete", itemId: id, grantEpoch: current.grantEpoch, baseVersion: mutation.expectedVersion,
    }));
    const input: BrowserCommand = { op: "edit", itemId: id, grantEpoch: current.grantEpoch, baseVersion: mutation.expectedVersion, patch: mutation.fields };
    const first = await this.submitCommand(input);
    if (first.status !== "conflict" || !first.safeRebase) return this.itemAfter(first);
    const replacement = await this.submitCommand({
      ...input, baseVersion: first.version, rootIntentId: first.commandId, replacesCommandId: first.commandId,
    });
    const item = await this.itemAfter(replacement);
    this.pendingCommands.delete(JSON.stringify(input));
    return item;
  }
  private async putLegacy(id: string, mutation: Mutation): Promise<CloudItem> {
    return CloudItem.parse(await (await this.request(`/api/items/${id}`, "PUT", mutation)).json());
  }
  async makePrivate(item: CloudItem): Promise<CloudItem> {
    const current = await this.sharedItem(item.id);
    const receipt = await this.submitCommand({
      op: "beginPrivate", itemId: item.id, grantEpoch: current?.grantEpoch ?? 0, baseVersion: item.version,
    });
    return this.itemAfter(receipt);
  }
  async search(query: string): Promise<SearchResult[]> { return z.array(SearchResult).parse(await (await this.request(`/api/search?q=${encodeURIComponent(query)}`)).json()); }
  async semanticSearch(query: string, signal: AbortSignal) {
    const response = await this.request(`/api/search?q=${encodeURIComponent(query)}&semantic=1`, "GET", undefined, signal);
    return { results: z.array(SearchResult).parse(await response.json()), hybrid: response.headers.get("X-UpTodo-Search-Mode") === "hybrid" };
  }
  async automation(signal?: AbortSignal): Promise<unknown> {
    const [history, spend] = await Promise.all([
      this.request("/api/v2/automation/runs", "GET", undefined, signal).then(response => response.json()),
      this.request("/api/v2/automation/spend", "GET", undefined, signal).then(response => response.json()),
    ]);
    return { history, spend };
  }
  async close(): Promise<void> { await this.request("/api/session", "DELETE"); }
}
const Export = z.object({ format: z.literal("uptodo-items"), version: z.literal(1), items: z.array(CloudItem).max(100000) }).strict();
export function exportItems(items: CloudItem[]): string { return JSON.stringify({ format: "uptodo-items", version: 1, items: items.filter(item => !item.deleted) }, null, 2); }
export async function importItems(repository: Repository, content: string): Promise<number> {
  const data = Export.parse(JSON.parse(content));
  const items = data.items.filter(item => !item.deleted);
  if (new Set(items.map(item => item.id)).size !== items.length) throw new Error("The export contains duplicate item IDs.");
  const existing = new Map((await repository.list()).map(item => [item.id, item]));
  for (const item of items) {
    const prior = existing.get(item.id) ?? await repository.get(item.id);
    if (prior && (prior.deleted || prior.kind !== item.kind || JSON.stringify(prior.fields) !== JSON.stringify(item.fields))) throw new Error(`Import stopped: ${item.fields.title || item.id} already exists with different content. No items have been imported.`);
  }
  let count = 0;
  for (const item of items) if (!existing.has(item.id)) {
    await repository.put(item.id, { kind: item.kind, fields: item.fields, expectedVersion: 0, deleted: false }); count++;
  }
  return count;
}
