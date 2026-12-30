import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { Client } from "pg";
import { CloudLinkCapture } from "@uptodo/protocol";
import { database } from "../src/db.js";
import { Items } from "../src/items.js";
import { captureLink } from "../src/capture.js";
import { SharedItems } from "../src/shared.js";
import { schemaScripts } from "../src/migrations.js";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("TEST_DATABASE_URL must name a disposable Postgres database");
const db = database(url, "postgres");
const migrator = new Client({ connectionString: url });
await migrator.connect();
try {
  for (const script of await schemaScripts()) await migrator.query(script);
} finally {
  await migrator.end();
}
const items = new Items(db, "portable-test");
const note = await items.capture("note", { title: "Independent hosting", body: "Use ordinary PostgreSQL without a vendor runtime" });
if (!(await items.search("hosting")).some(item => item.id === note.id)) throw new Error("Postgres search failed");
const changed = await items.put(note.id, { kind: "note", fields: { body: "Revised on a self-hosted server" }, expectedVersion: note.version, deleted: false });
if ((await items.get(note.id))?.fields.body !== changed.fields.body) throw new Error("Postgres persistence failed");
await db.query("DELETE FROM cloud_revisions WHERE workspace=$1", ["portable-test"]);
await db.query("DELETE FROM cloud_items WHERE workspace=$1", ["portable-test"]);
console.log("Standard Postgres: capture, full-text search, revision update and fixture cleanup passed");

const feed = new Items(db, "feed-order-test");
await db.query(`
  CREATE FUNCTION hold_feed_insert() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF NEW.workspace = 'feed-order-test' AND NEW.id = 'first' THEN
      PERFORM pg_advisory_xact_lock(450287, 1);
    END IF;
    RETURN NEW;
  END;
  $$`);
await db.query("CREATE TRIGGER hold_feed_insert BEFORE INSERT ON cloud_items FOR EACH ROW EXECUTE FUNCTION hold_feed_insert()");

async function waitForAdvisoryWaiters(expected: number) {
  const deadline = Date.now() + 5000;
  do {
    const [row] = await db.query("SELECT count(*)::integer AS count FROM pg_locks WHERE locktype='advisory' AND NOT granted");
    if (row?.count === expected) return;
    await delay(25);
  } while (Date.now() < deadline);
  throw new Error(`Expected ${expected} blocked writers in the disposable database`);
}

const blocker = new Client({ connectionString: url });
await blocker.connect();
const writes: ReturnType<Items["capture"]>[] = [];
try {
  await blocker.query("BEGIN");
  await blocker.query("SELECT pg_advisory_xact_lock(450287, 1)");
  writes.push(feed.capture("note", { title: "First writer" }, "first"));
  await waitForAdvisoryWaiters(1);
  writes.push(feed.capture("note", { title: "Second writer" }, "second"));
  await waitForAdvisoryWaiters(2);
  if ((await feed.changes(0)).length !== 0) throw new Error("The feed published an item ahead of a blocked write");
} finally {
  await blocker.end();
  await Promise.allSettled(writes);
  await db.query("DROP TRIGGER hold_feed_insert ON cloud_items");
  await db.query("DROP FUNCTION hold_feed_insert()");
}
const [first, second] = await feed.changes(0);
if (first?.id !== "first" || second?.id !== "second") throw new Error("The feed did not preserve write order");
if ((await feed.changes(first.version))[0]?.id !== "second") throw new Error("A feed cursor skipped a committed write");
await db.query("DELETE FROM cloud_items WHERE workspace=$1", [feed.workspace]);
console.log("Standard Postgres: concurrent writes cannot skip a change-feed cursor");

const captureWorkspace = "cloud-link-smoke";
const captureKey = randomBytes(32).toString("base64url");
const link = (url: string, userNote: string) => CloudLinkCapture.parse({
  version: 2, workspaceId: captureWorkspace, requestId: randomUUID(), visibility: "cloud", intent: "save",
  input: { type: "link", url }, provenance: { entrypoint: "smoke" }, userNote,
});
const initial = link("https://example.com/article?utm_source=smoke", "First note");
const repeat = link("https://example.com/article", "Second note");
try {
  const [saved, replayed, added] = await Promise.all([
    captureLink(db, captureKey, initial),
    captureLink(db, captureKey, initial),
    captureLink(db, captureKey, repeat),
  ]);
  if (!isDeepStrictEqual(saved, replayed) || saved.itemId !== added.itemId || saved.occurrenceId === added.occurrenceId) {
    throw new Error("Concurrent link captures did not preserve replay and source identity");
  }
  const occurrences = await db.query("SELECT payload->>'userNote' AS note FROM cloud_capture_occurrences WHERE workspace=$1", [captureWorkspace]);
  if (occurrences.length !== 2 || !occurrences.some(row => row.note === "First note") || !occurrences.some(row => row.note === "Second note")) {
    throw new Error("Concurrent link captures lost occurrence notes");
  }
  const captureItems = new Items(db, captureWorkspace);
  const shared = new SharedItems(db, captureWorkspace, captureKey);
  const item = await captureItems.get(saved.itemId);
  if (!item || item.deleted) throw new Error("Cloud capture projection missing");
  const command = { version: 2 as const, itemId: item.id, grantEpoch: saved.grantEpoch, baseVersion: item.version };
  const beginning = await shared.command({ ...command, op: "beginPrivate", commandId: randomUUID() });
  const hidden = await captureItems.get(item.id);
  if (beginning.state !== "revoking" || !hidden?.deleted || Object.keys(hidden.fields).length > 0) {
    throw new Error("Revoking content remained visible in the old item projection");
  }
  const frozen = await shared.preservation(item.id);
  if (!frozen || frozen.version !== item.version || frozen.occurrences.length !== 2) {
    throw new Error("Native preservation missed frozen occurrences");
  }
  const revoked = await shared.command({ ...command, op: "finalizePrivate", commandId: randomUUID(), grantEpoch: frozen.grantEpoch,
    baseVersion: frozen.version, preservationId: frozen.preservationId });
  if (revoked.state !== "revoked") throw new Error("Frozen snapshot could not be finalized");
  const remaining = await db.query("SELECT id FROM cloud_capture_occurrences WHERE workspace=$1", [captureWorkspace]);
  if (remaining.length !== 0) throw new Error("Cloud tombstone retained occurrence content");
} finally {
  await db.batch([
    { text: "DELETE FROM cloud_capture_receipts WHERE workspace=$1", params: [captureWorkspace] },
    { text: "DELETE FROM cloud_capture_sources WHERE workspace=$1", params: [captureWorkspace] },
    { text: "DELETE FROM cloud_shared_commands WHERE workspace=$1", params: [captureWorkspace] },
    { text: "DELETE FROM cloud_shared_changes WHERE workspace=$1", params: [captureWorkspace] },
    { text: "DELETE FROM cloud_grants WHERE workspace=$1", params: [captureWorkspace] },
    { text: "DELETE FROM cloud_items WHERE workspace=$1", params: [captureWorkspace] },
  ]);
}
console.log("Standard Postgres: cloud link replay, concurrent deduplication and private preservation/erasure passed");
