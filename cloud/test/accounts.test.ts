import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { PGlite } from "@electric-sql/pglite";
import { expect, it, type TestContext } from "vitest";
import { z } from "zod";
import { transferOwner } from "../script/transfer-owner.js";
import { connectionActive } from "../src/accounts.js";
import { Auth, passwordHash, secret } from "../src/auth.js";
import type { Database } from "../src/db.js";
import { Items } from "../src/items.js";
import { schemaScripts } from "../src/migrations.js";
import { createApp, type Config } from "../src/routes.js";
import { RemoteRepository } from "../../web/src/storage.js";

const password = "A long test-only password";
const alice = { password, username: "Alice", workspace: "alice-space" };
const bob = { password, username: "Bob", workspace: "bob-space" };

async function service(context: TestContext, options: Pick<Config, "registrationKey" | "passwordHash" | "cloudflareIngress" | "trustProxy"> = {}) {
  const sql = new PGlite();
  const server = createServer();
  context.onTestFinished(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await sql.close();
  });
  const scripts = await schemaScripts();
  for (const script of scripts) await sql.exec(script);
  const db: Database = {
    query: async (text, params) => (await sql.query<Record<string, unknown>>(text, params)).rows,
    transaction: operation => sql.transaction(tx => operation({
      query: async (text, params) => (await tx.query<Record<string, unknown>>(text, params)).rows,
    })),
    batch: statements => db.transaction(async tx => {
      const results = [];
      for (const statement of statements) results.push(await tx.query(statement.text, statement.params));
      return results;
    }),
  };
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server is unavailable");
  const origin = `http://127.0.0.1:${address.port}`;
  server.on("request", createApp(db, { origin, cronSecret: secret(), ...options }));
  const post = (body: unknown, kind = "device") => fetch(`${origin}/api/${kind}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const items = (token: string) => fetch(`${origin}/api/items`, { headers: { Authorization: `Bearer ${token}` } });
  return { db, origin, post, items, migrate: () => sql.exec(scripts[0]) };
}

it("keeps OAuth limits across app instances and resets each window independently", async context => {
  const { db, origin } = await service(context);
  const other = createServer(createApp(db, { origin, cronSecret: secret() }));
  context.onTestFinished(() => new Promise<void>(resolve => other.close(() => resolve())));
  await new Promise<void>(resolve => other.listen(0, "127.0.0.1", resolve));
  const address = other.address();
  if (!address || typeof address === "string") throw new Error("Test server is unavailable");
  const otherOrigin = `http://127.0.0.1:${address.port}`;
  const requests = Array.from({ length: 20 }, (_, index) => fetch(`${index % 2 ? origin : otherOrigin}/register`, {
    method: "POST", headers: { "CF-Connecting-IP": `192.0.2.${index + 1}` },
  }));
  const responses = await Promise.all(requests);
  expect(responses.every(response => response.status === 400)).toBe(true);
  await db.query("UPDATE rate_limits SET expires=now()-interval '1 second' WHERE expires<now()+interval '2 minutes'");
  const refused = await fetch(`${otherOrigin}/REGISTER/`, { method: "POST" });
  expect(refused.status).toBe(429);
  expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(60);
  expect(await refused.json()).toMatchObject({ error: "too_many_requests" });
  await db.query("UPDATE rate_limits SET expires=now()-interval '1 second'");
  const accepted = await fetch(`${origin}/register`, { method: "POST" });
  expect(accepted.status).toBe(400);
  expect(accepted.headers.get("RateLimit-Remaining")).toBe("19");
});

it("applies the minute and longer limits to each OAuth route with the Worker address", async context => {
  const { db, origin } = await service(context, { cloudflareIngress: true, trustProxy: 1 });
  const request = (path: string, client: string, forwarded = "192.0.2.1") => fetch(`${origin}/${path}`, {
    method: path === "authorize" ? "GET" : "POST",
    headers: { "CF-Connecting-IP": client, "X-Forwarded-For": forwarded },
  });
  for (const [route, max] of [["authorize", 100], ["token", 50], ["revoke", 50]] as const) {
    const first = await request(route, "2001:db8:cf00:100::1");
    expect(first.headers.get("RateLimit-Policy")).toBe(`${max};w=900`);
    const group = await Promise.all(Array.from({ length: 19 }, (_, i) =>
      request(route, "2001:db8:cf00:1ff::2", `192.0.2.${i + 2}`)));
    expect(group.every(response => response.status !== 429)).toBe(true);
    const denied = await request(route, "2001:db8:cf00:1aa::3");
    expect(denied.status).toBe(429);
    expect(Number(denied.headers.get("Retry-After"))).toBeLessThanOrEqual(60);
    const neighbor = await request(route, "2001:db8:cf00:200::1");
    expect(neighbor.headers.get("RateLimit-Remaining")).toBe(String(max - 1));
  }
  const malformed = await request("token", "invalid", "192.0.2.80");
  expect(malformed.headers.get("RateLimit-Remaining")).toBe("49");
  const local = await request("token", "", "192.0.2.81");
  expect(local.headers.get("RateLimit-Remaining")).toBe("48");
  expect(await db.query("SELECT 1 FROM rate_limits WHERE key LIKE '%2001:db8%' OR key LIKE '%192.0.2.%'")).toEqual([]);
});

it("requires account credentials, explicit enrollment and current workspace membership on web and native requests", async context => {
  const registrationKey = secret();
  const { origin, db, post, items } = await service(context, { registrationKey });
  const signup = { ...alice, action: "signup" };
  expect((await post({ workspace: alice.workspace, password })).status).toBe(401);
  expect((await post(signup)).status).toBe(401);
  expect((await post({ ...signup, registrationKey: secret() })).status).toBe(401);
  const browser = await RemoteRepository.connect(origin, alice.workspace, password, { username: alice.username, action: "signup", registrationKey });
  const device = z.object({ token: z.string() }).parse(await (await post({ ...alice, username: "ALICE" })).json());
  expect((await post({ ...alice, password: "another test-only password" })).status).toBe(401);
  const other = { ...alice, workspace: "second" };
  expect((await post(other)).status).toBe(401);
  expect((await post({ ...other, action: "enroll" })).status).toBe(200);
  expect((await post({ ...bob, workspace: alice.workspace, action: "signup", registrationKey })).status).toBe(409);
  const second = await RemoteRepository.connect(origin, bob.workspace, password, { username: bob.username, action: "signup", registrationKey });
  expect((await post({ ...bob, workspace: alice.workspace, action: "enroll" })).status).toBe(409);
  expect((await post({ ...bob, workspace: alice.workspace }, "session")).status).toBe(401);
  await new Items(db, alice.workspace).capture("note", { title: "Only Alice" });
  expect(await browser.list()).toHaveLength(1);
  expect(await second.list()).toEqual([]);
  expect((await items(device.token)).status).toBe(200);
  await db.query("UPDATE cloud_memberships SET revoked_at=now() WHERE workspace=$1", [alice.workspace]);
  expect((await items(device.token)).status).toBe(401);
  await expect(browser.list()).rejects.toThrow("session ended");
  expect(await second.list()).toEqual([]);
}, 15000);

it("reserves old workspaces and rejects owner sessions and passwords in account mode", async context => {
  const { db, post, items, migrate } = await service(context);
  await new Items(db, alice.workspace).capture("note", { title: "Original item" });
  await migrate();
  expect((await post({ ...alice, action: "signup" })).status).toBe(409);
  const legacy = new Auth(db, "https://example.test", passwordHash(password));
  const token = secret();
  const digest = createHash("sha256").update(token).digest("hex");
  await legacy.state.put(`device:${digest}`, { workspace: alice.workspace }, 600);
  expect(await legacy.accounts.session(digest)).toMatchObject({ workspace: alice.workspace, nativeDevice: true });
  expect((await items(token)).status).toBe(401);
  expect((await post({ ...bob, action: "signup" })).status).toBe(200);
  expect(await legacy.accounts.signIn({ workspace: bob.workspace, password, action: "login" })).toBeUndefined();
  expect(await legacy.accounts.signIn({ ...alice, action: "signup" })).toBeUndefined();
});

it("transfers only a verified owner workspace and restores the original access on rollback", async context => {
  const { db, post, items, migrate } = await service(context);
  const library = new Items(db, alice.workspace);
  const note = await library.capture("note", { title: "Before transfer" });
  await migrate();
  const legacy = new Auth(db, "https://example.test", passwordHash(password));
  const owner = { workspace: alice.workspace, password, action: "login" } as const;
  const member = await legacy.accounts.signIn(owner);
  const membership = z.uuid().parse(member?.membershipId);
  const connection = randomUUID();
  await db.query(`INSERT INTO cloud_connections(id,membership_id,client_name,scopes,expires)
    VALUES($1,$2,'Old agent','{uptodo:read}',now()+interval '1 day')`, [connection, membership]);
  const oldToken = secret();
  const digest = createHash("sha256").update(oldToken).digest("hex");
  await legacy.state.put(`device:${digest}`, member, 600);
  expect((await post({ ...alice, workspace: "alice-new", action: "signup" })).status).toBe(200);
  expect((await post({ ...bob, action: "signup" })).status).toBe(200);
  const [row] = await db.query("SELECT id FROM cloud_accounts WHERE username='alice'");
  const input = { membership, account: z.uuid().parse(row.id), workspace: alice.workspace, username: "alice" };
  await expect(transferOwner(db, { ...input, username: "bob" }, "apply")).rejects.toThrow("must match");
  await expect(transferOwner(db, { ...input, membership: randomUUID() }, "apply")).rejects.toThrow("must match");
  await transferOwner(db, input, "preview");
  expect((await post(alice)).status).toBe(401);
  expect((await post({ ...bob, workspace: alice.workspace, action: "enroll" })).status).toBe(409);

  // A failed audit write must also roll back grant deletion and the change in ownership.
  await db.query("ALTER TABLE audit ADD CONSTRAINT refuse_test_transfer CHECK (operation <> 'transfer_owner')");
  await expect(transferOwner(db, input, "apply")).rejects.toThrow("refuse_test_transfer");
  await db.query("ALTER TABLE audit DROP CONSTRAINT refuse_test_transfer");
  expect(await legacy.accounts.session(digest)).toMatchObject({ membershipId: membership });
  expect(await connectionActive(db, connection, alice.workspace, undefined, "uptodo:read")).toBe(true);
  expect(await legacy.accounts.signIn(owner)).toEqual(member);

  await transferOwner(db, input, "apply");
  expect(await legacy.accounts.signIn(owner)).toBeUndefined();
  expect(await legacy.accounts.session(digest)).toBeUndefined();
  expect((await items(oldToken)).status).toBe(401);
  expect(await connectionActive(db, connection, alice.workspace, undefined, "uptodo:read")).toBe(false);
  expect((await post({ ...bob, workspace: alice.workspace })).status).toBe(401);
  const result = z.object({ token: z.string() }).parse(await (await post(alice)).json());
  expect(await (await items(result.token)).text()).toContain(note.id);
  expect(await library.get(note.id)).toEqual(note);
  await expect(transferOwner(db, input, "apply")).rejects.toThrow("must match");
  expect(await db.query("SELECT operation FROM audit WHERE operation='transfer_owner'")).toHaveLength(1);
}, 15_000);

async function authorize(origin: string, credentials: typeof alice, projectId: string) {
  const redirect = "http://127.0.0.1/callback";
  const client = await fetch(`${origin}/register`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Account test", redirect_uris: [redirect], token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }) });
  const { client_id } = z.object({ client_id: z.string() }).parse(await client.json());
  const verifier = secret();
  const query = new URLSearchParams({ client_id, redirect_uri: redirect, response_type: "code",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    resource: `${origin}/mcp`, scope: "uptodo:read uptodo:write" });
  const start = await fetch(`${origin}/authorize?${query}`, { redirect: "manual" });
  const location = new URL(z.string().parse(start.headers.get("location")), origin);
  const form = await (await fetch(location)).text();
  expect(form).not.toContain(alice.workspace);
  expect(form).not.toContain(bob.workspace);
  const cookie = z.string().parse(start.headers.get("set-cookie")).split(";")[0];
  const consent = await fetch(location, { method: "POST", redirect: "manual", headers: { Origin: origin, Cookie: cookie },
    body: new URLSearchParams({ id: z.string().parse(location.searchParams.get("id")), ...credentials, projectId, decision: "allow" }) });
  return {
    status: consent.status,
    refresh: (token: string) => fetch(`${origin}/token`, { method: "POST", body: new URLSearchParams({
      client_id, grant_type: "refresh_token", refresh_token: token, resource: `${origin}/mcp`,
    }) }),
    async exchange() {
      const callback = new URL(z.string().parse(consent.headers.get("location")));
      const token = await fetch(`${origin}/token`, { method: "POST", body: new URLSearchParams({
        client_id, grant_type: "authorization_code", code: z.string().parse(callback.searchParams.get("code")),
        code_verifier: verifier, redirect_uri: redirect, resource: `${origin}/mcp`,
      }) });
      return z.object({ access_token: z.string(), refresh_token: z.string() }).parse(await token.json());
    },
  };
}

it("limits MCP approval and revocation to the member, project and connection", async context => {
  const { origin, db } = await service(context);
  const signup = (account: typeof alice) => RemoteRepository.connect(origin, account.workspace, password, { username: account.username, action: "signup" });
  const [first, second] = await Promise.all([signup(alice), signup(bob)]);
  const project = await new Items(db, alice.workspace).capture("project", { title: "Selected" });
  expect((await authorize(origin, { ...bob, workspace: alice.workspace }, project.id)).status).toBe(401);
  expect((await authorize(origin, bob, project.id)).status).toBe(403);
  const auth = new Auth(db, origin, undefined);
  const approval = await authorize(origin, alice, project.id);
  const grant = await approval.exchange();
  const [connection] = await first.connections();
  expect(await second.connections()).toEqual([]);
  await second.revokeConnection(connection.id);
  const access = await auth.verifyAccessToken(grant.access_token);
  expect(access.extra).toMatchObject({ workspace: alice.workspace, projectId: project.id, connectionId: connection.id });
  expect(await connectionActive(db, connection.id, alice.workspace, project.id, "uptodo:write")).toBe(true);
  expect(await connectionActive(db, connection.id, alice.workspace, undefined, "uptodo:read")).toBe(false);
  await first.revokeConnection(connection.id);
  await expect(auth.verifyAccessToken(grant.access_token)).rejects.toThrow("revoked");
  expect((await approval.refresh(grant.refresh_token)).status).toBe(400);
  expect(await connectionActive(db, connection.id, alice.workspace, project.id, "uptodo:write")).toBe(false);
  const prior = await (await authorize(origin, alice, project.id)).exchange();
  await db.query(`INSERT INTO cloud_grants(workspace,item_id,epoch,state,change_cursor) VALUES($1,$2,2,'active',1)`,
    [alice.workspace, project.id]);
  await expect(auth.verifyAccessToken(prior.access_token)).rejects.toThrow("revoked");
  const next = await (await authorize(origin, alice, project.id)).exchange();
  await db.query("UPDATE cloud_memberships SET revoked_at=now() WHERE workspace=$1", [alice.workspace]);
  await expect(auth.verifyAccessToken(next.access_token)).rejects.toThrow("revoked");
}, 15000);
