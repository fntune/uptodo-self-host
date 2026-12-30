import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { expect, it, vi, type TestContext } from "vitest";
import { z } from "zod";
import { initializeVercel } from "../script/vercel-migrate.js";
import { Accounts, EnrollmentConflict } from "../src/accounts.js";
import { hash, secret } from "../src/credentials.js";
import type { Database } from "../src/db.js";
import { ensureVercelSetup, readVercel, type SetupStore } from "../src/hosting/vercel-setup.js";

const project = "prj_example";
const origin = "https://personal.example.test";
const signup = { action: "signup", username: "alice", workspace: "personal", password: "a long test password" } as const;

class SetupFile implements SetupStore {
  contents?: string;
  async head() { return this.contents && hash(this.contents); }
  async put(contents: string, previous: string | undefined) {
    if (await this.head() !== previous) return;
    this.contents = contents;
    return hash(contents);
  }
  async remove() { this.contents = undefined; }
  key() { return z.string().parse(this.contents?.match(/^[a-zA-Z0-9_-]{43}$/m)?.[0]); }
}

function fixture(context: TestContext) {
  const sql = new PGlite();
  context.onTestFinished(() => sql.close());
  const db: Database = {
    query: async (text, params) => (await sql.query<Record<string, unknown>>(text, params)).rows,
    transaction: operation => sql.transaction(tx => operation({
      query: async (text, params) => params
        ? (await tx.query<Record<string, unknown>>(text, params)).rows
        : (await tx.exec(text)).flatMap(result => result.rows),
    })),
    batch: statements => db.transaction(async tx => {
      const results = [];
      for (const statement of statements) results.push(await tx.query(statement.text, statement.params));
      return results;
    }),
  };
  const store = new SetupFile();
  const accounts = new Accounts(db, undefined, undefined, store);
  const publish = () => ensureVercelSetup(db, origin, store);
  return { db, store, accounts, publish };
}

it("migrates just the selected project and keeps the capture key and invitation through updates", async context => {
  const { db, store, publish } = fixture(context);
  await initializeVercel(db, project);
  const installation = await readVercel(db, project);
  expect(installation.captureV2Key).toMatch(/^[a-zA-Z0-9_-]{43}$/);
  await Promise.all([publish(), publish()]);
  const key = store.key();
  expect(store.contents).toContain(`${origin}/app#setup/${key}`);
  expect(store.contents).not.toContain(installation.captureV2Key);
  expect(await db.query("SELECT digest FROM cloud_vercel_installation")).toEqual([{ digest: hash(key) }]);
  await expect(readVercel(db, "prj_other")).rejects.toThrow("original database");
  await expect(initializeVercel(db, "prj_other")).rejects.toThrow("original database");
  await initializeVercel(db, project);
  await publish();
  expect(store.key()).toBe(key);
  expect(await readVercel(db, project)).toEqual(installation);
  await db.query("DELETE FROM cloud_vercel_installation");
  await expect(initializeVercel(db, project)).rejects.toThrow("original database");
  await expect(readVercel(db, project)).rejects.toThrow("original database");
}, 15000);

it("preserves provider tables when the Marketplace enabled Neon Auth", async context => {
  const { db } = fixture(context);
  await db.query("CREATE SCHEMA neon_auth");
  await db.query('CREATE TABLE neon_auth."user" (id integer PRIMARY KEY)');
  await db.query('INSERT INTO neon_auth."user" VALUES (1)');
  await initializeVercel(db, project);
  expect(await db.query('SELECT id FROM neon_auth."user"')).toEqual([{ id: 1 }]);
  expect(await db.query("SELECT count(*)::int AS n FROM cloud_accounts")).toEqual([{ n: 0 }]);
});

it("leaves a database with pre-existing user tables unchanged", async context => {
  const { db } = fixture(context);
  await db.query("CREATE TABLE previous_installation(id integer PRIMARY KEY)");
  await expect(initializeVercel(db, project)).rejects.toThrow("empty PostgreSQL");
  expect(await db.query("SELECT to_regclass('cloud_vercel_installation') AS installation,to_regclass('cloud_items') AS items"))
    .toEqual([{ installation: null, items: null }]);
});

it("admits one concurrent signup and keeps registration closed across redeployment", async context => {
  const { db, store, accounts, publish } = fixture(context);
  await initializeVercel(db, project);
  await publish();
  const registrationKey = store.key();
  expect(await accounts.signIn(signup)).toBeUndefined();
  expect(await accounts.signIn({ ...signup, registrationKey: secret() })).toBeUndefined();
  const results = await Promise.all(["alice", "bob"].map(username =>
    accounts.signIn({ ...signup, username, workspace: username, registrationKey })));
  expect(results.filter(Boolean)).toHaveLength(1);
  const [account] = await db.query("SELECT username FROM cloud_accounts");
  expect(await db.query("SELECT workspace FROM cloud_memberships")).toEqual([{ workspace: account.username }]);
  expect(await db.query("SELECT digest,etag FROM cloud_vercel_installation")).toEqual([{ digest: null, etag: null }]);
  expect(store.contents).toBeUndefined();
  await initializeVercel(db, project);
  await publish();
  expect(store.contents).toBeUndefined();
  expect(await accounts.signIn({ ...signup, registrationKey })).toBeUndefined();
  const username = z.string().parse(account.username);
  expect(await accounts.signIn({ ...signup, username, workspace: username, action: "login" })).toMatchObject({ workspace: username });
}, 15000);

it("rejects expired, removed, replaced and partially published invitations", async context => {
  const { db, store, accounts, publish } = fixture(context);
  const expire = () => db.query("UPDATE cloud_vercel_installation SET expires=now()-interval '1 second'");
  await initializeVercel(db, project);
  await publish();
  const first = store.key();
  await expire();
  expect(await accounts.signIn({ ...signup, registrationKey: first })).toBeUndefined();
  await publish();
  const second = store.key();
  expect(second).not.toBe(first);
  await store.remove();
  expect(await accounts.signIn({ ...signup, registrationKey: second })).toBeUndefined();
  await publish();
  const third = store.key();
  store.contents = "unrelated file";
  expect(await accounts.signIn({ ...signup, registrationKey: third })).toBeUndefined();
  vi.spyOn(store, "put").mockResolvedValueOnce(undefined);
  await expect(publish()).rejects.toThrow("one minute");
  await publish();
  expect(store.contents).toBe("unrelated file");
  await expire();
  await publish();
  expect(store.key()).not.toBe(third);
  expect(await accounts.signIn({ ...signup, registrationKey: third })).toBeUndefined();
  expect(await accounts.signIn({ ...signup, registrationKey: store.key() })).toMatchObject({ workspace: signup.workspace });
});

it("rolls back a conflicting workspace and retries file cleanup after a successful claim", async context => {
  const { db, store, accounts, publish } = fixture(context);
  await initializeVercel(db, project);
  await publish();
  const registrationKey = store.key();
  await db.query("INSERT INTO cloud_memberships(id,workspace) VALUES($1,$2)", [randomUUID(), signup.workspace]);
  await expect(accounts.signIn({ ...signup, registrationKey })).rejects.toThrow(EnrollmentConflict);
  expect(await db.query("SELECT id FROM cloud_accounts")).toEqual([]);
  expect(store.key()).toBe(registrationKey);
  vi.spyOn(store, "remove").mockRejectedValueOnce(new Error("File store unavailable"));
  expect(await accounts.signIn({ ...signup, registrationKey, workspace: "new" })).toMatchObject({ workspace: "new" });
  expect(await accounts.signIn({ ...signup, registrationKey, username: "bob" })).toBeUndefined();
  await publish();
  expect(store.contents).toBeUndefined();
}, 15000);
