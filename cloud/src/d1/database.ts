import type { D1Database, R2Bucket } from "@cloudflare/workers-types/latest/index.js";
import type { Database, Statement } from "../db.js";

interface Bindings {
  DB: D1Database;
  SETUP: R2Bucket;
}

export function d1Database(bindings: Bindings): Database {
  // Cloudflare validates the module before the D1 binding is available.
  function database() {
    const db = bindings.DB;
    if (!db) throw new Error("Bind the D1 database as DB.");
    return db;
  }
  function prepare({ text, params = [] }: Statement) {
    const query = database().prepare(text);
    return params.length ? query.bind(...params) : query;
  }
  return {
    d1: true,
    get setupBucket() { return bindings.SETUP; },
    async query(text, params) {
      return (await prepare({ text, params }).all()).results;
    },
    async batch(statements) {
      if (!statements.length) return [];
      return (await database().batch<Record<string, unknown>>(statements.map(prepare))).map(result => result.results);
    },
    transaction() {
      throw new Error("D1 requires an atomic batch instead of an interactive transaction.");
    },
  };
}
