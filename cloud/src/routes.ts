import { decision, processingProviders, Processing } from "./hosting/processing.js";
import { Media } from "./enrichment/media/attachments.js";
import { configuredMedia, type MediaStore } from "./enrichment/media/store.js";
import express, { type ErrorRequestHandler } from "express";
import { z } from "zod";
import { mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CloudLinkCapture, SharedCommand, maximumRequestBytes } from "@uptodo/protocol";
import type { EmbeddingProfile } from "./semantic/provider.js";
import type { Database } from "./db.js";
import { ensureSetup } from "./d1/setup.js";
import { ensureVercelSetup, type SetupStore } from "./hosting/vercel-setup.js";
import { upgradeD1Workspace } from "./d1/workspace.js";
import { enrichmentRouter } from "./enrichment/routes.js";
import { automationRouter } from "./automation/routes.js";
import { Auth, page, rateLimiter, scopes } from "./auth.js";
import { captureClient, captureLink, captureTitle, CaptureConflict } from "./capture.js";
import { Items, ID, Mutation, Conflict, ManagedItem, workspaceWriteLock } from "./items.js";
import { upgradeWorkspace, workspaceProtocol } from "./workspace.js";
import { CommandMismatch, SharedItems } from "./shared.js";
import { lookup } from "./lookup.js";
import type { Research } from "./hosting/jobs.js";
import { mcp } from "./mcp.js";
import { SemanticSearch } from "./semantic/search.js";

const requestBodyError = z.object({ status: z.number().int().min(400).max(499), expose: z.literal(true) });
export interface Config {
  origin: string;
  passwordHash?: string;
  registrationKey?: string;
  setupStore?: SetupStore;
  research?: Research;
  transcription?: string;
  cronSecret?: string;
  webOrigins?: string[];
  trustProxy?: number;
  cloudflareIngress?: boolean;
  captureV2Key?: string;
  embedding?: EmbeddingProfile;
  media?: MediaStore;
  staging?: boolean;
}
export function createApp(db: Database, config: Config, app = express()) {
  const captureV2Key = config.captureV2Key;
  const media = captureV2Key ? config.media ?? configuredMedia() : undefined;
  const providers = processingProviders(config.embedding, config.transcription);
  const semantic = captureV2Key && config.embedding ? new SemanticSearch(db, config.embedding, fetch, config.transcription) : undefined;
  app.disable("x-powered-by"); app.set("trust proxy", config.trustProxy ?? 0);
  app.use((_req, res, next) => {
    res.set({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" }); next();
  });
  app.use("/api", (req, res, next) => {
    const origin = req.headers.origin;
    if (origin) {
      if (![config.origin, ...(config.webOrigins ?? [])].includes(origin)) { res.status(403).json({ error: "Browser origin is not allowed by this server" }); return; }
      res.set({ "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS", "Access-Control-Allow-Headers": "Authorization, Content-Type, If-None-Match", "Access-Control-Expose-Headers": "X-UpTodo-Search-Mode", "Access-Control-Max-Age": "600", Vary: "Origin" });
    }
    if (req.method === "OPTIONS") { res.sendStatus(204); return; }
    next();
  });
  app.use(express.json({ limit: maximumRequestBytes }), express.urlencoded({ extended: false, limit: "8kb" }));
  const auth = new Auth(db, config.origin, config.passwordHash, config.registrationKey, config.setupStore);
  async function prepareRegistration() {
    if (db.d1) await ensureSetup(db, config.origin);
    else if (config.setupStore) await ensureVercelSetup(db, config.origin, config.setupStore);
  }
  app.get("/connect", (_req, res) => res.send(page("UpTodo Cloud", `<p>Your selected knowledge, available wherever you work.</p><p>Connect your native app in <strong>Settings → Web &amp; MCP access</strong>, then use this address in an MCP client:</p><p><code>${config.origin}/mcp</code></p><p>OAuth permissions cover reading selected items and, when approved, capturing and editing. Screen history stays private. Search, fetch, capture, task triage, relationships, resources and planning prompts are available.</p>`)));
  app.get("/health", async (_req, res) => {
    if (db.d1 || config.setupStore) await prepareRegistration();
    else await db.query("SELECT 1");
    res.json({ status: "ok", service: "uptodo-cloud", protocol: 1 });
  });
  const limit = rateLimiter(db, config.cloudflareIngress);
  app.use("/register", limit(20, { seconds: 3600, max: 20 }));
  app.use("/authorize", limit(20, { seconds: 900, max: 100 }));
  app.use(["/token", "/revoke"], limit(20, { seconds: 900, max: 50 }));
  app.use(["/consent", "/api/device", "/api/session"], limit(20));
  auth.routes(app);
  const processing = new Processing(db, providers);
  app.get("/api/processing", auth.device, async (_req, res) => {
    res.json(await processing.get(ID.parse(res.locals.workspace)));
  });
  app.put("/api/processing", auth.device, async (req, res) => {
    const current = await processing.set(ID.parse(res.locals.workspace), decision.parse(req.body));
    if (!current) { res.status(409).json({ error: "Review the current providers before allowing AI." }); return; }
    res.json(current);
  });
  // The SDK's default memory stores start timers on import into a Worker. PostgreSQL enforces the same limits above.
  const sharedLimits = { rateLimit: false } as const;
  app.use(mcpAuthRouter({
    provider: auth, issuerUrl: new URL(config.origin), resourceServerUrl: new URL(auth.resource),
    scopesSupported: scopes, resourceName: "UpTodo selected workspace",
    authorizationOptions: sharedLimits, clientRegistrationOptions: sharedLimits,
    tokenOptions: sharedLimits, revocationOptions: sharedLimits,
  }));
  app.use("/mcp", limit(240), requireBearerAuth({ verifier: auth, resourceMetadataUrl: `${config.origin}/.well-known/oauth-protected-resource/mcp` }));
  app.post("/mcp", async (req, res) => {
    if (req.headers.origin && req.headers.origin !== config.origin) { res.status(403).json({ error: "Origin not allowed" }); return; }
    if (!req.auth) { res.sendStatus(401); return; }
    const server = mcp(db, req.auth, captureV2Key, semantic, config.origin, config.research);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { void transport.close(); void server.close(); });
    await server.connect(transport); await transport.handleRequest(req, res, req.body);
  });
  app.get("/mcp", (_req, res) => res.status(405).set("Allow", "POST").json({ error: "Use Streamable HTTP POST. This server does not need a persistent session." }));
  app.delete("/mcp", (_req, res) => res.sendStatus(204));
  app.get("/api/capabilities", async (_req, res) => {
    await prepareRegistration();
    const semanticSearch = await semantic?.available().catch(() => false) ?? false;
    res.json({ authMode: config.passwordHash ? "owner" : "accounts", registrationKeyRequired: !!db.d1 || !!config.setupStore || !!config.registrationKey, research: !!config.research, attachments: !!media, protocol: captureV2Key ? 2 : 1, sharedCommands: !!captureV2Key, workspaceProtocol: !!captureV2Key, captureReplay: !!captureV2Key, semanticSearch });
  });
  app.post("/api/sharing-state", auth.device, async (req, res) => {
    const { itemIds } = z.object({ itemIds: z.array(ID).min(1).max(100) }).strict().parse(req.body);
    const items = new Items(db, ID.parse(res.locals.workspace));
    res.json({ active: await items.sharingState(itemIds) });
  });
  if (captureV2Key) {
    app.use("/api/v2", enrichmentRouter(db, auth.device, media, config.staging ? 60_000 : undefined));
    app.use("/api/v2/automation", auth.device, automationRouter(db));
    app.post("/api/v2/commands", auth.device, async (req, res) => {
      const command = SharedCommand.parse(req.body);
      const regrant = command.op === "share" && (command.grantEpoch !== 0 || command.baseVersion !== 0);
      if ((regrant || command.op === "finalizePrivate" || (command.op === "edit" && command.recoversCommandId)) && res.locals.nativeDevice !== true) {
        res.status(403).json({ error: "This operation requires an authorized native device." });
        return;
      }
      const shared = new SharedItems(db, ID.parse(res.locals.workspace), captureV2Key);
      res.json(await shared.command(command));
    });
    app.post("/api/v2/command-receipts", auth.device, async (req, res) => {
      if (res.locals.nativeDevice !== true) {
        res.status(403).json({ error: "This operation requires an authorized native device." });
        return;
      }
      const { commandIds } = z.object({ commandIds: z.array(z.uuid()).min(1).max(100) }).parse(req.body);
      const shared = new SharedItems(db, ID.parse(res.locals.workspace), captureV2Key);
      res.json(await shared.commandReceipts(commandIds));
    });
    app.get("/api/v2/command-receipts/:id", auth.device, async (req, res) => {
      if (res.locals.nativeDevice !== true) {
        res.status(403).json({ error: "This operation requires an authorized native device." });
        return;
      }
      const shared = new SharedItems(db, ID.parse(res.locals.workspace), captureV2Key);
      res.json({ receipt: await shared.commandReceipt(z.uuid().parse(req.params.id)) ?? null });
    });
    app.get("/api/v2/changes", auth.device, async (req, res) => {
      const after = z.coerce.number().int().nonnegative().default(0).parse(req.query.after);
      res.json(await new SharedItems(db, ID.parse(res.locals.workspace), captureV2Key).changes(after));
    });
    app.get("/api/v2/items/:id", auth.device, async (req, res) => {
      const shared = new SharedItems(db, ID.parse(res.locals.workspace), captureV2Key);
      res.json(await shared.current(ID.parse(req.params.id)) ?? null);
    });
    app.get("/api/v2/occurrences/:id", auth.device, async (req, res) => {
      const after = z.uuid().optional().parse(req.query.after);
      const shared = new SharedItems(db, ID.parse(res.locals.workspace), captureV2Key);
      res.json(await shared.occurrences(ID.parse(req.params.id), after));
    });
    app.get("/api/v2/preservation/:id", auth.device, async (req, res) => {
      if (res.locals.nativeDevice !== true) {
        res.status(403).json({ error: "This operation requires an authorized native device." });
        return;
      }
      const shared = new SharedItems(db, ID.parse(res.locals.workspace), captureV2Key);
      const preserved = await shared.preservation(ID.parse(req.params.id));
      if (!preserved) { res.sendStatus(404); return; }
      res.json(preserved);
    });
    app.get("/api/v2/workspace", auth.device, async (_req, res) => {
      res.json({ protocol: await workspaceProtocol(db, ID.parse(res.locals.workspace)) });
    });
    app.post("/api/v2/workspace", auth.device, async (_req, res) => {
      if (res.locals.nativeDevice !== true) {
        res.status(403).json({ error: "This operation requires an authorized native device." });
        return;
      }
      const workspace = ID.parse(res.locals.workspace);
      const adopted = db.d1 ? await upgradeD1Workspace(db, workspace, captureV2Key) : await db.transaction(async tx => {
        await tx.query(workspaceWriteLock, [workspace]);
        return upgradeWorkspace(tx, workspace, captureV2Key);
      });
      res.json({ protocol: 2, adopted });
    });
    app.post("/api/v2/captures", auth.device, async (req, res) => {
      const request = CloudLinkCapture.parse(req.body);
      if (request.workspaceId !== ID.parse(res.locals.workspace)) {
        res.status(403).json({ error: "This credential cannot save to the requested workspace." });
        return;
      }
      res.json(await captureLink(db, captureV2Key, request));
    });
    app.post("/api/v2/browser-captures", auth.device, async (req, res) => {
      const workspace = ID.parse(res.locals.workspace);
      const input = z.strictObject({ requestId: z.uuid(), url: z.string(), title: z.string(), userNote: z.string() }).parse(req.body);
      const link = {
        version: 2, workspaceId: workspace, requestId: input.requestId, grantEpoch: "current", visibility: "cloud", intent: "save",
        input: { type: "link", url: input.url }, title: input.title, userNote: input.userNote, provenance: { entrypoint: "web" },
      } satisfies z.input<typeof CloudLinkCapture>;
      const saved = await captureClient(db, workspace, captureV2Key, {
        requestId: link.requestId, kind: "resource", link,
        fields: Mutation.shape.fields.parse({ title: captureTitle(input.title, input.url), url: input.url, body: input.userNote, inbox: true }),
      });
      const item = saved.item ?? await new Items(db, workspace).get(saved.receipt.itemId);
      if (!item || item.deleted) throw new CaptureConflict("grantRevoked");
      res.json({ item, protocol: saved.protocol });
    });
  }
  app.use(["/api/items", "/api/search"], auth.device);
  app.get("/api/search", async (req, res) => {
    const query = z.string().trim().min(1).max(1000).parse(req.query.q);
    const search = await lookup(db, ID.parse(res.locals.workspace), query, 100, !!captureV2Key,
      req.query.semantic === "1" ? semantic : undefined);
    res.set("X-UpTodo-Search-Mode", search.mode).json(search.results);
  });
  app.get("/api/items/:id", async (req, res) => {
    res.json(await new Items(db, ID.parse(res.locals.workspace)).get(ID.parse(req.params.id)) ?? null);
  });
  app.get("/api/items", async (req, res) => {
    const after = z.coerce.number().int().nonnegative().default(0).parse(req.query.after);
    const items = await new Items(db, ID.parse(res.locals.workspace)).changes(after, 101);
    const page = items.slice(0, 100);
    res.json({ items: page, cursor: page.at(-1)?.version ?? after, hasMore: items.length > 100 });
  });
  app.put("/api/items/:id", async (req, res) => {
    const mutation = Mutation.parse(req.body);
    const workspace = ID.parse(res.locals.workspace);
    if (captureV2Key && await workspaceProtocol(db, workspace) === 2) throw new ManagedItem();
    const item = await new Items(db, workspace).put(ID.parse(req.params.id), mutation);
    res.json(item);
  });
  app.delete("/api/device", auth.device, async (req, res) => {
    const { hash } = await import("./auth.js");
    await db.query(db.d1 ? "DELETE FROM oauth_state WHERE key=?" : "DELETE FROM oauth_state WHERE key=$1",
      [`device:${hash(req.headers.authorization!.slice(7))}`]);
    res.sendStatus(204);
  });
  const cronSecret = config.cronSecret;
  if (cronSecret && !db.d1) app.get("/api/maintenance", async (req, res) => {
    if (req.headers.authorization !== `Bearer ${cronSecret}`) { res.sendStatus(401); return; }
    await maintain(db, config.research, media);
    res.json({ cleaned: true });
  });
  const errors: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
    if (error instanceof Conflict) { res.status(409).json({ error: error.message, current: error.current }); return; }
    if (error instanceof CaptureConflict) { res.status(409).json({ error: error.message, errorCode: error.code }); return; }
    if (error instanceof ManagedItem) { res.status(409).json({ error: error.message, errorCode: "upgradeRequired" }); return; }
    if (error instanceof CommandMismatch) { res.status(409).json({ error: error.message, errorCode: "requestMismatch" }); return; }
    if (error instanceof z.ZodError) { res.status(400).json({ error: "Invalid input", issues: error.issues.map(issue => ({ path: issue.path, message: issue.message })) }); return; }
    const body = requestBodyError.safeParse(error);
    if (body.success) { res.status(body.data.status).json({ error: body.data.status === 413 ? "The request is too large." : "The request body is invalid." }); return; }
    console.error("UpTodo request failed", error instanceof Error ? error.name : "UnknownError");
    res.status(500).json({ error: "The request could not be completed. Please retry." });
  };
  app.use(errors); return app;
}

export async function maintain(db: Database, research?: Research, store?: ReturnType<typeof configuredMedia>) {
  const now = db.d1 ? "unixepoch()" : "now()";
  const retention = db.d1 ? "2592000" : "interval '30 days'";
  await db.batch([
    { text: `DELETE FROM oauth_state WHERE expires<${now}` },
    { text: `DELETE FROM rate_limits WHERE expires<${now}` },
    { text: `DELETE FROM cloud_connections WHERE expires<=${now}` },
    { text: `DELETE FROM audit WHERE created_at<${now}-${retention}` },
  ]);
  await research?.recover();
  if (store) {
    const media = new Media(db, store);
    // Each call leases one record. Keep scheduled work bounded on both providers.
    for (let remaining = 5; remaining > 0; remaining--) {
      if (!await media.reconcile()) break;
    }
  }
}
