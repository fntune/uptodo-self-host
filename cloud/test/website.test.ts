import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import express from "express";
import { parseHTML } from "linkedom";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { website } from "../src/website.js";

describe("public App Store links", () => {
  const directory = fileURLToPath(new URL("../../web/public/", import.meta.url));
  const app = website(express(), directory);
  let server: ReturnType<typeof app.listen>;
  let origin: string;

  beforeAll(async () => {
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
    origin = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });

  it("lets visitors find both pages from the home page", async () => {
    const response = await fetch(origin);
    const { document } = parseHTML(await response.text());
    for (const path of ["/privacy", "/support"]) {
      expect(document.querySelector(`footer a[href="${path}"]`)).not.toBeNull();
    }
    expect(document.querySelector('a[href="/hosting"]')).not.toBeNull();
    expect(document.querySelector('a[href="/app"]')).not.toBeNull();
  });

  it("explains both self-hosting choices without sending data to a setup service", async () => {
    const response = await fetch(origin + "/hosting", { redirect: "error" });
    expect(response.status).toBe(200);
    const { document } = parseHTML(await response.text());
    expect(document.querySelector("#cloudflare")?.textContent).toContain("RESEARCH");
    expect(document.querySelector("#cloudflare")?.textContent).toContain("MEDIA");
    expect(document.querySelector("#vercel")?.textContent).toContain("/api/research");
    expect(document.querySelector("#connect")?.textContent).toContain("first Apple device");
    expect(document.querySelector("script,form")).toBeNull();
    expect(response.headers.has("set-cookie")).toBe(false);
  });

  it.each(["/privacy", "/support"])("serves %s without a session or scripts", async path => {
    const response = await fetch(origin + path, { redirect: "error" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("content-security-policy")).toContain("object-src 'none'");
    expect(response.headers.has("set-cookie")).toBe(false);
    const { document } = parseHTML(await response.text());
    expect(document.querySelector("main h1")?.textContent).toMatch(path === "/privacy" ? /privacy/i : /support/i);
    expect(document.querySelector("script")).toBeNull();
    expect(document.querySelector('a[href^="mailto:hi@fntune.ai"]')).not.toBeNull();
  });
});

async function buildGuide(template?: string) {
  const output = await mkdtemp(join(tmpdir(), "uptodo-hosting-"));
  try {
    await promisify(execFile)(process.execPath, ["build.mjs", "--output", output], {
      cwd: new URL("../../web/", import.meta.url),
      env: { ...process.env, UPTODO_CLOUDFLARE_TEMPLATE_URL: template },
    });
    const [page, index] = await Promise.all(["hosting.html", "hosting/index.html"].map(file =>
      readFile(join(output, file), "utf8")));
    expect(index).toBe(page);
    return parseHTML(page).document;
  } finally {
    await rm(output, { recursive: true, force: true });
  }
}

function expectVercelButtons(document: Document, repo: string) {
  const selector = 'a[href^="https://vercel.com/new/clone?"]';
  expect(document.querySelectorAll(selector)).toHaveLength(3);
  for (const section of [".hero", "#vercel"]) {
    const button = document.querySelector(`${section} ${selector}`);
    expect(button?.textContent).toBe("Deploy to Vercel");
    expect(button?.classList.contains("primary")).toBe(true);
    const { searchParams } = new URL(button?.getAttribute("href") ?? "");
    expect([...searchParams.keys()]).toEqual(["repository-url", "stores"]);
    expect(searchParams.get("repository-url")).toBe(repo);
    expect(JSON.parse(searchParams.get("stores") ?? "null")).toEqual([
      { type: "integration", integrationSlug: "neon", productSlug: "neon", protocol: "storage", allowConnectExistingProduct: false },
      { type: "blob", access: "private" },
    ]);
  }
  const own = document.querySelector(`#postgres ${selector}`);
  expect(own?.textContent).toBe("Use my PostgreSQL");
  const { searchParams } = new URL(own?.getAttribute("href") ?? "");
  expect([...searchParams.keys()].sort()).toEqual(["env", "envDescription", "envLink", "repository-url", "stores"]);
  expect(searchParams.get("repository-url")).toBe(repo);
  expect(searchParams.get("env")).toBe("DATABASE_URL");
  expect(searchParams.get("envDescription")).toContain("empty PostgreSQL");
  expect(searchParams.get("envLink")).toBe("https://uptodo.ai/hosting#postgres");
  expect(JSON.parse(searchParams.get("stores") ?? "null")).toEqual([{ type: "blob", access: "private" }]);
}

describe("self-hosting guide", () => {
  it("links both providers to the public server template with new private storage", async () => {
    const document = await buildGuide();
    const repo = "https://github.com/fntune/uptodo-self-host";
    expectVercelButtons(document, repo);
    for (const section of [".hero", "#cloudflare"]) {
      const button = document.querySelector(`${section} a[href^="https://deploy.workers.cloudflare.com/"]`);
      expect(button?.textContent).toBe("Deploy to Cloudflare");
      expect(new URL(button?.getAttribute("href") ?? "").searchParams.get("url")).toBe(repo);
    }
    expect(document.querySelector(`a[href="${repo}"]`)).not.toBeNull();
    expect(document.querySelector('.hero a[href="#cloudflare"]')).not.toBeNull();
    expect(document.querySelector('.hero a[href="#vercel"]')).not.toBeNull();
    const vercel = document.querySelector("#vercel")?.textContent;
    expect(vercel).toContain("Neon Free");
    expect(vercel).toContain("private Vercel Blob store");
    expect(vercel).toContain("UPTODO-SETUP.txt");
    expect(document.querySelector('#vercel a[href="#connect"]')).not.toBeNull();
    const dashboard = document.querySelector("main section");
    expect(dashboard?.id).toBe("cloudflare");
    expect(dashboard?.textContent).toContain("D1");
    expect(dashboard?.textContent).toContain("UPTODO-SETUP.txt");
    expect(dashboard?.textContent).toContain("Keep both buckets private");
    expect(dashboard?.textContent).not.toMatch(/schema\.sql|three keys|DATABASE_URL/);
    expect(document.querySelector("#setup")?.textContent).toContain("--config ../wrangler.postgres.jsonc");
    expect(document.querySelector("#connect")?.textContent).toContain("expire after 24 hours");
    expect(document.querySelector("#connect")?.textContent).toContain("closes registration");
    for (const link of document.querySelectorAll('a[href^="#"]')) {
      expect(document.querySelector(link.getAttribute("href") ?? "")).not.toBeNull();
    }
  });

  it("guides visitors through preparation and deployment without a public template", async () => {
    const document = await buildGuide("");
    expect(document.querySelector('.hero a[href="#setup"]')?.textContent).toBe("Set up Cloudflare");
    expect(document.querySelector("#setup")?.textContent).toContain("script/hosting.ts");
    expect(document.querySelector('#setup a[href="#cloudflare"]')).not.toBeNull();
    expect(document.querySelector('#cloudflare a[href="#connect"]')).not.toBeNull();
    expect(document.querySelector('a[href*="deploy.workers.cloudflare.com"]')).toBeNull();
    expect(document.body.textContent).not.toContain("Deploy to Cloudflare");
    expect(document.querySelector('a[href*="vercel.com/new/clone"]')).toBeNull();
    expect(document.body.textContent).not.toContain("Deploy to Vercel");
  });

  it.each(["https://github.com/example/uptodo-server", "https://gitlab.com/example/group/uptodo-server"])(
    "opens both deployment flows for %s", async template => {
      const document = await buildGuide(template);
      expectVercelButtons(document, template);
      const button = document.querySelector('#cloudflare a[href^="https://deploy.workers.cloudflare.com/"]');
      expect(button?.textContent).toBe("Deploy to Cloudflare");
      expect(button?.getAttribute("href")).toBe(`https://deploy.workers.cloudflare.com/?url=${encodeURIComponent(template)}`);
      expect(document.querySelector("script,form")).toBeNull();
    },
  );

  it.each([
    "https://github.com/Fntune/UpTodo.git/", "http://github.com/example/uptodo",
    "https://example.com/owner/repo", "https://github.com/example/uptodo?token=private",
    "https://user@github.com/example/uptodo",
  ])("rejects private or invalid template configuration %#", async template => {
    await expect(buildGuide(template)).rejects.toThrow("UPTODO_CLOUDFLARE_TEMPLATE_URL");
  });
});
