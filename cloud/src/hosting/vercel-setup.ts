import { z } from "zod";
import { hash, secret } from "../credentials.js";
import type { Connection, Database } from "../db.js";
import { setupInstructions } from "../setup-instructions.js";

export interface SetupStore {
  head(): Promise<string | undefined>;
  put(contents: string, previous: string | undefined): Promise<string | undefined>;
  remove(): Promise<void>;
}

const installation = z.object({ captureV2Key: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });
const invitation = z.object({
  digest: z.string().nullable(),
  etag: z.string().nullable(),
  current: z.boolean(),
  claimed: z.boolean(),
  purged: z.boolean(),
  has_account: z.boolean(),
});

export async function readVercel(db: Connection, projectId: string) {
  const [row] = await db.query(`
    SELECT capture_key AS "captureV2Key" FROM cloud_vercel_installation WHERE id=1 AND project_id=$1`, [projectId]);
  if (!row) throw new Error("Restore the original database for this Vercel project.");
  return installation.parse(row);
}

async function purge(db: Database, store: SetupStore) {
  await store.remove();
  await db.query("UPDATE cloud_vercel_installation SET purged_at=now() WHERE id=1 AND claimed_at IS NOT NULL AND purged_at IS NULL");
}

export async function ensureVercelSetup(db: Database, origin: string, store: SetupStore): Promise<void> {
  const [row] = await db.query(`
    SELECT digest,etag,expires>now() AS current,claimed_at IS NOT NULL AS claimed,
      purged_at IS NOT NULL AS purged,EXISTS(SELECT 1 FROM cloud_accounts) AS has_account
    FROM cloud_vercel_installation WHERE id=1`);
  const state = invitation.parse(row);
  if (state.claimed) {
    if (!state.purged) await purge(db, store);
    return;
  }
  if (state.has_account) throw new Error("Setup is inconsistent with the existing account.");
  if (state.current && !state.etag) return;
  const previous = await store.head();
  if (state.current && previous === state.etag) return;

  // Reserve the file for one minute. Only the writer that records its ETag can activate the key.
  const token = secret();
  const digest = hash(token);
  const [reserved] = await db.query(`
    UPDATE cloud_vercel_installation SET digest=$1,etag=NULL,expires=now()+interval '1 minute'
    WHERE id=1 AND digest IS NOT DISTINCT FROM $2 AND etag IS NOT DISTINCT FROM $3
      AND claimed_at IS NULL AND NOT EXISTS(SELECT 1 FROM cloud_accounts)
    RETURNING id`, [digest, state.digest, state.etag]);
  if (!reserved) return;
  const etag = await store.put(setupInstructions(token, origin), previous);
  if (!etag) throw new Error("Setup file changed. Open /health again in one minute.");
  const [ready] = await db.query(`
    UPDATE cloud_vercel_installation SET etag=$1,expires=now()+interval '24 hours'
    WHERE id=1 AND digest=$2 AND claimed_at IS NULL AND expires>now() RETURNING id`, [etag, digest]);
  if (!ready) throw new Error("Setup expired. Open /health to retry.");
}

const available = `id=1 AND digest=$1 AND etag IS NOT NULL AND expires>now()
  AND claimed_at IS NULL AND NOT EXISTS(SELECT 1 FROM cloud_accounts)`;

export async function checkVercelSetup(db: Database, key: string, store: SetupStore): Promise<boolean> {
  const [row] = await db.query(`SELECT etag FROM cloud_vercel_installation WHERE ${available}`, [hash(key)]);
  return !!row && await store.head() === row.etag;
}

export async function claimVercelSetup<T extends object>(db: Database, key: string, store: SetupStore,
  register: (tx: Connection) => Promise<T>): Promise<T | undefined> {
  const member = await db.transaction(async tx => {
    const [claimed] = await tx.query(`
      UPDATE cloud_vercel_installation SET digest=NULL,etag=NULL,expires='epoch',claimed_at=now()
      WHERE ${available} RETURNING id`, [hash(key)]);
    if (!claimed) return;
    return register(tx);
  });
  if (!member) return;
  try {
    await purge(db, store);
  } catch {
    // Registration is closed. A health check retries removal of the private file.
    console.warn("UpTodo setup file cleanup is pending.");
  }
  return member;
}
