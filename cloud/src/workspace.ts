import { z } from "zod";
import { Fields, sourceIdentity } from "@uptodo/protocol";
import type { Connection } from "./db.js";
import { itemRead } from "./d1/item-write.js";
import { captureHash } from "./grants.js";

export type WorkspaceProtocol = 1 | 2;

export async function workspaceProtocol(db: Connection, workspace: string): Promise<WorkspaceProtocol> {
  const [row] = await itemRead(db, "SELECT 1 FROM cloud_workspaces WHERE workspace=$1", [workspace]);
  return row ? 2 : 1;
}

const adoptedRow = z.object({ id: z.string(), kind: z.string(), fields: Fields });

export async function upgradeWorkspace(tx: Connection, workspace: string, key: string): Promise<number> {
  await tx.query("INSERT INTO cloud_workspaces(workspace) VALUES($1) ON CONFLICT DO NOTHING", [workspace]);
  // A new cursor (not the legacy version) puts each adopted item after every feed position a device already holds.
  const adopted = z.array(adoptedRow).parse(await tx.query(`
    WITH legacy AS MATERIALIZED (
      SELECT i.id,i.version,i.fields FROM cloud_items i
      WHERE i.workspace=$1 AND NOT i.deleted
        AND NOT EXISTS (SELECT 1 FROM cloud_grants g WHERE g.workspace=i.workspace AND g.item_id=i.id)
        AND NOT EXISTS (SELECT 1 FROM cloud_capture_aliases a WHERE a.workspace=i.workspace AND a.id=i.id)
    ), revisions AS (
      INSERT INTO cloud_revisions(workspace,item_id,version,fields)
      SELECT $1,id,version,fields FROM legacy ON CONFLICT DO NOTHING
    ), bumped AS (
      UPDATE cloud_items i SET version=nextval('item_version'),updated_at=now() FROM legacy l
      WHERE i.workspace=$1 AND i.id=l.id RETURNING i.id,i.kind,i.fields,i.version
    ), granted AS (
      INSERT INTO cloud_grants(workspace,item_id,epoch,state,change_cursor)
      SELECT $1,id,1,'active',version FROM bumped
      RETURNING item_id,epoch,state,change_cursor
    ), feed AS (
      INSERT INTO cloud_shared_changes(workspace,cursor,item_id,epoch,state)
      SELECT $1,change_cursor,item_id,epoch,state FROM granted
    )
    SELECT id,kind,fields FROM bumped ORDER BY version
  `, [workspace]));
  const sources = adopted.flatMap(item => {
    const identity = item.kind === "resource" && item.fields.url ? sourceIdentity(item.fields.url) : undefined;
    return identity ? [{ hash: captureHash(key, workspace, "source:v2", identity), id: item.id }] : [];
  });
  if (sources.length) {
    await tx.query(`
      INSERT INTO cloud_capture_sources(workspace,identity_hash,item_id)
      SELECT $1,hash,id FROM unnest($2::text[],$3::text[]) AS source(hash,id)
      ON CONFLICT(workspace,identity_hash) DO NOTHING
    `, [workspace, sources.map(source => source.hash), sources.map(source => source.id)]);
  }
  return adopted.length;
}
