import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import express from "express";
import { expect, it, type TestContext } from "vitest";
import { z } from "zod";
import { approveConnection, connectionActive, grantActive } from "../src/accounts.js";
import { Auth, hash, rateLimiter, secret } from "../src/auth.js";
import { ensureSetup } from "../src/d1/setup.js";
import { d1Fixture } from "./d1-fixture.js";

const signup = { username: "alice", workspace: "personal", password: "a long test password", action: "signup" } as const;
const file = "UPTODO-SETUP.txt";

async function instance(context: TestContext) {
  const { db, dispose } = await d1Fixture();
  context.onTestFinished(dispose);
  const store = db.setupBucket;
  if (!store) throw new Error("Missing setup bucket");
  const auth = new Auth(db, "https://test.invalid", undefined);
  const readKey = async () => {
    const text = await (await store.get(file))?.text();
    return z.string().parse(text?.match(/^[a-zA-Z0-9_-]{43}$/m)?.[0]);
  };
  return { db, auth, store, readKey };
}

it("issues one private key and admits only one concurrent signup", async context => {
  const { db, auth, readKey, store } = await instance(context);
  const origin = "https://notes.example.test";
  await Promise.all(Array.from({ length: 4 }, () => ensureSetup(db, origin)));
  const registrationKey = await readKey();
  expect(await (await store.get(file))?.text()).toContain(`${origin}/app#setup/${registrationKey}`);
  await ensureSetup(db);
  expect(await readKey()).toBe(registrationKey);
  expect(await db.query("SELECT digest FROM setup")).toEqual([{ digest: hash(registrationKey) }]);
  expect(await auth.accounts.signIn(signup)).toBeUndefined();
  expect(await auth.accounts.signIn({ ...signup, registrationKey: secret() })).toBeUndefined();
  expect(await auth.accounts.signIn({ ...signup, registrationKey, password: "short" })).toBeUndefined();
  const results = await Promise.all(["alice", "bob"].map(username =>
    auth.accounts.signIn({ ...signup, username, workspace: username, registrationKey })));
  expect(results.filter(Boolean)).toHaveLength(1);
  const [account] = await db.query("SELECT username FROM cloud_accounts");
  expect(await db.query("SELECT workspace FROM cloud_memberships")).toEqual([{ workspace: account.username }]);
  expect(await auth.accounts.signIn({ ...signup, registrationKey })).toBeUndefined();
  await ensureSetup(db);
  expect(await store.head(file)).toBeNull();
  expect(await db.query("SELECT digest FROM setup")).toEqual([{ digest: null }]);
});

it("replaces expired, missing and partially published files without accepting stale keys", async context => {
  const { db, auth, readKey, store } = await instance(context);
  await ensureSetup(db);
  const first = await readKey();
  await db.query("UPDATE setup SET expires=unixepoch()-1");
  expect(await auth.accounts.signIn({ ...signup, registrationKey: first })).toBeUndefined();
  await ensureSetup(db);
  const second = await readKey();
  expect(second).not.toBe(first);
  await store.delete(file);
  expect(await auth.accounts.signIn({ ...signup, registrationKey: second })).toBeUndefined();
  await ensureSetup(db);
  const third = await readKey();
  await db.query("UPDATE setup SET etag=NULL");
  expect(await auth.accounts.signIn({ ...signup, registrationKey: third })).toBeUndefined();
  await db.query("UPDATE setup SET expires=0");
  await ensureSetup(db);
  const registrationKey = await readKey();
  expect(registrationKey).not.toBe(third);
  expect(await auth.accounts.signIn({ ...signup, registrationKey: third })).toBeUndefined();
  expect(await auth.accounts.signIn({ ...signup, registrationKey })).toMatchObject({ workspace: signup.workspace });
});

it("rolls back a failed enrollment and retries interrupted cleanup without reopening registration", async context => {
  const { db, auth, readKey, store } = await instance(context);
  await ensureSetup(db);
  const registrationKey = await readKey();
  await db.query("CREATE TRIGGER refuse BEFORE INSERT ON cloud_memberships BEGIN SELECT RAISE(ABORT,'refused'); END");
  await expect(auth.accounts.signIn({ ...signup, registrationKey })).rejects.toThrow("refused");
  expect(await db.query("SELECT * FROM cloud_accounts")).toEqual([]);
  await db.query("DROP TRIGGER refuse");
  expect(await auth.accounts.signIn({ ...signup, registrationKey })).toBeDefined();
  await store.put(file, registrationKey);
  await db.query("UPDATE setup SET purged_at=NULL");
  await ensureSetup(db);
  expect(await store.head(file)).toBeNull();
  expect(await auth.accounts.signIn({ ...signup, registrationKey })).toBeUndefined();
});

it("requires a current membership and restricts OAuth access to the selected project and scopes", async context => {
  const { db, auth, readKey } = await instance(context);
  await ensureSetup(db);
  const app = express();
  app.use(express.json());
  app.use("/api/session", rateLimiter(db)(5, { seconds: 900, max: 2 }));
  auth.routes(app);
  const server = createServer(app);
  context.onTestFinished(() => new Promise<void>(resolve => server.close(() => resolve())));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No local address");
  const origin = `http://127.0.0.1:${address.port}`;
  const post = (path: string, body: unknown) => fetch(origin + path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const credentials = { ...signup, action: "login" };
  const web = await post("/api/session", { ...signup, registrationKey: await readKey() });
  expect(web.status).toBe(200);
  const { token } = z.object({ token: z.string() }).parse(await web.json());
  const headers = { Authorization: `Bearer ${token}` };
  const member = await auth.accounts.session(hash(token));
  expect(member).toMatchObject({ nativeDevice: false, workspace: signup.workspace });
  const membershipId = z.uuid().parse(member?.membershipId);
  const device = await post("/api/device", credentials);
  const native = z.object({ token: z.string() }).parse(await device.json());
  expect(await auth.accounts.session(hash(native.token))).toMatchObject({ nativeDevice: true, membershipId });
  expect((await post("/api/session", { ...credentials, password: "incorrect password" })).status).toBe(401);
  const refused = await post("/api/session", credentials);
  expect(refused.status).toBe(429);
  expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(60);
  await db.query("UPDATE rate_limits SET expires=unixepoch()-1");
  expect((await post("/api/device", { ...credentials, workspace: "more" })).status).toBe(401);
  expect((await post("/api/device", { ...credentials, workspace: "more", action: "enroll" })).status).toBe(200);

  const grant = { family: randomUUID(), workspace: signup.workspace, projectId: "project", scopes: ["uptodo:read"] };
  expect(await approveConnection(db, membershipId, "test", grant)).toBe(false);
  await db.query("INSERT INTO cloud_items(workspace,id,kind,fields,version) VALUES(?,?,'project','{}',1)",
    [signup.workspace, grant.projectId]);
  expect(await approveConnection(db, membershipId, "test", grant)).toBe(true);
  expect(await grantActive(db, { ...grant, scopes: ["uptodo:write"] }, false, true)).toBe(false);
  expect(await grantActive(db, grant, false, true)).toBe(true);
  expect(await connectionActive(db, grant.family, signup.workspace, undefined, "uptodo:read")).toBe(false);
  expect(await connectionActive(db, grant.family, signup.workspace, grant.projectId, "uptodo:read")).toBe(true);
  const list = await fetch(origin + "/api/connections", { headers });
  expect(await list.json()).toMatchObject({ connections: [{ id: grant.family, scopes: grant.scopes }] });
  await db.query("INSERT INTO cloud_grants(workspace,item_id,epoch,state,change_cursor) VALUES(?,?,2,'active',1)",
    [signup.workspace, grant.projectId]);
  expect(await grantActive(db, grant, false)).toBe(false);
  const remove = (path: string) => fetch(origin + path, { method: "DELETE", headers });
  expect((await remove("/api/connections/" + grant.family)).status).toBe(204);
  expect(await db.query("SELECT 1 FROM cloud_connections")).toEqual([]);
  expect((await remove("/api/session")).status).toBe(204);
  expect(await auth.accounts.session(hash(token))).toBeUndefined();
  await db.query("UPDATE cloud_memberships SET revoked_at=unixepoch() WHERE id=?", [membershipId]);
  expect(await auth.accounts.session(hash(native.token))).toBeUndefined();
});
