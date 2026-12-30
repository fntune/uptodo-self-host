import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { D1Database, R2Bucket } from "@cloudflare/workers-types/latest/index.js";
import { getPlatformProxy, unstable_splitSqlQuery } from "wrangler";
import { d1Database } from "../src/d1/database.js";

export async function d1Fixture() {
  const { env, dispose } = await getPlatformProxy<{ DB: D1Database; SETUP: R2Bucket; MEDIA: R2Bucket }>({
    configPath: fileURLToPath(new URL("d1-fixture.json", import.meta.url)),
    persist: false,
  });
  const db = d1Database(env.DB, env.SETUP);
  try {
    const dir = new URL("../d1/", import.meta.url);
    const files = (await readdir(dir)).filter(name => name.endsWith(".sql")).sort();
    const migrations = await Promise.all(files.map(name => readFile(new URL(name, dir), "utf8")));
    for (const sql of migrations) {
      await db.batch(unstable_splitSqlQuery(sql).map(text => ({ text })));
    }
    return { db, dispose, media: env.MEDIA };
  } catch (error) {
    await dispose();
    throw error;
  }
}
