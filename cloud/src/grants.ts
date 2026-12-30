import { createHmac } from "node:crypto";
import { z } from "zod";
import { GrantState } from "@uptodo/protocol";
import { allocateCursors, itemRead, itemWrite } from "./d1/item-write.js";
import type { Connection } from "./db.js";

const cursor = z.coerce.number().int().nonnegative();
export const Grant = z.object({
  epoch: cursor,
  state: GrantState,
  cursor,
  frozenVersion: cursor.nullable(),
  preservationId: z.uuid().nullable(),
});
export type Grant = z.infer<typeof Grant>;

export function captureHash(key: string, workspace: string, domain: string, value: unknown): string {
  return createHmac("sha256", key).update(JSON.stringify([domain, workspace, value])).digest("hex");
}

export async function nextCursor(tx: Connection): Promise<number> {
  if (tx.d1) return allocateCursors(tx);
  const [row] = await tx.query("SELECT nextval('item_version') AS cursor");
  return cursor.parse(row?.cursor);
}

export async function grantFor(tx: Connection, workspace: string, itemId: string): Promise<Grant | undefined> {
  const [row] = await itemRead(tx, `
    SELECT epoch,state,change_cursor AS cursor,frozen_version AS "frozenVersion",preservation_id AS "preservationId"
    FROM cloud_grants WHERE workspace=$1 AND item_id=$2
  `, [workspace, itemId]);
  return row ? Grant.parse(row) : undefined;
}

export async function recordGrant(tx: Connection, workspace: string, itemId: string, grant: Grant): Promise<void> {
  const upsert = `
    INSERT INTO cloud_grants(workspace,item_id,epoch,state,change_cursor,frozen_version,preservation_id)
    VALUES($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT(workspace,item_id) DO UPDATE SET epoch=excluded.epoch,state=excluded.state,
      change_cursor=excluded.change_cursor,frozen_version=excluded.frozen_version,preservation_id=excluded.preservation_id
  `;
  const params = [workspace, itemId, grant.epoch, grant.state, grant.cursor, grant.frozenVersion, grant.preservationId];
  if (tx.d1) {
    await itemWrite(tx, upsert, params);
    await itemWrite(tx, "INSERT INTO cloud_shared_changes(workspace,cursor,item_id,epoch,state) VALUES(?1,?2,?3,?4,?5)",
      [workspace, grant.cursor, itemId, grant.epoch, grant.state]);
    return;
  }
  await tx.query(`
    WITH changed AS (${upsert} RETURNING workspace,item_id,epoch,state,change_cursor)
    INSERT INTO cloud_shared_changes(workspace,cursor,item_id,epoch,state)
    SELECT workspace,change_cursor,item_id,epoch,state FROM changed
  `, params);
}

export async function enqueueSource(tx: Connection, workspace: string, itemId: string, epoch: number, url?: string): Promise<void> {
  if (!url) return;
  await itemWrite(tx, `
    INSERT INTO cloud_enrichment_jobs(workspace,item_id,epoch,source_url)
    VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING
  `, [workspace, itemId, epoch, url]);
}

export async function canonicalId(tx: Connection, workspace: string, itemId: string): Promise<string> {
  const [row] = await itemRead(tx, "SELECT item_id FROM cloud_capture_aliases WHERE workspace=$1 AND id=$2", [workspace, itemId]);
  return row ? z.string().parse(row.item_id) : itemId;
}
