// @vitest-environment jsdom
/// <reference types="vitest/jsdom" />
import "fake-indexeddb/auto";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi, type TestContext } from "vitest";
import { App } from "../src/App";

const key = "a".repeat(43);

async function open(context: TestContext, fragment = key) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("localStorage", jsdom.window.localStorage);
  vi.stubGlobal("sessionStorage", jsdom.window.sessionStorage);
  const request = vi.fn(async (_url: string, _options: RequestInit) => new Response(null, { status: 401 }));
  vi.stubGlobal("fetch", request);
  localStorage.setItem("uptodo-started", "true");
  localStorage.setItem("uptodo-mode", "local");
  localStorage.setItem("uptodo-server", "https://previous.example.test");
  localStorage.setItem("uptodo-workspace", "previous");
  history.replaceState(null, "", `/app#setup/${fragment}`);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  context.onTestFinished(async () => {
    await act(async () => root.unmount());
    document.body.replaceChildren();
    localStorage.clear();
    vi.unstubAllGlobals();
  });
  await act(async () => root.render(<App />));
  return request;
}

function input(selector: string) {
  const element = document.querySelector(`input${selector}`);
  if (!(element instanceof HTMLInputElement)) throw new Error(`Missing input ${selector}`);
  return element;
}

async function edit(selector: string, value: string) {
  const element = input(selector);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function submit() {
  await edit('[name="username"]', "alice");
  await edit('[name="password"]', "a long test password");
  const generate = Array.from(document.querySelectorAll("button")).find(button => button.textContent === "Generate a new workspace ID");
  if (!generate) throw new Error("Missing workspace generator");
  await act(async () => generate.click());
  await act(async () => input('[name="password"]').form?.requestSubmit());
}

it("opens a setup link on this server and submits only after confirmation", async context => {
  const request = await open(context);
  expect(location.hash).toBe("");
  expect(input('[value="custom"]').checked).toBe(true);
  expect(input('[type="url"]').value).toBe(location.origin);
  expect(document.querySelector<HTMLSelectElement>('select[name="action"]')?.value).toBe("signup");
  expect(input('[name="registrationKey"]').value).toBe(key);
  expect(request).not.toHaveBeenCalled();
  await submit();
  expect(request).toHaveBeenCalledTimes(1);
  const [url, options] = request.mock.calls[0];
  expect(url).toBe(location.origin + "/api/session");
  expect(JSON.parse(String(options.body))).toMatchObject({ action: "signup", registrationKey: key });
  expect(JSON.stringify([localStorage, sessionStorage])).not.toContain(key);
});

it("drops the prefilled key on a server change and rejects its reuse on another host", async context => {
  const request = await open(context);
  await edit('[type="url"]', "https://other.example.test");
  expect(input('[name="registrationKey"]').value).toBe("");
  await edit('[name="registrationKey"]', key);
  await submit();
  expect(request).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain("only on the server that created it");
});

it("discards the key on close and preserves the regular connection settings", async context => {
  await open(context);
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Close data settings"]')?.click());
  await act(async () => document.querySelector<HTMLButtonElement>(".sidebar-bottom button")?.click());
  expect(input('[value="local"]').checked).toBe(true);
  await act(async () => input('[value="custom"]').click());
  expect(input('[type="url"]').value).toBe("https://previous.example.test");
  const action = document.querySelector<HTMLSelectElement>('select[name="action"]');
  if (!action) throw new Error("Missing account access");
  await act(async () => {
    action.value = "signup";
    action.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(input('[name="registrationKey"]').value).toBe("");
});

it("removes a malformed setup fragment without opening a signup form", async context => {
  await open(context, "incomplete");
  expect(location.hash).toBe("");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
