import { Pool } from "pg";
import { neon } from "@neondatabase/serverless";
import { z } from "zod";
import type { D1Database, R2Bucket } from "@cloudflare/workers-types/latest/index.js";

type Rows = Record<string, unknown>[];
export interface Statement { text: string; params?: unknown[] }
export interface Connection {
  readonly d1?: D1Database;
  query(text: string, params?: unknown[]): Promise<Rows>;
}
export interface Database extends Connection {
  readonly setupBucket?: R2Bucket;
  batch(statements: Statement[]): Promise<Rows[]>;
  transaction<T>(operation: (connection: Connection) => Promise<T>): Promise<T>;
}

export function database(url: string, driver: "postgres" | "neon" = "postgres", requestScoped = false): Database {
  const createPool = () => new Pool({ connectionString: url, maxUses: requestScoped ? 1 : undefined, max: 5, idleTimeoutMillis: 10000, connectionTimeoutMillis: 10000, allowExitOnIdle: true });
  const shared = requestScoped ? undefined : createPool();
  const pool = () => shared ?? createPool();
  shared?.on("error", error => console.error("Postgres connection failed", error.name));
  const transaction: Database["transaction"] = async operation => {
    const client = await pool().connect();
    let failure: Error | undefined;
    try {
      await client.query("BEGIN");
      const result = await operation({
        query: async (text, params = []) => (await client.query<Record<string, unknown>>(text, params)).rows,
      });
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (rollback) {
        failure = rollback instanceof Error ? rollback : new Error("Postgres rollback failed");
      }
      throw error;
    } finally {
      client.release(failure);
    }
  };
  if (driver === "neon") {
    const sql = neon(url);
    return {
      query: (text, params = []) => sql.query(text, params),
      batch: statements => sql.transaction(statements.map(({ text, params }) => sql.query(text, params ?? []))),
      transaction,
    };
  }
  return {
    query: async (text, params = []) => (await pool().query<Record<string, unknown>>(text, params)).rows,
    transaction,
    batch: statements => transaction(async connection => {
      const results: Rows[] = [];
      for (const { text, params } of statements) {
        results.push(await connection.query(text, params));
      }
      return results;
    }),
  };
}
export class State {
  constructor(readonly db: Database) {}
  async get<T>(key: string, schema: z.ZodType<T>, consume = false): Promise<T | undefined> {
    if (this.db.d1) {
      const [row] = await this.db.query(consume
        ? "DELETE FROM oauth_state WHERE key=? AND expires>unixepoch() RETURNING value"
        : "SELECT value FROM oauth_state WHERE key=? AND expires>unixepoch()", [key]);
      return row ? schema.parse(JSON.parse(z.string().parse(row.value))) : undefined;
    }
    const rows = await this.db.query(consume
      ? "DELETE FROM oauth_state WHERE key=$1 AND expires>now() RETURNING value"
      : "SELECT value FROM oauth_state WHERE key=$1 AND expires>now()", [key]);
    return rows[0] ? schema.parse(rows[0].value) : undefined;
  }
  async put(key: string, value: unknown, seconds: number): Promise<void> {
    if (this.db.d1) {
      await this.db.query(`INSERT INTO oauth_state(key,value,expires) VALUES(?,?,unixepoch()+?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value,expires=excluded.expires`, [key, JSON.stringify(value), seconds]);
      return;
    }
    await this.db.query("INSERT INTO oauth_state(key,value,expires) VALUES($1,$2::jsonb,now()+$3*interval '1 second') ON CONFLICT(key) DO UPDATE SET value=excluded.value,expires=excluded.expires", [key, JSON.stringify(value), seconds]);
  }
}
