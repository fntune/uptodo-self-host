import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.doUnmock("node:child_process");
  vi.doUnmock("wrangler");
  vi.resetModules();
});

it.each([undefined, "custom-worker"])("keeps setup and redeployment on one Worker with override %s", async override => {
  const name = override ?? "server";
  const origin = `https://${name}.example.workers.dev`;
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "a".repeat(32));
  vi.stubEnv("CLOUDFLARE_API_TOKEN", "test-only");
  vi.stubEnv("WRANGLER_CI_OVERRIDE_NAME", override);
  vi.doMock("wrangler", () => ({
    unstable_readConfig: () => ({
      name: "server",
      d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-000000000001" }],
      r2_buckets: [{ binding: "SETUP", bucket_name: "setup" }, { binding: "MEDIA", bucket_name: "media" }],
    }),
  }));
  const commands: string[][] = [];
  vi.doMock("node:child_process", () => ({
    execFileSync: (program: string, args: string[]) => commands.push([program, ...args]),
  }));
  const request = vi.fn(async (url: string) => {
    if (url === origin + "/health") return Response.json({ status: "ok" });
    const path = new URL(url).pathname;
    if (path.endsWith("/workers/subdomain")) return Response.json({ success: true, errors: [], result: { subdomain: "example" } });
    if (path.endsWith(`/workers/scripts/${name}/secrets`)) {
      return Response.json({ success: true, errors: [], result: [{ name: "UPTODO_CAPTURE_V2_KEY" }] });
    }
    throw new Error("Unexpected deployment target");
  });
  vi.stubGlobal("fetch", request);

  await import("../script/deploy-d1.js");

  expect(commands.map(command => command.slice(0, 2))).toEqual([["wrangler", "d1"], ["wrangler", "deploy"]]);
  expect(commands[1]).toEqual(expect.arrayContaining(["--name", name, "UPTODO_ORIGIN:" + origin]));
  expect(commands[1]).not.toContain("--secrets-file");
  expect(request).toHaveBeenLastCalledWith(origin + "/health", expect.anything());
});
