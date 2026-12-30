import { resolve } from "node:path";
import { existsSync } from "node:fs";
import express from "express";

export function website(
  app: express.Express,
  directory = existsSync(resolve("public/app.html")) ? resolve("public") : resolve("../public"),
): express.Express {
  const pages = ["privacy", "support", "hosting"];
  const documents = new Set(["", "/app", ...pages.map(page => `/${page}`)]);
  app.use((req, res, next) => {
    if (documents.has(req.path.replace(/\/$/, "")) || /\.(?:html|js|css|svg|webmanifest)$/.test(req.path)) res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https: http://localhost:* http://127.0.0.1:*; frame-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'");
    res.set({ "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" }); next();
  });
  app.get("/", (req, res) => res.sendFile(req.hostname.startsWith("app.") ? "app.html" : "index.html", { root: directory, maxAge: 0 }));
  app.get("/app", (_req, res) => res.sendFile("app.html", { root: directory, maxAge: 0 }));
  for (const page of pages) {
    app.get(`/${page}`, (_req, res) => res.sendFile(`${page}.html`, { root: directory, maxAge: 0 }));
  }
  app.use(express.static(directory, { index: false, maxAge: 0 }));
  return app;
}
