import type { ConnectionGrant } from "../accounts.js";
import type { Connection } from "../db.js";

export async function session(db: Connection, digest: string) {
  const [row] = await db.query(`
    SELECT m.workspace,m.id AS membershipId,s.key=?1 AS nativeDevice
    FROM oauth_state s JOIN cloud_memberships m ON m.workspace=json_extract(s.value,'$.workspace')
    WHERE s.key IN (?1,?2) AND s.expires>unixepoch() AND m.revoked_at IS NULL
      AND json_extract(s.value,'$.membershipId')=m.id
  `, [`device:${digest}`, `web:${digest}`]);
  return row && { ...row, nativeDevice: row.nativeDevice === 1 };
}

const activeProject = `
  SELECT coalesce(g.epoch,1) FROM cloud_items i LEFT JOIN cloud_grants g ON i.workspace=g.workspace AND i.id=g.item_id
  WHERE i.workspace=m.workspace AND i.id=c.project_id AND i.kind='project' AND NOT i.deleted
    AND (g.state IS NULL OR g.state='active')
`;
const activeConnection = `
  FROM cloud_connections c JOIN cloud_memberships m ON m.id=c.membership_id
  WHERE c.id=?1 AND m.workspace=?2 AND c.project_id IS ?3
    AND m.revoked_at IS NULL AND c.expires>unixepoch() AND (c.project_id IS NULL OR c.project_epoch=(${activeProject}))
`;

export async function connectionActive(db: Connection, id: string, workspace: string,
  projectId: string | undefined, scope: "uptodo:read" | "uptodo:write"): Promise<boolean> {
  const rows = await db.query(`SELECT 1 ${activeConnection} AND ?4 IN (SELECT value FROM json_each(c.scopes))`,
    [id, workspace, projectId ?? null, scope]);
  return rows.length > 0;
}

export async function grantActive(db: Connection, grant: ConnectionGrant, renew: boolean): Promise<boolean> {
  const active = `SELECT c.id ${activeConnection}
    AND NOT EXISTS(SELECT value FROM json_each(?4) EXCEPT SELECT value FROM json_each(c.scopes))`;
  const sql = renew ? `UPDATE cloud_connections SET expires=unixepoch()+2592000,scopes=?4
    WHERE id IN (${active}) RETURNING id` : active;
  const rows = await db.query(sql, [grant.family, grant.workspace, grant.projectId ?? null, JSON.stringify(grant.scopes)]);
  return rows.length > 0;
}

export async function approveConnection(db: Connection, membershipId: string, clientName: string,
  grant: ConnectionGrant): Promise<boolean> {
  const created = await db.query(`
    WITH selected AS (
      SELECT m.id,c.project_id,(${activeProject}) AS epoch
      FROM cloud_memberships m CROSS JOIN (SELECT ?4 AS project_id) c
      WHERE m.id=?2 AND m.revoked_at IS NULL AND m.workspace=?6
    )
    INSERT INTO cloud_connections(id,membership_id,client_name,project_id,project_epoch,scopes,expires)
    SELECT ?1,id,?3,project_id,epoch,?5,unixepoch()+120
    FROM selected WHERE project_id IS NULL OR epoch IS NOT NULL
    RETURNING id
  `, [grant.family, membershipId, clientName, grant.projectId ?? null, JSON.stringify(grant.scopes), grant.workspace]);
  return created.length > 0;
}
