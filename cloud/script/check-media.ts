import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { verifiedBytes } from "../src/enrichment/media/input.js";
import { configuredMedia, type MediaStore, type ObjectAddress } from "../src/enrichment/media/store.js";

class CheckError extends Error {}

// Never fall back to the application's storage bucket or credentials.
export function disposableR2(env: NodeJS.ProcessEnv): MediaStore {
  const settings = z.object({
    UPTODO_R2_TEST_BUCKET: z.literal("uptodo-media-check"),
    UPTODO_R2_TEST_ENDPOINT: z.url().refine(value => URL.parse(value)?.origin === value),
    UPTODO_R2_TEST_ACCESS_KEY_ID: z.string().min(1),
    UPTODO_R2_TEST_SECRET_ACCESS_KEY: z.string().min(1),
  }).safeParse(env);
  if (!settings.success) throw new CheckError("Set the four UPTODO_R2_TEST variables for the private uptodo-media-check bucket.");
  const store = configuredMedia({
    UPTODO_MEDIA_PROVIDER: "r2", UPTODO_MEDIA_REGION: "auto",
    UPTODO_MEDIA_BUCKET: settings.data.UPTODO_R2_TEST_BUCKET,
    UPTODO_MEDIA_S3_ENDPOINT: settings.data.UPTODO_R2_TEST_ENDPOINT,
    AWS_ACCESS_KEY_ID: settings.data.UPTODO_R2_TEST_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY: settings.data.UPTODO_R2_TEST_SECRET_ACCESS_KEY,
  });
  if (!store) throw new CheckError("R2 configuration is missing.");
  return store;
}

export async function checkMedia(store: MediaStore, send = fetch, wait = (ms: number) => delay(ms)): Promise<void> {
  const run = randomUUID();
  const expiresAt = new Date(Date.now() + 60_000);
  const pending = new Set<string>();

  async function matches(file: ObjectAddress): Promise<boolean> {
    const object = await store.open(file.storageKey, AbortSignal.timeout(20_000));
    if (!object) return false;
    return !!await verifiedBytes(object, file.contentHash, file.byteLength);
  }

  async function upload(name: string) {
    const body = Buffer.from(`UpTodo R2 check ${run} ${name}\n`);
    const file = {
      storageKey: `checks/${run}/${name}.txt`, mediaType: "text/plain", byteLength: body.length,
      contentHash: createHash("sha256").update(body).digest("hex"),
    };
    const signed = await store.authorizeUpload(file, expiresAt);
    if (signed.headers["If-None-Match"] !== "*") throw new CheckError("The upload must reject an existing key.");
    let response: Response;
    try {
      response = await send(signed.url, {
        method: "PUT", headers: signed.headers, body, redirect: "error", signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      // A lost reply can follow a committed PUT. Claim the key only if its random payload matches.
      if (await matches(file)) pending.add(file.storageKey);
      throw error;
    }
    if (response.ok) pending.add(file.storageKey);
    await response.body?.cancel();
    if (!response.ok) throw new CheckError(`R2 rejected a test upload with HTTP ${response.status}.`);
    if (!await matches(file)) throw new CheckError("The downloaded test bytes did not match the upload.");
    return file;
  }

  async function remove(key: string) {
    await store.remove(key);
    const remaining = await store.open(key, AbortSignal.timeout(20_000));
    if (remaining) {
      await remaining.body.cancel();
      throw new CheckError("A deleted test object was still readable.");
    }
    pending.delete(key);
  }

  try {
    // Finish both writes before cleanup, even if one upload fails.
    const [first, second] = await Promise.allSettled([upload("first"), upload("second")]);
    if (first.status === "rejected") throw first.reason;
    if (second.status === "rejected") throw second.reason;
    // A signed PUT can recreate a deleted object while the upload URL is valid.
    await wait(Math.max(0, expiresAt.getTime() + 1000 - Date.now()));
    await remove(first.value.storageKey);
    if (!await matches(second.value)) throw new CheckError("Deleting the first object changed the second.");
  } finally {
    const cleanup = await Promise.allSettled([...pending].map(remove));
    if (cleanup.some(result => result.status === "rejected")) {
      throw new CheckError(`Could not verify cleanup. Check the generated test keys ${[...pending].join(", ")}.`);
    }
  }
}

async function main() {
  if (process.argv.length !== 2) throw new CheckError("Use environment variables only. This check accepts no arguments.");
  await checkMedia(disposableR2(process.env));
  console.log("Both R2 uploads matched their hashes. The second survived the first deletion. Both test keys are now absent.");
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error: unknown) => {
    // Provider errors can contain signed URLs.
    console.error(error instanceof CheckError ? error.message : "R2 verification failed. Check the test endpoint, permissions and network.");
    process.exitCode = 1;
  });
}
