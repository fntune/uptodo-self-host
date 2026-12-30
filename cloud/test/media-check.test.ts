import { expect, it } from "vitest";
import { checkMedia, disposableR2 } from "../script/check-media.js";
import type { MediaStore } from "../src/enrichment/media/store.js";

async function skipExpiry(ms: number) {
  expect(ms).toBeGreaterThan(0);
  expect(ms).toBeLessThanOrEqual(61_000);
}

const settings = {
  UPTODO_R2_TEST_BUCKET: "uptodo-media-check",
  UPTODO_R2_TEST_ENDPOINT: `https://${"1".repeat(32)}.r2.cloudflarestorage.com`,
  UPTODO_R2_TEST_ACCESS_KEY_ID: "fixture", UPTODO_R2_TEST_SECRET_ACCESS_KEY: "fixture",
};

function fixture() {
  // Exercise the production signer offline. All reads, writes and removals use this map.
  const { authorizeUpload } = disposableR2(settings);
  const existing = "unrelated.txt";
  const objects = new Map([[existing, "unrelated file"]]);
  const removed: string[] = [];
  const store: MediaStore = {
    authorizeUpload,
    async open(key) {
      const text = objects.get(key);
      if (!text) return;
      const data = new Blob([text]);
      return { body: data.stream(), byteLength: data.size, etag: "fixture" };
    },
    async remove(key) { removed.push(key); objects.delete(key); },
  };
  const send: typeof fetch = async (url, init) => {
    const request = new Request(url, init);
    const path = new URL(request.url).pathname;
    expect(path).toMatch(/^\/uptodo-media-check\/checks\/[a-f0-9-]+\/(first|second)\.txt$/);
    expect(request.method).toBe("PUT");
    expect(request.headers.get("If-None-Match")).toBe("*");
    const key = path.slice("/uptodo-media-check/".length);
    if (objects.has(key)) return new Response(null, { status: 412 });
    objects.set(key, await request.text());
    return new Response(null, { status: 200 });
  };
  return { store, send, objects, existing, removed };
}

it("requires one disposable R2 bucket and ignores application credentials", () => {
  expect(() => disposableR2({ ...settings, UPTODO_R2_TEST_BUCKET: "production" })).toThrow();
  expect(() => disposableR2({ ...settings, UPTODO_R2_TEST_SECRET_ACCESS_KEY: undefined, AWS_SECRET_ACCESS_KEY: "fixture" })).toThrow();
  expect(() => disposableR2({ ...settings, UPTODO_R2_TEST_ENDPOINT: "https://example.com" })).toThrow();
});

it("uses two new keys each run and leaves existing data untouched", async () => {
  const { store, send, objects, existing, removed } = fixture();
  await checkMedia(store, send, skipExpiry);
  await checkMedia(store, send, skipExpiry);
  expect(new Set(removed).size).toBe(4);
  expect([...objects]).toEqual([[existing, "unrelated file"]]);
});

it("detects a changed second file after the first deletion and cleans up both", async () => {
  const { store, send, objects, existing } = fixture();
  const changed: MediaStore = { ...store, async remove(key) {
    await store.remove(key);
    if (key.endsWith("/first.txt")) objects.set(key.replace("first.txt", "second.txt"), "changed");
  } };
  await expect(checkMedia(changed, send, skipExpiry)).rejects.toThrow("changed the second");
  expect([...objects.keys()]).toEqual([existing]);
});

it("never deletes a key rejected by a conditional upload", async () => {
  const { store, send, removed } = fixture();
  await expect(checkMedia(store, (url, init) => String(url).includes("/first.txt")
    ? Promise.resolve(new Response(null, { status: 412 })) : send(url, init))).rejects.toThrow("HTTP 412");
  expect(removed).toEqual([expect.stringMatching(/\/second\.txt$/)]);
});

it("removes a verified upload after a lost reply", async () => {
  const { store, send, objects, existing } = fixture();
  await expect(checkMedia(store, async (url, init) => {
    const response = await send(url, init);
    if (String(url).includes("/first.txt")) throw new Error("Lost reply");
    return response;
  })).rejects.toThrow("Lost reply");
  expect([...objects.keys()]).toEqual([existing]);
});

it("reports a failed removal without retrying indefinitely", async () => {
  const { store, send } = fixture();
  const attempts: string[] = [];
  await expect(checkMedia({ ...store, async remove(key) { attempts.push(key); } }, send, skipExpiry)).rejects.toThrow("Could not verify cleanup");
  expect(new Set(attempts).size).toBe(2);
  expect(attempts.length).toBeLessThanOrEqual(3);
});
