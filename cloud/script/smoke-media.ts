import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { attachments, sample } from "./smoke-attachment.js";
import { check, CheckError } from "./smoke-client.js";
import { z } from "zod";
import { secret } from "../src/auth.js";
import { database } from "../src/db.js";
import { stagingWorker } from "../src/hosting/staging.js";

async function settings() {
  const { values } = parseArgs({ options: { settings: { type: "string" } } });
  check(values.settings, "Supply --settings with the path to the private staging settings file.");
  const input = z.object({
    UPTODO_ORIGIN: z.url({ protocol: /^https?$/ }),
    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
    DATABASE_DRIVER: z.enum(["postgres", "neon"]).default("postgres"),
    UPTODO_REGISTRATION_KEY: z.string().min(32),
    CRON_SECRET: z.string().min(32),
  }).parse(JSON.parse(await readFile(values.settings, "utf8")));
  const target = new URL(input.UPTODO_ORIGIN);
  check(target.origin === input.UPTODO_ORIGIN && (stagingWorker(target) || ["localhost", "127.0.0.1"].includes(target.hostname)),
    "Use the exact staging Worker origin or a local test server.");
  return input;
}

async function run() {
  const input = await settings();
  const origin = input.UPTODO_ORIGIN;
  const db = database(input.DATABASE_URL, input.DATABASE_DRIVER);
  const workspace = `media-check-${randomUUID()}`;
  const first = sample(), second = sample();
  const scope = [workspace, [first.attachment.id, second.attachment.id]];

  const { request, post, upload, download, remove } = attachments(origin, workspace);

  async function requireIsolatedMedia() {
    // The staging maintenance endpoint serves the entire test database.
    const other = await db.query("SELECT 1 FROM cloud_media WHERE workspace<>$1 OR NOT (id=ANY($2::uuid[])) LIMIT 1", scope);
    check(!other.length, "Maintenance requires a staging database with no other attachments.");
  }
  async function maintain() {
    await requireIsolatedMedia();
    const reply = await request("/api/maintenance", { headers: { Authorization: `Bearer ${input.CRON_SECRET}` } });
    z.object({ cleaned: z.literal(true) }).parse(await reply.json());
  }

  let waited = false;
  async function expireUploads() {
    if (waited) return;
    const [row] = await db.query(`SELECT greatest(0,ceil(extract(epoch FROM max(issued_until)-now())*1000))::int AS ms
      FROM cloud_media WHERE workspace=$1 AND id=ANY($2::uuid[])`, scope);
    const ms = z.number().int().parse(row?.ms);
    check(ms <= 69_000, "Staging must issue upload permissions for at most one minute.");
    waited = true;
    if (ms) await delay(ms + 1000);
  }

  async function cleanup() {
    // Keep the storage keys until the Worker confirms erasure, including after partial uploads.
    const pending = await db.query(`
      WITH marked AS (
        UPDATE cloud_media SET state='erasing',next_check_at=now()
        WHERE workspace=$1 AND id=ANY($2::uuid[]) RETURNING storage_key
      ), retired AS (
        DELETE FROM oauth_state WHERE key LIKE 'upload:%' AND value->>'storageKey' IN (SELECT storage_key FROM marked)
      )
      SELECT 1 FROM marked`, scope);
    if (pending.length) {
      await expireUploads();
      await maintain();
    }
    await db.transaction(async tx => {
      const remaining = await tx.query("SELECT 1 FROM cloud_media WHERE workspace=$1 LIMIT 1", [workspace]);
      check(!remaining.length, "Storage cleanup is incomplete. The pending records remain available for maintenance.");
      await tx.query("DELETE FROM oauth_state WHERE key LIKE 'device:%' AND value->>'workspace'=$1", [workspace]);
      for (const table of ["cloud_capture_receipts", "cloud_capture_sources", "cloud_shared_commands", "cloud_shared_changes",
        "cloud_grants", "cloud_revisions", "cloud_items", "audit", "cloud_memberships"]) {
        await tx.query(`DELETE FROM ${table} WHERE workspace=$1`, [workspace]);
      }
      await tx.query("DELETE FROM cloud_accounts WHERE username=$1", [workspace]);
    });
  }

  const features = await (await request("/api/capabilities")).json();
  check(z.object({ authMode: z.literal("accounts"), registrationKeyRequired: z.literal(true),
    protocol: z.literal(2) }).safeParse(features).success, "Require an invitation-only staging Worker with capture enabled.");
  await requireIsolatedMedia();
  console.log(`Testing disposable workspace ${workspace}.`);
  try {
    const session = z.object({ workspace: z.literal(workspace), token: z.string().min(1) }).parse(await post("/api/device", {
      action: "signup", username: workspace, password: secret(), workspace, registrationKey: input.UPTODO_REGISTRATION_KEY,
    }));
    const { token } = session;
    const membership = await db.query(`SELECT 1 FROM cloud_memberships m JOIN cloud_accounts a ON a.id=m.account_id
      WHERE m.workspace=$1 AND a.username=$1`, [workspace]);
    check(membership.length === 1, "The database does not match the staging Worker. Check the test account.");
    console.log("Device sign-up succeeded and the test account matched the staging database.");
    // Wait for both uploads to settle before cleanup, even if one request fails.
    const [one, two] = await Promise.allSettled([upload(first, token), upload(second, token)]);
    if (one.status === "rejected") throw one.reason;
    if (two.status === "rejected") throw two.reason;
    check(one.value.itemId !== two.value.itemId, "The two captures refer to the same source.");
    await Promise.all([download(first, token), download(second, token)]);
    console.log("Both files matched their original bytes. Both repeated PUT requests returned HTTP 401.");

    await remove(one.value, token);
    await Promise.all([download(first, token, 404), download(second, token)]);
    await expireUploads();
    await maintain();
    const rows = await db.query("SELECT id,state FROM cloud_media WHERE workspace=$1", [workspace]);
    check(rows.length === 1 && rows[0].id === second.attachment.id && rows[0].state === "ready",
      "Maintenance did not remove only the first attachment record.");
    await Promise.all([download(first, token, 404), download(second, token)]);
    console.log("The deleted attachment returned HTTP 404. Maintenance removed its database row. The second file stayed intact.");
  } finally {
    await cleanup();
  }
  console.log("Maintenance removed the remaining attachment. Test records and credentials were removed.");
}

run().catch((error: unknown) => {
  // SDK and validation errors can include credentials.
  console.error(error instanceof CheckError ? error.message : "Media verification failed. Check the staging settings, database and Worker logs.");
  process.exitCode = 1;
});
