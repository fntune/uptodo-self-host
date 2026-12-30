import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { ID } from "@uptodo/protocol";
import { State, type Database } from "../db.js";
import { SpendLedger } from "./budget.js";

const xScopes = ["tweet.read", "users.read", "bookmark.read", "offline.access"];
const endpoint = "https://api.x.com";
const postId = z.string().regex(/^\d{1,19}$/);
const token = z.string().min(1).max(16_384);
const credentials = z.object({ accessToken: token, refreshToken: token, expiresAt: z.number().int().positive() });
type Credentials = z.infer<typeof credentials>;
const oauthState = z.object({ workspace: ID, verifier: z.string(), redirectUri: z.url(), clientId: z.string() });
const tokenReply = z.object({
  access_token: token,
  refresh_token: token.optional(),
  expires_in: z.number().int().positive().max(86_400),
  scope: z.string().optional(),
  token_type: z.string().toLowerCase().pipe(z.literal("bearer")),
});
const accountReply = z.object({ data: z.object({ id: postId }) });
const postText = z.string().max(200_000).refine(value => !/[\u0000\ud800-\udfff]/u.test(value));
const post = z.object({ id: postId, text: postText.optional() });
const pageReply = z.object({
  data: z.array(post).max(100).default([]),
  errors: z.array(z.unknown()).default([]),
  meta: z.object({ next_token: z.string().min(1).max(2048).optional(), result_count: z.number().int().nonnegative() }),
});

export interface XConfig {
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  encryptionKey: Buffer;
  tariff: {
    priceVersion: string;
    priceValidUntil: Date;
    identityMaximumMicros: number;
    postMaximumMicros: number;
  };
}

export class XFailure extends Error {
  constructor(readonly reason: "budget" | "credentials" | "rateLimit" | "invalidCursor" | "source") {
    super(`X bookmark service: ${reason}`);
  }
}

function associatedData(workspace: string, identity: string) {
  return Buffer.from(JSON.stringify(["uptodo:x-credentials:v1", workspace, identity]));
}

export function sealXCredentials(value: unknown, key: Buffer, workspace: string, identity: string): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(associatedData(workspace, identity));
  const body = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return [nonce, cipher.getAuthTag(), body].map(part => part.toString("base64url")).join(".");
}

function openXCredentials(value: string, key: Buffer, workspace: string, identity: string): unknown {
  const [nonce, tag, body, extra] = value.split(".");
  if (!nonce || !tag || !body || extra !== undefined) throw new XFailure("credentials");
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(nonce, "base64url"), { authTagLength: 16 });
    decipher.setAAD(associatedData(workspace, identity));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(body, "base64url")), decipher.final()]).toString("utf8"));
  } catch {
    throw new XFailure("credentials");
  }
}

async function boundedJSON(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new XFailure("source");
  const parts: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 1_048_576) throw new XFailure("source");
      parts.push(value);
    }
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export class XBookmarks {
  private readonly spend: SpendLedger;
  constructor(readonly db: Database, readonly config: XConfig, private readonly http: typeof fetch = fetch) {
    if (config.encryptionKey.byteLength !== 32) throw new Error("X credentials require a 32-byte encryption key");
    const redirect = new URL(config.redirectUri);
    if (redirect.protocol !== "https:" && !(redirect.protocol === "http:" && redirect.hostname === "127.0.0.1")) {
      throw new Error("X callback must be HTTPS or an explicit IPv4 loopback URL");
    }
    if (redirect.username || redirect.password || redirect.search || redirect.hash) throw new Error("Invalid X callback URL");
    this.spend = new SpendLedger(db);
  }

  async begin(workspace: string): Promise<string> {
    workspace = ID.parse(workspace);
    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const pending = { workspace, verifier, redirectUri: this.config.redirectUri, clientId: this.config.clientId };
    await new State(this.db).put(`x-pkce:${state}`, sealXCredentials(pending, this.config.encryptionKey, workspace, state), 600);
    const url = new URL("https://x.com/i/oauth2/authorize");
    url.search = new URLSearchParams({
      response_type: "code", client_id: this.config.clientId, redirect_uri: pending.redirectUri,
      scope: xScopes.join(" "), state, code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    }).toString();
    return url.href;
  }

  async finish(workspace: string, callback: string): Promise<string> {
    workspace = ID.parse(workspace);
    const url = new URL(callback);
    const expected = new URL(this.config.redirectUri);
    if (url.origin !== expected.origin || url.pathname !== expected.pathname || url.username || url.password || url.hash) {
      throw new XFailure("credentials");
    }
    const state = url.searchParams.get("state");
    const code = url.searchParams.get("code");
    if (!state || !/^[A-Za-z0-9_-]{43}$/.test(state) || !code || code.length > 4096 || url.searchParams.has("error")) {
      throw new XFailure("credentials");
    }
    const store = new State(this.db);
    const sealed = await store.get(`x-pkce:${state}`, z.string());
    if (!sealed) throw new XFailure("credentials");
    const pending = oauthState.parse(openXCredentials(sealed, this.config.encryptionKey, workspace, state));
    if (pending.workspace !== workspace || pending.redirectUri !== this.config.redirectUri || pending.clientId !== this.config.clientId) {
      throw new XFailure("credentials");
    }
    if (!(await store.get(`x-pkce:${state}`, z.string(), true))) throw new XFailure("credentials");
    const auth = await this.exchange({
      grant_type: "authorization_code", redirect_uri: pending.redirectUri, code_verifier: pending.verifier, code,
    });
    const account = await this.paid(workspace, this.config.tariff.identityMaximumMicros, async () => {
      const response = await this.request("/2/users/me", auth.accessToken);
      return accountReply.parse(await boundedJSON(response)).data.id;
    });
    await this.db.query(`INSERT INTO cloud_x_connections (workspace,account_id,credentials,revision)
      VALUES ($1,$2,$3,$4) ON CONFLICT (workspace) DO UPDATE SET account_id=EXCLUDED.account_id,
        credentials=EXCLUDED.credentials, revision=EXCLUDED.revision, connected_at=now(), lease=NULL, lease_expires_at=NULL`,
      [workspace, account, sealXCredentials(auth, this.config.encryptionKey, workspace, account), randomUUID()]);
    return account;
  }

  async disconnect(workspace: string): Promise<void> {
    await this.db.query("DELETE FROM cloud_x_connections WHERE workspace=$1", [ID.parse(workspace)]);
  }

  async refresh(current: Credentials): Promise<Credentials> {
    return this.exchange({ grant_type: "refresh_token", refresh_token: current.refreshToken }, current.refreshToken);
  }

  read(workspace: string, account: string, sealed: string): Credentials {
    return credentials.parse(openXCredentials(sealed, this.config.encryptionKey, workspace, account));
  }

  async page(workspace: string, account: string, auth: Credentials, cursor: string | null) {
    const pageSize = 100;
    const params = new URLSearchParams({ max_results: String(pageSize) });
    if (cursor) params.set("pagination_token", cursor);
    return this.paid(workspace, pageSize * this.config.tariff.postMaximumMicros, async () => {
      const response = await this.request(`/2/users/${postId.parse(account)}/bookmarks?${params}`, auth.accessToken, Boolean(cursor));
      const page = pageReply.parse(await boundedJSON(response));
      if (page.errors.length || page.data.length !== page.meta.result_count || page.meta.next_token === cursor) {
        throw new XFailure("source");
      }
      return { posts: page.data, nextToken: page.meta.next_token ?? null };
    });
  }

  private async paid<T>(workspace: string, maximumMicros: number, run: () => Promise<T>): Promise<T> {
    const attemptId = randomUUID();
    const admitted = await this.spend.reserve({ workspace, attemptId, provider: "x", maximumMicros,
      priceVersion: this.config.tariff.priceVersion, priceValidUntil: this.config.tariff.priceValidUntil });
    if (!admitted) throw new XFailure("budget");
    let result: T;
    try {
      result = await run();
    } catch (error) {
      await this.spend.unresolved({ workspace, attemptId });
      throw error instanceof XFailure ? error : new XFailure("source");
    }
    await this.spend.settle({ workspace, attemptId, chargedMicros: maximumMicros, basis: "upperBound" });
    return result;
  }

  private async request(path: string, accessToken: string, usedCursor = false): Promise<Response> {
    const response = await this.http(new URL(path, endpoint), {
      headers: { Authorization: `Bearer ${accessToken}` }, redirect: "error", signal: AbortSignal.timeout(15_000),
    });
    if (response.ok) return response;
    if (response.status === 400 && usedCursor) {
      const body = await boundedJSON(response).catch(() => null);
      if (JSON.stringify(body).toLowerCase().includes("pagination_token")) throw new XFailure("invalidCursor");
    } else await response.body?.cancel().catch(() => undefined);
    if (response.status === 401 || response.status === 403) throw new XFailure("credentials");
    if (response.status === 429) throw new XFailure("rateLimit");
    throw new XFailure("source");
  }

  private async exchange(fields: Record<string, string>, currentRefresh?: string): Promise<Credentials> {
    const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded" };
    if (this.config.clientSecret) {
      headers.Authorization = `Basic ${Buffer.from(`${this.config.clientId}:${this.config.clientSecret}`).toString("base64")}`;
    }
    const response = await this.http(new URL("/2/oauth2/token", endpoint), {
      method: "POST", headers, body: new URLSearchParams({ ...fields, client_id: this.config.clientId }),
      redirect: "error", signal: AbortSignal.timeout(15_000),
    }).catch(() => { throw new XFailure("source"); });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new XFailure("credentials");
    }
    const result = tokenReply.safeParse(await boundedJSON(response).catch(() => null));
    if (!result.success) throw new XFailure("credentials");
    const token = result.data;
    if (token.scope) {
      const granted = new Set(token.scope.split(" "));
      if (xScopes.some(scope => !granted.has(scope)) || [...granted].some(scope => !xScopes.includes(scope))) {
        throw new XFailure("credentials");
      }
    }
    return credentials.parse({ accessToken: token.access_token, refreshToken: token.refresh_token ?? currentRefresh,
      expiresAt: Date.now() + token.expires_in * 1000 });
  }
}
