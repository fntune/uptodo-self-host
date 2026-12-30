import { build } from "esbuild";
import { mkdir, cp, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { deploymentLinks } from "./deploy.mjs";

function hostingGuide(source, template) {
  if (template === "") return source
    .replace("<!-- Cloudflare template -->",
      "<p>Use a copy of the Cloudflare D1 template or follow the <a href=\"#setup\">PostgreSQL instructions</a>.</p>")
    .replace("<!-- Vercel template -->",
      '<p>Follow the <a href="#setup">terminal instructions</a> to use a copy of the Vercel template.</p>')
    .replace("<!-- PostgreSQL template -->", "");
  const { repo, cloudflare, neon, postgres } = deploymentLinks(template);
  const button = (url, label, primary = true) =>
    `<a class="button${primary ? " primary" : ""}" href="${url.href.replaceAll("&", "&amp;")}" rel="noreferrer">${label}</a>`;
  const cloudflareButton = button(cloudflare, "Deploy to Cloudflare");
  const vercelButton = button(neon, "Deploy to Vercel");
  return source
    .replace('<a class="button primary" href="#setup">Set up Cloudflare</a>',
      `${cloudflareButton}<a href="#cloudflare">Cloudflare steps</a>`)
    .replace('<a class="button" href="#vercel">Vercel setup</a>',
      `${vercelButton}<a href="#vercel">Vercel database options</a>`)
    .replace("<!-- Cloudflare template -->",
      `${cloudflareButton}<p>Use the <a href="${repo}" rel="noreferrer">public server template</a> for a new installation.</p>`)
    .replace("<!-- Vercel template -->", vercelButton)
    .replace("<!-- PostgreSQL template -->", button(postgres, "Use my PostgreSQL", false));
}

const { values: { output } } = parseArgs({ options: { output: { type: "string", default: "../public" } } });
const guide = hostingGuide(await readFile("public/hosting.html", "utf8"), process.env.UPTODO_CLOUDFLARE_TEMPLATE_URL);
await mkdir(`${output}/assets`, { recursive: true });
await cp("public", output, { recursive: true });
await writeFile(`${output}/hosting.html`, guide);
// Static hosts resolve directory indexes without a rewrite configuration.
await Promise.all(["privacy", "support", "hosting"].map(async page => {
  await mkdir(`${output}/${page}`, { recursive: true });
  await cp(`${output}/${page}.html`, `${output}/${page}/index.html`);
}));
await build({ entryPoints: ["src/index.tsx"], bundle: true, minify: true, format: "esm", target: ["safari18", "chrome120"], outfile: `${output}/assets/app.js`, define: { "process.env.NODE_ENV": '"production"' } });
await mkdir(`${output}/editor`, { recursive: true });
await build({ entryPoints: ["../editor/src/index.ts"], bundle: true, minify: true, target: "safari18", outfile: `${output}/editor/editor.js` });
await Promise.all(["index.html", "editor.css"].map(file => cp(`../editor/src/${file}`, `${output}/editor/${file}`)));
const hash = createHash("sha256");
for (const file of ["assets/app.js", "assets/app.css", "editor/editor.js", "editor/editor.css", "icon.svg", "manifest.webmanifest", "app.html"]) hash.update(await readFile(`${output}/${file}`));
await writeFile(`${output}/sw.js`, (await readFile("public/sw.js", "utf8")).replace("__BUILD__", hash.digest("hex").slice(0, 16)));

await mkdir(`${output}/licenses/rune-icons`, { recursive: true });
await Promise.all(["LICENSE", "NOTICE"].map(name => cp(`../icons/${name}`, `${output}/licenses/rune-icons/${name}.txt`)));
