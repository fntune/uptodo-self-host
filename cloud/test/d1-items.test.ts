import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CloudLinkCapture, SharedCommand } from "@uptodo/protocol";
import { CaptureConflict, captureClient, captureLink } from "../src/capture.js";
import { upgradeD1Workspace } from "../src/d1/workspace.js";
import { Conflict, Items, ManagedItem } from "../src/items.js";
import { CommandMismatch, SharedItems } from "../src/shared.js";
import { workspaceProtocol } from "../src/workspace.js";
import { d1Fixture } from "./d1-fixture.js";

function link(workspaceId: string, userNote: string, provisionalItemId?: string) {
  return CloudLinkCapture.parse({
    version: 2, workspaceId, requestId: randomUUID(), visibility: "cloud", intent: "save",
    input: { type: "link", url: "https://example.com/article?utm_source=test" }, title: "Robotics",
    userNote, provisionalItemId, provenance: { entrypoint: "test" },
  });
}

describe("D1 item synchronization", () => {
  const key = randomUUID();
  let fixture: Awaited<ReturnType<typeof d1Fixture>>;
  beforeAll(async () => { fixture = await d1Fixture(); }, 30000);
  afterAll(async () => { await fixture?.dispose(); });

  it("commits concurrent captures in feed order and rejects stale updates", async () => {
    const items = new Items(fixture.db, "concurrent");
    await Promise.all(["alpha", "beta", "gamma"].map(title => items.capture("note", { title })));
    const first = await items.changes(0, 1);
    const remaining = await items.changes(first[0].version);
    expect([...first, ...remaining].map(item => item.fields.title).sort()).toEqual(["alpha", "beta", "gamma"]);
    const { id, version } = first[0];
    const mutation = { kind: "note", fields: { body: "robotics" }, expectedVersion: version, deleted: false } as const;
    const changed = await items.put(id, mutation);
    await expect(items.put(id, mutation)).rejects.toBeInstanceOf(Conflict);
    expect((await items.search("robotics"))[0]).toMatchObject(changed);
    expect(await items.getVisible([id])).toEqual([changed]);
    expect(await items.sharingState([id])).toEqual([{ itemId: id, grantEpoch: 0, version: changed.version }]);
    const removed = await items.put(id, { ...mutation, expectedVersion: changed.version, deleted: true });
    expect(removed.fields).toEqual({});
    expect(await items.search("robotics")).toEqual([]);
    await expect(items.put(id, { ...mutation, expectedVersion: removed.version })).rejects.toBeInstanceOf(Conflict);
    await items.put(id, { ...mutation, expectedVersion: removed.version, republish: true });
    expect(await items.list("note")).toHaveLength(3);
  });

  it("adopts legacy items above the last feed cursor and preserves capture identities", async () => {
    const { db } = fixture;
    const workspace = "upgrade";
    const items = new Items(db, workspace);
    const request = link(workspace, "another source note");
    const resource = await items.capture("resource", { url: "https://example.com/article" });
    const note = await items.capture("note", { title: "Notes" });
    expect(await workspaceProtocol(db, workspace)).toBe(1);
    expect(await upgradeD1Workspace(db, workspace, key)).toBe(2);
    expect(await upgradeD1Workspace(db, workspace, key)).toBe(0);
    expect(await workspaceProtocol(db, workspace)).toBe(2);
    const shared = new SharedItems(db, workspace, key);
    expect((await shared.changes(note.version)).changes.map(change => change.itemId)).toEqual([resource.id, note.id]);
    expect(await captureLink(db, key, request)).toMatchObject({ disposition: "addedCapture", itemId: resource.id });
    await expect(items.put(note.id, { kind: "note", fields: {}, expectedVersion: note.version, deleted: true })).rejects.toBeInstanceOf(ManagedItem);
    const client = { requestId: randomUUID(), kind: "note", fields: { title: "Fresh" } } as const;
    const saved = await captureClient(db, workspace, key, client);
    expect(saved).toMatchObject({ protocol: 2, reused: false });
    expect(await captureClient(db, workspace, key, client)).toEqual({ ...saved, reused: true });
    await expect(captureClient(db, workspace, key, { ...client, fields: { title: "Different" } })).rejects.toBeInstanceOf(CaptureConflict);
  });

  it("replays requests, resolves aliases and erases preserved content only after confirmation", async () => {
    const { db } = fixture;
    const workspace = "links";
    const shared = new SharedItems(db, workspace, key);
    const request = link(workspace, "First note", "first");
    const another = link(workspace, "Second note", "second");
    const [created, replay, added] = await Promise.all([request, request, another].map(input => captureLink(db, key, input)));
    expect(created).toEqual(replay);
    expect(created.itemId).toBe(added.itemId);
    expect(created.occurrenceId).not.toBe(added.occurrenceId);
    await expect(captureLink(db, key, { ...request, userNote: "changed" })).rejects.toBeInstanceOf(CaptureConflict);
    const current = await shared.current("second");
    expect(current).toEqual(await shared.current("first"));
    expect(current?.state).toBe("active");
    expect((await shared.occurrences("second")).occurrences).toHaveLength(2);
    const attachment = randomUUID();
    await db.query(`INSERT INTO cloud_media(id,workspace,item_id,epoch,role,media_type,byte_length,content_hash,storage_key,state,issued_until,etag)
      VALUES(?1,?2,?3,1,'original','image/png',1,'hash','test','ready',0,'etag')`, [attachment, workspace, created.itemId]);
    const start = await shared.command(SharedCommand.parse({
      op: "beginPrivate", version: 2, itemId: "second", commandId: randomUUID(), grantEpoch: current?.grantEpoch, baseVersion: current?.version,
    }));
    expect(start.state).toBe("revoking");
    expect((await shared.occurrences("first")).occurrences).toEqual([]);
    expect((await new Items(db, workspace).get(created.itemId))?.fields).toEqual({});
    const frozen = await shared.preservation("first");
    expect(frozen?.occurrences).toHaveLength(2);
    expect(frozen?.snapshot.fields.title).toBe("Robotics");
    const finalize = {
      op: "finalizePrivate", version: 2, itemId: "first", commandId: randomUUID(),
      grantEpoch: start.grantEpoch, baseVersion: frozen?.version, preservationId: frozen?.preservationId,
    };
    expect((await shared.command(SharedCommand.parse(finalize))).status).toBe("conflict");
    expect(await shared.command(SharedCommand.parse({ ...finalize, commandId: randomUUID(), attachmentIds: [attachment] })))
      .toMatchObject({ state: "revoked", mediaErasurePending: true });
    expect(await db.query("SELECT state FROM cloud_media WHERE id=?1", [attachment])).toEqual([{ state: "erasing" }]);
    expect(await shared.preservation("first")).toBeUndefined();
    expect(await db.query("SELECT id FROM cloud_capture_occurrences WHERE workspace=?1", [workspace])).toEqual([]);
    await expect(captureLink(db, key, link(workspace, "Later"))).rejects.toBeInstanceOf(CaptureConflict);
  });

  it("rolls back a capture and its feed position when saving the receipt fails", async () => {
    const { db } = fixture;
    const workspace = "rollback";
    const request = link(workspace, "Uncommitted");
    const items = new Items(db, workspace);
    await db.query(`CREATE TRIGGER reject_test_receipt BEFORE INSERT ON cloud_capture_receipts
      WHEN new.workspace='rollback' BEGIN SELECT RAISE(ABORT,'receipt rejected'); END`);
    try {
      await expect(captureLink(db, key, request)).rejects.toThrow("receipt rejected");
      expect(await items.changes(0)).toEqual([]);
      expect(await items.search("Uncommitted")).toEqual([]);
      expect(await db.query("SELECT id FROM cloud_enrichment_jobs WHERE workspace=?1", [workspace])).toEqual([]);
    } finally {
      await db.query("DROP TRIGGER reject_test_receipt");
    }
    expect(await captureLink(db, key, request)).toMatchObject({ disposition: "created", version: 1 });
  });

  it("persists one result per shared command and allows a safe rebase of unchanged fields", async () => {
    const shared = new SharedItems(fixture.db, "commands", key);
    const base = { version: 2, itemId: "note", grantEpoch: 0, baseVersion: 0 };
    const share = SharedCommand.parse({ ...base, op: "share", commandId: randomUUID(), kind: "note", fields: { title: "Title" } });
    const created = await shared.command(share);
    const edit = { ...base, op: "edit", grantEpoch: created.grantEpoch, baseVersion: created.version };
    const first = SharedCommand.parse({ ...edit, commandId: randomUUID(), patch: { body: "new" } });
    const [saved, replay] = await Promise.all([shared.command(first), shared.command(first)]);
    expect(saved).toEqual(replay);
    expect(saved.status).toBe("accepted");
    expect(await shared.commandReceipts([first.commandId])).toEqual([saved]);
    expect(await shared.commandReceipt(first.commandId)).toEqual(saved);
    await expect(shared.command(SharedCommand.parse({ ...first, patch: { title: "conflicting" } }))).rejects.toBeInstanceOf(CommandMismatch);
    const stale = { ...edit, commandId: randomUUID(), patch: { title: "Rebased" } };
    expect(await shared.command(SharedCommand.parse(stale))).toMatchObject({ status: "conflict", safeRebase: true });
    const rebased = await shared.command(SharedCommand.parse({ ...stale, commandId: randomUUID(), baseVersion: saved.version,
      rootIntentId: stale.commandId, replacesCommandId: stale.commandId }));
    expect(rebased.status).toBe("accepted");
    expect(await shared.current(base.itemId)).toMatchObject({ snapshot: { fields: { title: "Rebased", body: "new" } } });
    const removed = await shared.command(SharedCommand.parse({ ...edit, op: "delete", commandId: randomUUID(), baseVersion: rebased.version }));
    expect(removed).toMatchObject({ state: "deleted", mediaErasurePending: false });
    expect((await shared.changes(rebased.version)).changes).toMatchObject([{ state: "deleted" }]);
  });
});
