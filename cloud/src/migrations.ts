import { readFile } from "node:fs/promises";

const sources = ["schema.sql", "enrichment/schema.sql", "automation/schema.sql", "hosting/schema.sql"];

export async function schemaScripts(semantic = false): Promise<string[]> {
  const scripts = semantic ? [...sources, "semantic/schema.sql"] : sources;
  return Promise.all(scripts.map(name => readFile(new URL(name, import.meta.url), "utf8")));
}
