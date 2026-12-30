import { sourceIdentity } from "@uptodo/protocol";
import { z } from "zod";
import type { Database } from "../db.js";
import { captureHash } from "../grants.js";
import { allocateCursors, d1WorkspaceWrite, itemWrite } from "./item-write.js";

const legacy = `FROM cloud_items i WHERE i.workspace=?1 AND NOT i.deleted
  AND NOT EXISTS (SELECT 1 FROM cloud_grants g WHERE g.workspace=i.workspace AND g.item_id=i.id)
  AND NOT EXISTS (SELECT 1 FROM cloud_capture_aliases a WHERE a.workspace=i.workspace AND a.id=i.id)`;

export async function upgradeD1Workspace(db: Database, workspace: string, key: string): Promise<number> {
  return d1WorkspaceWrite(db, workspace, async tx => {
    await itemWrite(tx, "INSERT INTO cloud_workspaces(workspace) VALUES(?1) ON CONFLICT DO NOTHING", [workspace]);
    const [row] = await tx.query(`SELECT count(*) AS total ${legacy}`, [workspace]);
    const count = z.number().int().nonnegative().parse(row?.total);
    if (!count) return 0;
    const resources = z.array(z.object({ id: z.string(), url: z.string() })).parse(await tx.query(`
      SELECT id,fields->>'url' AS url ${legacy} AND kind='resource' AND fields->>'url' IS NOT NULL ORDER BY version`, [workspace]));
    const sources = resources.flatMap(({ id, url }) => {
      const identity = sourceIdentity(url);
      return identity ? [{ hash: captureHash(key, workspace, "source:v2", identity), id }] : [];
    });
    // Allocate a contiguous range above every cursor a legacy device can hold.
    const base = allocateCursors(tx, count) - count;
    await itemWrite(tx, `INSERT INTO cloud_revisions(workspace,item_id,version,fields)
      SELECT workspace,id,version,fields ${legacy} ON CONFLICT DO NOTHING`, [workspace]);
    await itemWrite(tx, `WITH adopted AS MATERIALIZED (
        SELECT id,?2+row_number() OVER (ORDER BY version) AS cursor ${legacy}
      ) UPDATE cloud_items SET version=adopted.cursor,updated_at=unixepoch()
      FROM adopted WHERE cloud_items.workspace=?1 AND cloud_items.id=adopted.id`, [workspace, base]);
    await itemWrite(tx, `INSERT INTO cloud_grants(workspace,item_id,epoch,state,change_cursor)
      SELECT workspace,id,1,'active',version FROM cloud_items WHERE workspace=?1 AND version>?2`, [workspace, base]);
    await itemWrite(tx, `INSERT INTO cloud_shared_changes(workspace,cursor,item_id,epoch,state)
      SELECT workspace,change_cursor,item_id,epoch,state FROM cloud_grants WHERE workspace=?1 AND change_cursor>?2`, [workspace, base]);
    for (let start = 0; start < sources.length; start += 5000) {
      await itemWrite(tx, `INSERT INTO cloud_capture_sources(workspace,identity_hash,item_id)
        SELECT ?1,value->>'hash',value->>'id' FROM json_each(?2) WHERE true ON CONFLICT DO NOTHING`,
      [workspace, JSON.stringify(sources.slice(start, start + 5000))]);
    }
    return count;
  });
}
