import { z } from "zod";
import type { Database } from "../db.js";

export async function connections(db: Database, membershipId: string) {
  const rows = await db.query(`
    SELECT id,client_name AS clientName,project_id AS projectId,scopes,
      strftime('%Y-%m-%dT%H:%M:%SZ',created_at,'unixepoch') AS createdAt,
      strftime('%Y-%m-%dT%H:%M:%SZ',expires,'unixepoch') AS expires
    FROM cloud_connections WHERE membership_id=?1 AND expires>unixepoch() ORDER BY expires DESC
  `, [membershipId]);
  return rows.map(row => ({ ...row, scopes: z.array(z.string()).parse(JSON.parse(z.string().parse(row.scopes))) }));
}

export async function incrementLimits(db: Database, prefix: string, windows: number[]) {
  const hits = await db.batch(windows.map(seconds => ({
    text: `INSERT INTO rate_limits(key,count,expires) VALUES(?1,1,unixepoch()+?2)
      ON CONFLICT(key) DO UPDATE SET
        count=CASE WHEN expires<=unixepoch() THEN 1 ELSE count+1 END,
        expires=CASE WHEN expires<=unixepoch() THEN excluded.expires ELSE expires END
      RETURNING ?2 AS seconds,count,expires-unixepoch() AS reset`,
    params: [prefix + seconds, seconds],
  })));
  return hits.flat();
}
