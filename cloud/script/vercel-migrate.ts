import { z } from "zod";
import { secret } from "../src/credentials.js";
import type { Database } from "../src/db.js";
import { readVercel } from "../src/hosting/vercel-setup.js";
import { schemaScripts } from "../src/migrations.js";

export class OccupiedDatabaseError extends Error {
  constructor() {
    super("Use an empty PostgreSQL database for a new Vercel installation. No tables were changed.");
  }
}

export async function initializeVercel(db: Database, projectId: string): Promise<void> {
  if (!projectId.trim()) throw new Error("A Vercel project ID is required.");
  const scripts = await schemaScripts();
  await db.transaction(async tx => {
    // Concurrent production builds must agree on the installation before applying any migrations.
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('uptodo:vercel:migrate', 0))");
    const [row] = await tx.query(`
      SELECT to_regclass('cloud_vercel_installation') IS NOT NULL AS installed,
        EXISTS (
          SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
          -- The Marketplace can provision Neon Auth before the first application build.
          WHERE n.nspname !~ '^pg_' AND n.nspname NOT IN ('information_schema','neon_auth')
            AND c.relkind IN ('r','p','f','v','m','S')
            AND NOT EXISTS (
              SELECT 1 FROM pg_depend d WHERE d.classid='pg_class'::regclass AND d.objid=c.oid AND d.deptype='e'
            )
        ) AS occupied`);
    const state = z.object({ installed: z.boolean(), occupied: z.boolean() }).parse(row);
    if (state.installed) {
      await readVercel(tx, projectId);
    } else {
      if (state.occupied) throw new OccupiedDatabaseError();
      await tx.query(`
        CREATE TABLE cloud_vercel_installation (
          id smallint PRIMARY KEY CHECK (id=1),
          project_id text NOT NULL,
          capture_key text NOT NULL CHECK (capture_key ~ '^[A-Za-z0-9_-]{43}$'),
          digest text,
          etag text,
          expires timestamptz NOT NULL DEFAULT 'epoch',
          claimed_at timestamptz,
          purged_at timestamptz
        )`);
      await tx.query("INSERT INTO cloud_vercel_installation(id,project_id,capture_key) VALUES(1,$1,$2)",
        [projectId, secret()]);
    }
    // The pg driver runs an unparameterized script as one simple query. Its results are unused.
    for (const script of scripts) await tx.query(script);
  });
}
