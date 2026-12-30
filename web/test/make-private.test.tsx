// @vitest-environment jsdom
import { act } from "react";
import "fake-indexeddb/auto";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SharedCommand } from "@uptodo/protocol";
import type { Root } from "react-dom/client";
import type { CloudItem } from "@uptodo/protocol";
import { Detail } from "../src/App";
import { LocalRepository, RemoteRepository } from "../src/storage";

const initial: CloudItem = { id: "capture", kind: "note", fields: { title: "Original title" }, version: 1, deleted: false };

let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase("uptodo-personal-v1");
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
});

function button(label: string): HTMLButtonElement {
  const result = Array.from(document.querySelectorAll("button")).find(button => button.textContent?.trim() === label);
  if (!result) throw new Error(`Missing button ${label}`);
  return result;
}

function titleInput(): HTMLInputElement {
  const input = document.querySelector('input[aria-label="Capture title"]');
  if (!(input instanceof HTMLInputElement)) throw new Error("Missing title input");
  return input;
}

async function loadCapture(command: (input: SharedCommand) => Promise<void>) {
  let item = initial;
  vi.stubGlobal("fetch", vi.fn(async (url: string, options: RequestInit = {}) => {
    const path = new URL(url).pathname;
    switch (path) {
      case "/api/session": return Response.json({ token: "fixture", workspace: "personal" });
      case "/api/capabilities": return Response.json({ sharedCommands: true, workspaceProtocol: false });
      case "/api/items/capture": return Response.json(item);
      case "/api/v2/items/capture":
        return Response.json(item.deleted
          ? { cursor: item.version, itemId: item.id, grantEpoch: 2, version: item.version, state: "revoking" }
          : { cursor: item.version, itemId: item.id, grantEpoch: 1, version: item.version, state: "active", snapshot: item });
      case "/api/v2/commands": {
        const input = SharedCommand.parse(JSON.parse(String(options.body)));
        await command(input);
        if (input.op === "edit") item = { ...item, fields: { ...item.fields, ...input.patch }, version: 2 };
        if (input.op === "beginPrivate") {
          if (input.baseVersion < item.version) {
            return Response.json({ commandId: input.commandId, itemId: item.id, status: "conflict", grantEpoch: 1, version: item.version, state: "active" });
          }
          item = { ...item, deleted: true, version: item.version + 1 };
        }
        return Response.json({
          commandId: input.commandId, itemId: item.id, status: "accepted", grantEpoch: item.deleted ? 2 : 1,
          version: item.version, state: item.deleted ? "revoking" : "active",
        });
      }
      default: throw new Error(`Unexpected request for ${path}`);
    }
  }));
  const repository = await RemoteRepository.connect("https://cloud.example.test", "personal", "fixture");
  const flush = { current: async () => true };
  await act(async () => root.render(<Detail item={initial} items={[initial]} repository={repository} flush={flush}
    onSaved={() => {}} onPrivate={() => root.render(null)} onWiki={() => {}} onOpen={() => {}} onBack={() => {}} />));
  return {
    advanceServer: () => { item = { ...item, fields: { title: "Server title" }, version: 2 }; },
    revokeInOtherTab: () => repository.makePrivate(item),
  };
}

async function editTitle(input: HTMLInputElement, title: string) {
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setValue?.call(input, title);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function deferred() {
  let release: () => void = () => { throw new Error("Deferred promise is uninitialized"); };
  const promise = new Promise<void>(resolve => { release = () => resolve(); });
  return { promise, resolve: release };
}

it("disables editing through the draft save and the Make Private request", async () => {
  const save = deferred(), privacy = deferred();
  const commands: string[] = [];
  await loadCapture(async input => {
    commands.push(input.op);
    if (input.op === "edit") await save.promise;
    if (input.op === "beginPrivate") await privacy.promise;
  });
  const input = titleInput();
  await editTitle(input, "Draft title");
  await act(async () => button("Make Private").click());
  expect(commands).toEqual(["edit"]);
  expect(input.disabled).toBe(true);
  await act(async () => save.resolve());
  expect(commands).toEqual(["edit", "beginPrivate"]);
  expect(input.disabled).toBe(true);
  expect(document.querySelector('iframe[title="Document editor"]')?.hasAttribute("inert")).toBe(true);
  await act(async () => privacy.resolve());
  expect(document.querySelector('input[aria-label="Capture title"]')).toBeNull();
});

it("keeps an unsaved title when a cached editor lacks the edit control and saving fails", async () => {
  const save = deferred();
  await loadCapture(async input => {
    if (input.op !== "edit") throw new Error("Make Private must wait for a successful save");
    await save.promise;
    throw new Error("Server unavailable");
  });
  const frame = document.querySelector("iframe");
  const host = frame?.contentWindow;
  if (!frame || !host) throw new Error("Missing document editor");
  const setDocument = vi.fn();
  Object.defineProperty(host, "uptodoEditor", { value: { setDocument, flush: vi.fn() } });
  const input = titleInput();
  await editTitle(input, "Draft from cached editor");
  await act(async () => button("Make Private").click());
  expect(input.disabled).toBe(true);
  expect(frame.hasAttribute("inert")).toBe(true);
  await act(async () => save.resolve());
  expect(titleInput().value).toBe("Draft from cached editor");
  expect(input.disabled).toBe(false);
  expect(button("Retry save")).toBeTruthy();
  await act(async () => frame.dispatchEvent(new Event("load")));
  expect(setDocument).toHaveBeenCalled();
});

it("keeps a draft in this browser when another tab makes the item private", async () => {
  const commands: string[] = [];
  const { revokeInOtherTab } = await loadCapture(async input => { commands.push(input.op); });
  await editTitle(titleInput(), "Draft from first tab");
  await revokeInOtherTab();
  const local = await LocalRepository.open();
  try {
    await act(async () => {
      button("Make Private").click();
      await vi.waitFor(async () => {
        expect((await local.list()).map(item => item.fields.title)).toEqual(["Draft from first tab (draft copy)"]);
      });
    });
    expect(commands).toEqual(["beginPrivate"]);
    expect(document.querySelector('[role="status"]')?.textContent).toBe("Saved on this browser");
  } finally {
    await local.close();
  }
});

it("lets the user load the server version and retry Make Private", async () => {
  const versions: number[] = [];
  const { advanceServer } = await loadCapture(async input => {
    if (input.op === "beginPrivate") versions.push(input.baseVersion);
  });
  advanceServer();
  await act(async () => button("Make Private").click());
  expect(versions).toEqual([1]);
  expect(titleInput().disabled).toBe(false);
  await act(async () => button("Load latest").click());
  expect(titleInput().value).toBe("Server title");
  await act(async () => button("Make Private").click());
  expect(versions).toEqual([1, 2]);
  expect(document.querySelector('input[aria-label="Capture title"]')).toBeNull();
});
