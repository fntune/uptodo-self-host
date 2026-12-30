import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { related } from "@uptodo/protocol";
import { exportItems, importItems, LocalRepository, VersionConflict } from "../src/storage";

async function vault() { return LocalRepository.open(`test-${crypto.randomUUID()}`); }
describe("local provider", () => {
  it("persists a linked capture and scheduled task across reopening without a server", async () => {
    const name = `persist-${crypto.randomUUID()}`, repository = await LocalRepository.open(name);
    const note = await repository.put("note", { kind: "note", fields: { title: "Reading notes", body: "A lasting idea", tags: ["learning"] }, expectedVersion: 0, deleted: false });
    await repository.put("task", { kind: "task", fields: { title: "Review the idea", sourceId: note.id, status: "scheduled", scheduledStart: 1789551000, scheduledEnd: 1789552800 }, expectedVersion: 0, deleted: false });
    await repository.close(); const reopened = await LocalRepository.open(name);
    expect((await reopened.search("lasting learning")).map(item => item.id)).toEqual(["note"]);
    expect(related(await reopened.list(), note).map(item => item.id)).toEqual(["task"]);
    expect((await reopened.get("task"))?.fields.scheduledEnd).toBe(1789552800);
    await reopened.close();
  });
  it("rejects concurrent edits and retains the previous version", async () => {
    const repository = await vault();
    const note = await repository.put("note", { kind: "note", fields: { body: "Original" }, expectedVersion: 0, deleted: false });
    const result = await Promise.allSettled(["One", "Two"].map(body => repository.put(note.id, { kind: "note", fields: { body }, expectedVersion: note.version, deleted: false })));
    expect(result.filter(value => value.status === "fulfilled")).toHaveLength(1);
    expect(result.find(value => value.status === "rejected")).toMatchObject({ reason: expect.any(VersionConflict) });
    expect((await repository.db.get("revisions", `${note.id}:${note.version}`))?.fields.body).toBe("Original");
    await repository.close();
  });
  it("exports and imports without changing IDs or relationships; detects conflicts before writing", async () => {
    const source = await vault(), destination = await vault();
    await source.put("one", { kind: "note", fields: { title: "One", body: "[[Two]]" }, expectedVersion: 0, deleted: false });
    await source.put("two", { kind: "note", fields: { title: "Two", body: "A second idea" }, expectedVersion: 0, deleted: false });
    const text = exportItems(await source.list());
    expect(await importItems(destination, text)).toBe(2); expect(await importItems(destination, text)).toBe(0);
    expect(related(await destination.list(), (await destination.get("one"))!).map(item => item.id)).toEqual(["two"]);
    const conflicting = await vault();
    await conflicting.put("one", { kind: "note", fields: { body: "Different" }, expectedVersion: 0, deleted: false });
    await expect(importItems(conflicting, text)).rejects.toThrow("already exists"); expect(await conflicting.get("two")).toBeUndefined();
    await Promise.all([source.close(), destination.close(), conflicting.close()]);
  });
  it("rejects private capture fields and malformed imports at the provider boundary", async () => {
    const repository = await vault();
    await expect(importItems(repository, JSON.stringify({ format: "uptodo-items", version: 1, items: [{ id: "private", kind: "note", fields: { blobId: "secret" }, version: 1, deleted: false }] }))).rejects.toThrow();
    expect(await repository.list()).toEqual([]); await repository.close();
  });
});
