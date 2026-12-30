import { expect, it } from "vitest";
import { installationTarget, vercelMode } from "../src/hosting/vercel-install.js";

const production = {
  VERCEL: "1", VERCEL_ENV: "production", VERCEL_PROJECT_ID: "prj_unit",
  VERCEL_PROJECT_PRODUCTION_URL: "my-server.vercel.app",
  DATABASE_URL: "postgresql://user:private@ep-example.neon.tech/db?sslmode=require",
  BLOB_STORE_ID: "store_test",
} satisfies NodeJS.ProcessEnv;

it("uses the stable production address for a new installation", () => {
  const env = { ...production, VERCEL_URL: "preview.example.org" };
  expect(vercelMode(env)).toBe("install");
  const target = installationTarget(env);
  expect(target.origin).toBe("https://my-server.vercel.app");
  expect(target.projectId).toBe("prj_unit");
});

it.each([
  "postgresql://owner:test%24pass@ep-example-pooler.us-east-2.aws.neon.tech/notes?sslmode=require&channel_binding=require",
  "postgres://owner:pa%40ss@db.example.com:6432/notes?application_name=uptodo&sslmode=verify-ca&connect_timeout=10",
  "postgresql://owner:pass@[2001:db8::1]/notes?sslmode=verify-full&options=-c%20statement_timeout%3D10000",
])("accepts a remote PostgreSQL connection with provider options (case %#)", DATABASE_URL => {
  expect(installationTarget({ ...production, DATABASE_URL }).projectId).toBe(production.VERCEL_PROJECT_ID);
});

it("never initializes a preview, a local build or a partially configured manual server", () => {
  for (const VERCEL_ENV of ["preview", "development"]) {
    const env = { ...production, VERCEL_ENV };
    expect(vercelMode(env)).toBe("preview");
    expect(() => installationTarget(env)).toThrow("VERCEL_ENV");
  }
  expect(vercelMode({})).toBe("manual");
  for (const override of [{ UPTODO_ORIGIN: "" }, { OWNER_PASSWORD_HASH: "test" }, { UPTODO_REGISTRATION_KEY: "test" }]) {
    expect(vercelMode({ ...production, ...override })).toBe("manual");
  }
});

it("reports missing connections without copying private values into the build log", () => {
  for (const key of Object.keys(production)) {
    if (key === "VERCEL") continue;
    expect(() => installationTarget({ ...production, [key]: "" })).toThrow(key);
  }
  expect(() => installationTarget({ ...production, VERCEL_PROJECT_PRODUCTION_URL: "example.org/app" })).toThrow("VERCEL_PROJECT_PRODUCTION_URL");
});

function rejectsConnection(DATABASE_URL: string) {
  const install = () => installationTarget({ ...production, DATABASE_URL });
  expect(install).toThrow(/DATABASE_URL.*PostgreSQL.*TLS/);
  expect(install).not.toThrow(/private|db\.example|secret/);
}

it("requires explicit credentials, a single database and one TLS mode", () => {
  for (const connection of [
    "https://user:private@db.example/notes?sslmode=require",
    "postgresql://user@db.example/notes?sslmode=require",
    "postgresql://:private@db.example/notes?sslmode=require",
    "postgresql://user:private%zz@db.example/notes?sslmode=require",
    ...["", "one/two", "one%2Ftwo", "one/../two", "one two", "notes#secret"].map(path =>
      `postgresql://user:private@db.example/${path}?sslmode=require`),
    ...["", "?sslmode=prefer", "?sslmode=disable", "?sslmode=require#secret"].map(query =>
      `postgresql://user:private@db.example/notes${query}`),
  ]) rejectsConnection(connection);
});

it("rejects local addresses even with TLS", () => {
  for (const host of ["localhost", "LOCALHOST.", "db.localhost", "127.0.0.1", "127.1", "127.0.0.2", "0.0.0.0",
    "[::1]", "[::ffff:127.0.0.1]", "%2Ftmp"]) {
    rejectsConnection(`postgresql://user:private@${host}/notes?sslmode=require`);
  }
});

it("rejects query options that can replace credentials, the destination or TLS settings", () => {
  for (const option of ["sslmode=require", "sslmode=disable", "ssl=false", "uselibpqcompat=true",
    "host=localhost", "%68ost=localhost", "hostaddr=127.0.0.1", "port=5433", "user=admin", "password=secret",
    "database=other", "dbname=other", "connectionString=secret"]) {
    rejectsConnection(production.DATABASE_URL + "&" + option);
  }
});
