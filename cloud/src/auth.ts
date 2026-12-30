import { randomBytes, randomUUID, scryptSync } from "node:crypto";
import { isIP } from "node:net";
import { ipKeyGenerator } from "express-rate-limit";
import { z } from "zod";
import { OAuthClientInformationFullSchema, type OAuthClientInformationFull, type OAuthTokens, type OAuthTokenRevocationRequest } from "@modelcontextprotocol/sdk/shared/auth.js";
import { InvalidGrantError, InvalidTokenError, InvalidRequestError, InvalidScopeError, TooManyRequestsError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { Response, Express, RequestHandler } from "express";
import type { OAuthServerProvider, AuthorizationParams } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { State, type Database } from "./db.js";
import { Accounts, approveConnection, Credentials, EnrollmentConflict, grantActive, SignIn } from "./accounts.js";
import { ID } from "./items.js";
import { hash, secret } from "./credentials.js";
import type { SetupStore } from "./hosting/vercel-setup.js";
import * as d1 from "./d1/auth.js";

export const scopes = ["uptodo:read", "uptodo:write"];
export { hash, secret };
export function passwordHash(password: string): string { const salt = randomBytes(16).toString("hex"); return `${salt}:${scryptSync(password, salt, 64).toString("hex")}`; }

function escape(value: string): string { return value.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char); }
export function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escape(title)} · UpTodo</title><style>body{font:17px/1.6 system-ui;margin:10vh auto;padding:24px;max-width:580px;color:#242b28;background:#f7f8f5}h1{font-size:30px}label{display:block;margin:20px 0 6px}input,select,button{font:inherit;padding:12px;border:1px solid #cdd5ce;border-radius:8px;box-sizing:border-box}input,select{width:100%}button{background:#345e4d;color:white;margin:24px 0;cursor:pointer}code{overflow-wrap:anywhere}small{color:#616b64}a{color:#345e4d}</style><h1>${escape(title)}</h1>${body}</html>`;
}
const Grant = z.object({ clientId: z.string(), workspace: ID, scopes: z.array(z.string()), resource: z.string(), family: z.uuid(), projectId: ID.optional() });
const Token = Grant.extend({ expiresAt: z.number() });
const Code = Grant.extend({ challenge: z.string(), redirect: z.string() });
const Pending = z.object({ clientId: z.string(), clientName: z.string(), scopes: z.array(z.string()), redirect: z.string(), challenge: z.string(), state: z.string().optional(), csrf: z.string() });
export class Auth implements OAuthServerProvider {
  readonly state: State;
  readonly accounts: Accounts;
  readonly resource: string;
  readonly clientsStore: OAuthRegisteredClientsStore;
  constructor(readonly db: Database, readonly origin: string, readonly ownerHash: string | undefined, registrationKey?: string, setupStore?: SetupStore) {
    this.accounts = new Accounts(db, ownerHash, registrationKey, setupStore);
    this.state = new State(db); this.resource = `${origin}/mcp`;
    this.clientsStore = {
      getClient: id => this.state.get(`client:${id}`, OAuthClientInformationFullSchema),
      registerClient: async client => {
        if (client.redirect_uris.some(uri => { const url = new URL(uri); return url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)); })) throw new InvalidRequestError("Redirect URI must use HTTPS or a loopback address");
        const registered: OAuthClientInformationFull = { ...client, client_id: randomUUID(), client_id_issued_at: Math.floor(Date.now() / 1000), token_endpoint_auth_method: "none", client_secret: undefined };
        await this.state.put(`client:${registered.client_id}`, registered, 365 * 86400); return registered;
      },
    };
  }
  private checkResource(resource?: URL): void { if (resource?.href !== this.resource) throw new InvalidRequestError("The resource must be the UpTodo MCP endpoint"); }
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    this.checkResource(params.resource);
    const requested = params.scopes?.length ? params.scopes : ["uptodo:read"];
    if (requested.some(scope => !scopes.includes(scope))) throw new InvalidScopeError("Unknown UpTodo scope");
    const id = secret(), csrf = secret();
    await this.state.put(`pending:${id}`, { clientId: client.client_id, clientName: client.client_name ?? "MCP client", scopes: requested, redirect: params.redirectUri, challenge: params.codeChallenge, state: params.state, csrf: hash(csrf) }, 600);
    res.cookie("uptodo_consent", csrf, { httpOnly: true, secure: this.origin.startsWith("https:"), sameSite: "lax", maxAge: 600000, path: "/consent" });
    res.redirect(`/consent?id=${encodeURIComponent(id)}`);
  }
  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    const grant = await this.state.get(`code:${hash(code)}`, Code);
    if (!grant || grant.clientId !== client.client_id) throw new InvalidGrantError("Authorization code is invalid or expired");
    return grant.challenge;
  }
  async exchangeAuthorizationCode(client: OAuthClientInformationFull, code: string, _verifier?: string, redirect?: string, resource?: URL): Promise<OAuthTokens> {
    this.checkResource(resource);
    const grant = await this.state.get(`code:${hash(code)}`, Code, true);
    if (!grant || grant.clientId !== client.client_id || grant.redirect !== redirect) throw new InvalidGrantError("Authorization code cannot be used");
    return this.issue(grant);
  }
  async exchangeRefreshToken(client: OAuthClientInformationFull, refresh: string, requested?: string[], resource?: URL): Promise<OAuthTokens> {
    this.checkResource(resource);
    const digest = hash(refresh);
    const grant = await this.state.get(`refresh:${digest}`, Token, true);
    if (!grant) {
      const reused = await this.state.get(`used:${digest}`, Grant);
      if (reused?.clientId === client.client_id) await this.disconnect(reused.family);
      throw new InvalidGrantError("Refresh token expired, revoked or already used");
    }
    if (grant.clientId !== client.client_id) throw new InvalidGrantError("Refresh token cannot be used");
    if (requested?.some(scope => !grant.scopes.includes(scope))) throw new InvalidScopeError("Refresh cannot add scopes");
    await this.state.put(`used:${digest}`, grant, 31 * 86400);
    return this.issue({ ...grant, scopes: requested ?? grant.scopes });
  }
  private async issue(grant: z.infer<typeof Grant>): Promise<OAuthTokens> {
    if (!await grantActive(this.db, grant, this.ownerHash !== undefined, true)) throw new InvalidGrantError("Connection expired or revoked");
    const access = secret(), refresh = secret(), now = Math.floor(Date.now() / 1000);
    await this.state.put(`access:${hash(access)}`, { ...grant, expiresAt: now + 3600 }, 3600);
    await this.state.put(`refresh:${hash(refresh)}`, { ...grant, expiresAt: now + 30 * 86400 }, 30 * 86400);
    return { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: 3600, scope: grant.scopes.join(" ") };
  }
  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const grant = await this.state.get(`access:${hash(token)}`, Token);
    if (!grant || grant.resource !== this.resource || !await grantActive(this.db, grant, this.ownerHash !== undefined)) throw new InvalidTokenError("Token is invalid, expired or revoked");
    return { token, clientId: grant.clientId, scopes: grant.scopes, expiresAt: grant.expiresAt, resource: new URL(grant.resource), extra: { workspace: grant.workspace, projectId: grant.projectId, connectionId: grant.family } };
  }
  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const digest = hash(request.token);
    const grant = await this.state.get(`access:${digest}`, Token) ?? await this.state.get(`refresh:${digest}`, Token) ?? await this.state.get(`used:${digest}`, Grant);
    if (grant?.clientId === client.client_id) await this.disconnect(grant.family);
  }
  private async disconnect(id: string): Promise<void> {
    await this.db.query(`DELETE FROM cloud_connections WHERE id=${this.db.d1 ? "?1" : "$1"}`, [id]);
  }

  private login(kind: "device" | "web", expiresIn: number): RequestHandler {
    return async (req, res) => {
      const input = SignIn.parse(req.body);
      try {
        const member = await this.accounts.signIn(input);
        if (!member) {
          res.status(401).json({ error: input.action === "signup" ? "Check the registration key and account details." : "Check your sign-in details and workspace ID." });
          return;
        }
        const token = secret();
        await this.state.put(`${kind}:${hash(token)}`, member, expiresIn);
        res.json({ token, workspace: member.workspace, expiresIn });
      } catch (error) {
        if (!(error instanceof EnrollmentConflict)) throw error;
        res.status(409).json({ error: "This username or workspace is unavailable. Sign in if you already have an account." });
      }
    };
  }

  routes(app: Express): void {
    app.get("/consent", async (req, res) => {
      const id = z.string().max(100).parse(req.query.id);
      const pending = await this.state.get(`pending:${id}`, Pending);
      if (!pending) { res.status(400).send(page("Link expired", "Start connecting again from your MCP client.")); return; }
      const username = this.ownerHash === undefined ? '<label>Username<input name="username" autocomplete="username" required></label>' : "";
      res.send(page("Connect to UpTodo", `
        <p><strong>${escape(pending.clientName)}</strong> requests access to your shared items.
        The authorization code will go to <code>${escape(new URL(pending.redirect).origin)}</code>.</p>
        <ul>${pending.scopes.includes("uptodo:read") ? "<li>Read and search shared items.</li>" : ""}
        ${pending.scopes.includes("uptodo:write") ? "<li>Request research. With workspace access, also capture new items and update tasks or notes.</li>" : ""}</ul>
        <form method="post"><input type="hidden" name="id" value="${escape(id)}">
        ${username}<label>Workspace ID<input name="workspace" autocomplete="off" required></label>
        <label>Project ID (optional)<input name="projectId" autocomplete="off"></label>
        <small>If you leave the project ID empty, the assistant can access all shared projects in this workspace.
        Find the IDs in Data &amp; connections in the web app.</small>
        <label>Password<input name="password" type="password" autocomplete="current-password" required></label>
        <button name="decision" value="allow">Allow connection</button>
        <button name="decision" value="deny" formnovalidate>Cancel</button></form>`));
    });
    app.post("/consent", async (req, res) => {
      const { id, decision } = z.object({ id: z.string().max(100), decision: z.enum(["allow", "deny"]) }).parse(req.body);
      const pending = await this.state.get(`pending:${id}`, Pending);
      const cookie = req.headers.cookie?.split(";").map(part => part.trim()).find(part => part.startsWith("uptodo_consent="))?.slice(15);
      if (!pending || !cookie || hash(cookie) !== pending.csrf || req.headers.origin !== this.origin) {
        res.status(403).send(page("Connection rejected", "Start again from your MCP client.")); return;
      }
      if (!await this.state.get(`pending:${id}`, Pending, true)) throw new InvalidRequestError("Connection already completed");
      const redirect = new URL(pending.redirect);
      if (pending.state) redirect.searchParams.set("state", pending.state);
      if (decision === "deny") redirect.searchParams.set("error", "access_denied");
      else {
        const { projectId, ...credentials } = Credentials.extend({ projectId: ID.or(z.literal("")).optional() }).parse(req.body);
        const member = await this.accounts.signIn({ ...credentials, action: "login" }, "consent");
        if (!member) { res.status(401).send(page("Sign-in failed", "Check your credentials and workspace ID. Start again from your MCP client.")); return; }
        const grant = { clientId: pending.clientId, workspace: member.workspace, projectId: projectId || undefined,
          scopes: pending.scopes, resource: this.resource, family: randomUUID() };
        if (!await approveConnection(this.db, member.membershipId, pending.clientName, grant)) {
          res.status(403).send(page("Project unavailable", "Start again from your MCP client. Select an active shared project in your workspace.")); return;
        }
        const code = secret();
        await this.state.put(`code:${hash(code)}`, { ...grant, challenge: pending.challenge, redirect: pending.redirect }, 120);
        redirect.searchParams.set("code", code);
      }
      res.clearCookie("uptodo_consent", { path: "/consent" }); res.redirect(redirect.href);
    });
    app.post("/api/session", this.login("web", 8 * 3600));
    app.post("/api/device", this.login("device", 365 * 86400));
    app.delete("/api/session", this.device, async (req, res) => {
      await this.db.query(`DELETE FROM oauth_state WHERE key=${this.db.d1 ? "?1" : "$1"}`, [`web:${hash(req.headers.authorization!.slice(7))}`]); res.sendStatus(204);
    });
    app.get("/api/connections", this.device, async (_req, res) => {
      const connections = this.db.d1 ? await d1.connections(this.db, res.locals.membershipId) : await this.db.query(`
        SELECT id,client_name AS "clientName",project_id AS "projectId",scopes,created_at AS "createdAt",expires
        FROM cloud_connections WHERE membership_id=$1 AND expires>now() ORDER BY expires DESC
      `, [res.locals.membershipId]);
      res.json({ connections });
    });
    app.delete("/api/connections/:id", this.device, async (req, res) => {
      await this.db.query(this.db.d1 ? "DELETE FROM cloud_connections WHERE id=?1 AND membership_id=?2"
        : "DELETE FROM cloud_connections WHERE id=$1 AND membership_id=$2",
        [z.uuid().parse(req.params.id), res.locals.membershipId]);
      res.sendStatus(204);
    });
  }

  device: RequestHandler = async (req, res, next) => {
    const token = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
    const session = token && await this.accounts.session(hash(token));
    if (!session) { res.status(401).json({ error: "Connect this device in UpTodo settings" }); return; }
    Object.assign(res.locals, session);
    next();
  };
}
interface RateWindow { seconds: number; max: number }
const counter = z.object({ seconds: z.number().int(), count: z.number().int(), reset: z.number().int() });

export function rateLimiter(db: Database, cloudflareIngress = false) {
  return (perMinute: number, oauth?: RateWindow): RequestHandler => {
    const windows = oauth ? [60, oauth.seconds] : [60];
    return async (req, res, next) => {
      const edge = cloudflareIngress && req.get("CF-Connecting-IP");
      const ip = cloudflareIngress ? (edge && isIP(edge) ? edge : req.socket.remoteAddress) : req.ip;
      // Use the SDK's IPv6 /56 grouping. Keep client addresses out of the database.
      const key = `${req.baseUrl.toLowerCase()}:${hash(ipKeyGenerator(ip ?? "unknown"))}:`;
      // Increment both counters atomically. The first request starts each shared window.
      const rows = z.array(counter).length(windows.length).parse(db.d1 ? await d1.incrementLimits(db, key, windows) : await db.query(`
        WITH periods AS (
          SELECT $1 || seconds::text AS key,seconds FROM unnest($2::int[]) AS seconds
        ), hits AS (
          INSERT INTO rate_limits(key,count,expires)
          SELECT key,1,now()+seconds*interval '1 second' FROM periods ORDER BY seconds
          ON CONFLICT(key) DO UPDATE SET
            count=CASE WHEN rate_limits.expires<=now() THEN 1 ELSE rate_limits.count+1 END,
            expires=CASE WHEN rate_limits.expires<=now() THEN excluded.expires ELSE rate_limits.expires END
          RETURNING key,count,expires
        )
        SELECT seconds,count,ceil(extract(epoch FROM expires-now()))::int AS reset
        FROM hits JOIN periods USING(key)`, [key, windows]));
      let retry = 0;
      for (const row of rows) {
        const max = oauth && row.seconds === oauth.seconds ? oauth.max : perMinute;
        if (oauth && row.seconds === oauth.seconds) {
          res.set("RateLimit-Policy", `${max};w=${row.seconds}`);
          res.set("RateLimit-Limit", String(max));
          res.set("RateLimit-Remaining", String(Math.max(0, max - row.count)));
          res.set("RateLimit-Reset", String(row.reset));
        }
        if (row.count > max) retry = Math.max(retry, row.reset);
      }
      if (!retry) { next(); return; }
      const message = "Too many requests. Try again later.";
      res.setHeader("Retry-After", retry);
      res.status(429).json(oauth ? new TooManyRequestsError(message).toResponseObject() : { error: message });
    };
  };
}
