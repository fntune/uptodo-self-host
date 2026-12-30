import { Client } from "pg";
import { schemaScripts } from "../src/migrations.js";
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
try {
  await db.query("BEGIN");
  for (const script of await schemaScripts(process.argv.includes("--semantic"))) await db.query(script);
  await db.query("COMMIT");
} finally {
  await db.end();
}
console.log("UpTodo Cloud schema is ready");
