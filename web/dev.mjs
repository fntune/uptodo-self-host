import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve, extname } from "node:path";
import { execFileSync } from "node:child_process";

execFileSync("pnpm", ["build"], { stdio: "inherit" });
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json" };
const root = resolve("../public");
const pages = new Map([
  ["/", "/index.html"], ["/app", "/app.html"],
  ["/privacy", "/privacy.html"], ["/support", "/support.html"],
]);
createServer(async (req, res) => {
  const path = new URL(req.url, "http://localhost").pathname;
  const file = resolve(root, `.${pages.get(path) ?? path}`);
  if (!file.startsWith(root + "/")) { res.writeHead(403).end(); return; }
  try {
    const content = await readFile(file);
    res.writeHead(200, { "Content-Type": types[extname(file)] ?? "application/octet-stream", "Cache-Control": "no-store" }).end(content);
  }
  catch { res.writeHead(404).end("Not found"); }
}).listen(4173, "127.0.0.1", () => console.log("UpTodo web: http://127.0.0.1:4173/app"));
