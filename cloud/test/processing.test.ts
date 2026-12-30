import { afterAll, beforeAll, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { configuredMedia } from "../src/enrichment/media/store.js";
import { Processing, destination } from "../src/hosting/processing.js";
import { schemaScripts } from "../src/migrations.js";
import type { Connection } from "../src/db.js";

const store = new PGlite();
const db: Connection = { query: async (sql, params) => (await store.query<Record<string, unknown>>(sql, params)).rows };
beforeAll(async () => { for (const sql of await schemaScripts()) await store.exec(sql); });
afterAll(async () => { await store.close(); });

it("requires consent for the displayed model, workspace, endpoint and revision", async () => {
  const profile = { endpoint: "https://example.org/embeddings", model: "demo", revision: "first" };
  const providers = [destination("Search", profile)];
  const processing = new Processing(db, providers);
  expect((await processing.get("personal")).aiEnabled).toBe(false);
  expect((await processing.set("personal", { aiEnabled: true, providers }))?.aiEnabled).toBe(true);
  expect((await processing.get("other")).aiEnabled).toBe(false);
  const revised = new Processing(db, [destination("Search", { ...profile, revision: "second" })]);
  expect((await revised.get("personal")).aiEnabled).toBe(false);
  expect(await revised.set("personal", { aiEnabled: true, providers })).toBeUndefined();
  await revised.set("personal", { aiEnabled: false, providers });
  expect((await processing.get("personal")).aiEnabled).toBe(false);
  expect(() => destination("Search", { ...profile, endpoint: "https://example.org/?key=secret" })).toThrow();
});

it("authorizes a direct private R2 upload without requesting an unsupported checksum header", async () => {
  const env = {
    UPTODO_MEDIA_PROVIDER: "r2", UPTODO_MEDIA_BUCKET: "media", UPTODO_MEDIA_REGION: "auto",
    UPTODO_MEDIA_S3_ENDPOINT: "https://" + "1".repeat(32) + ".r2.cloudflarestorage.com",
    AWS_ACCESS_KEY_ID: "fixture", AWS_SECRET_ACCESS_KEY: "not-a-real-credential",
  };
  expect(() => configuredMedia({ ...env, UPTODO_MEDIA_S3_ENDPOINT: undefined })).toThrow();
  const store = configuredMedia(env);
  if (!store) throw new Error("Missing store");
  const signed = await store.authorizeUpload({ storageKey: "test/original.mp4", byteLength: 50 * 1024 * 1024,
    mediaType: "video/mp4", contentHash: "a".repeat(64) }, new Date(Date.now() + 60_000));
  const url = new URL(signed.url);
  expect(url.origin).toBe(env.UPTODO_MEDIA_S3_ENDPOINT);
  expect(url.searchParams.get("X-Amz-SignedHeaders")).toContain("if-none-match");
  expect(signed.headers["Content-Length"]).toBe("52428800");
  expect(signed.headers["If-None-Match"]).toBe("*");
  expect(signed.headers["x-amz-checksum-sha256"]).toBeUndefined();
});
