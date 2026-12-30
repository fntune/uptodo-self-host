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
  expect(() => installationTarget({ ...production, DATABASE_URL: production.DATABASE_URL.replace("require", "disable") })).toThrow("TLS");
  expect(() => installationTarget({ ...production, DATABASE_URL: production.DATABASE_URL.replace(":private@", "@") })).toThrow("Neon database credentials");
  expect(() => installationTarget({ ...production, DATABASE_URL: "postgresql://user:private@localhost/other" }))
    .toThrow(/^Check .* DATABASE_URL$/);
});
