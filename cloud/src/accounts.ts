import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Connection, Database } from "./db.js";
import * as d1 from "./d1/accounts.js";
import { checkSetup, claimSetup } from "./d1/setup.js";
import { checkVercelSetup, claimVercelSetup, type SetupStore } from "./hosting/vercel-setup.js";
import { ID } from "./items.js";

export const Credentials = z.object({
  workspace: ID,
  password: z.string().min(1).max(512),
  username: z.string().trim().regex(/^[a-zA-Z0-9._-]{3,64}$/).toLowerCase().optional(),
});
export const SignIn = Credentials.extend({
  action: z.enum(["login", "signup", "enroll"]).default("login"),
  registrationKey: z.string().min(1).max(512).optional(),
}).strict();
const Session = z.object({ workspace: ID, membershipId: z.uuid(), nativeDevice: z.boolean() });
interface Membership { workspace: string; membershipId: string }
const Account = z.object({ id: z.uuid(), password_hash: z.string().regex(/^scrypt:16384:8:5:[a-f0-9]{32}:[a-f0-9]{64}$/) });
const Member = z.object({ id: z.uuid() });
const accountSettings = { N: 16384, r: 8, p: 5 } as const;
const ownerSettings = { N: 16384, r: 8, p: 1 } as const;

function derive(password: string, salt: string, legacy = false): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, legacy ? 64 : 32, legacy ? ownerSettings : accountSettings,
      (error, digest) => error ? reject(error) : resolve(digest));
  });
}
function matchesKey(key: string, expected: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(key), digest(expected));
}
async function verifyOwner(password: string, encoded: string): Promise<boolean> {
  if (!/^[a-f0-9]{32}:[a-f0-9]{128}$/.test(encoded)) return false;
  const [salt, digest] = encoded.split(":");
  return timingSafeEqual(await derive(password, salt, true), Buffer.from(digest, "hex"));
}

export class EnrollmentConflict extends Error {}
async function enroll(tx: Connection, accountId: string, workspace: string): Promise<Membership> {
  const membershipId = randomUUID();
  const [created] = await tx.query(`
    INSERT INTO cloud_memberships(id,workspace,account_id) VALUES(${tx.d1 ? "?1,?2,?3" : "$1,$2,$3"})
    ON CONFLICT(workspace) DO NOTHING RETURNING id
  `, [membershipId, workspace, accountId]);
  if (!created) throw new EnrollmentConflict("Workspace unavailable");
  return { membershipId, workspace };
}

export class Accounts {
  constructor(private readonly db: Database, private readonly ownerHash: string | undefined,
    private readonly registrationKey?: string, private readonly setupStore?: SetupStore) {
    if (db.d1 && ownerHash !== undefined) throw new Error("D1 requires account authentication.");
    if (setupStore && (db.d1 || ownerHash !== undefined || registrationKey !== undefined)) {
      throw new Error("Vercel setup requires PostgreSQL account authentication with a one-time invitation.");
    }
  }

  async signIn({ username, workspace, password, action, registrationKey }: z.infer<typeof SignIn>, purpose: "session" | "consent" = "session"): Promise<Membership | undefined> {
    if (this.ownerHash !== undefined) {
      if (username || action !== "login" || registrationKey || !await verifyOwner(password, this.ownerHash)) return;
      if (purpose === "session") await this.db.query("INSERT INTO cloud_memberships(id,workspace) VALUES($1,$2) ON CONFLICT(workspace) DO NOTHING", [randomUUID(), workspace]);
      return this.member(workspace, null);
    }
    if (!username || password.length < 15) return;
    if (action === "signup") {
      if (this.db.d1) {
        if (!registrationKey || !await checkSetup(this.db, registrationKey)) return;
      } else if (this.setupStore) {
        if (!registrationKey || !await checkVercelSetup(this.db, registrationKey, this.setupStore)) return;
      } else if (this.registrationKey !== undefined && (!registrationKey || !matchesKey(registrationKey, this.registrationKey))) return;
      const id = randomUUID(), salt = randomBytes(16).toString("hex");
      const digest = await derive(password, salt);
      const passwordHash = `scrypt:16384:8:5:${salt}:${digest.toString("hex")}`;
      if (this.db.d1 && registrationKey) {
        const membershipId = randomUUID();
        const created = await claimSetup(this.db, {
          accountId: id, username, passwordHash, membershipId, workspace, key: registrationKey,
        });
        return created ? { workspace, membershipId } : undefined;
      }
      const register = async (tx: Connection) => {
        const [created] = await tx.query(`
          INSERT INTO cloud_accounts(id,username,password_hash) VALUES($1,$2,$3)
          ON CONFLICT(username) DO NOTHING RETURNING id
        `, [id, username, passwordHash]);
        if (!created) throw new EnrollmentConflict("Username unavailable");
        return enroll(tx, id, workspace);
      };
      if (this.setupStore && registrationKey) return claimVercelSetup(this.db, registrationKey, this.setupStore, register);
      return this.db.transaction(register);
    }
    const [row] = await this.db.query(`SELECT id,password_hash FROM cloud_accounts WHERE username=${this.db.d1 ? "?1" : "$1"}`, [username]);
    const account = row ? Account.parse(row) : undefined;
    const [, , , , salt, expected] = account?.password_hash.split(":") ?? [];
    const digest = await derive(password, salt ?? randomBytes(16).toString("hex"));
    if (!account || !timingSafeEqual(digest, Buffer.from(expected, "hex"))) return;
    if (action === "enroll") return enroll(this.db, account.id, workspace);
    return this.member(workspace, account.id);
  }

  private async member(workspace: string, accountId: string | null): Promise<Membership | undefined> {
    const [member] = await this.db.query(this.db.d1
      ? "SELECT id FROM cloud_memberships WHERE account_id=?1 AND workspace=?2 AND revoked_at IS NULL"
      : "SELECT id FROM cloud_memberships WHERE account_id IS NOT DISTINCT FROM $1 AND workspace=$2 AND revoked_at IS NULL", [accountId, workspace]);
    return member ? { membershipId: Member.parse(member).id, workspace } : undefined;
  }

  async session(digest: string): Promise<z.infer<typeof Session> | undefined> {
    if (this.db.d1) {
      const row = await d1.session(this.db, digest);
      return row ? Session.parse(row) : undefined;
    }
    // Only legacy owner sessions predate membership IDs.
    const [row] = await this.db.query(`
      SELECT m.workspace,m.id AS "membershipId",s.key=$1 AS "nativeDevice"
      FROM oauth_state s JOIN cloud_memberships m ON m.workspace=s.value->>'workspace'
      WHERE s.key IN ($1,$2) AND s.expires>now() AND m.revoked_at IS NULL
        AND (m.account_id IS NULL)=$3
        AND (s.value->>'membershipId'=m.id::text OR ($3 AND NOT (s.value ? 'membershipId')))
    `, [`device:${digest}`, `web:${digest}`, this.ownerHash !== undefined]);
    return row ? Session.parse(row) : undefined;
  }
}

const activeProjectEpoch = `
  SELECT coalesce(g.epoch,1) FROM cloud_items i LEFT JOIN cloud_grants g ON i.workspace=g.workspace AND i.id=g.item_id
  WHERE i.workspace=m.workspace AND i.id=c.project_id AND i.kind='project' AND NOT i.deleted
    AND (g.state IS NULL OR g.state='active')
`;
const activeConnection = `
  FROM cloud_connections c JOIN cloud_memberships m ON m.id=c.membership_id
  WHERE c.id=$1 AND m.workspace=$2 AND c.project_id IS NOT DISTINCT FROM $3::text
    AND m.revoked_at IS NULL AND c.expires>now() AND (c.project_id IS NULL OR c.project_epoch=(${activeProjectEpoch}))
`;

export async function connectionActive(db: Connection, connectionId: string, workspace: string,
  projectId: string | undefined, scope: "uptodo:read" | "uptodo:write"): Promise<boolean> {
  if (db.d1) return d1.connectionActive(db, connectionId, workspace, projectId, scope);
  const rows = await db.query(`SELECT 1 ${activeConnection} AND $4=ANY(c.scopes)`, [connectionId, workspace, projectId ?? null, scope]);
  return rows.length > 0;
}

export interface ConnectionGrant {
  family: string;
  workspace: string;
  scopes: string[];
  projectId?: string;
}

export async function grantActive(db: Connection, grant: ConnectionGrant, owner: boolean, renew = false): Promise<boolean> {
  if (db.d1) return !owner && d1.grantActive(db, grant, renew);
  const active = `SELECT c.id ${activeConnection} AND (m.account_id IS NULL)=$4 AND c.scopes @> $5::text[]`;
  const sql = renew ? `UPDATE cloud_connections SET expires=now()+interval '30 days', scopes=$5
    WHERE id IN (${active}) RETURNING id` : active;
  const rows = await db.query(sql, [grant.family, grant.workspace, grant.projectId ?? null, owner, grant.scopes]);
  return rows.length > 0;
}

export async function approveConnection(db: Connection, membershipId: string, clientName: string,
  grant: ConnectionGrant): Promise<boolean> {
  if (db.d1) return d1.approveConnection(db, membershipId, clientName, grant);
  const created = await db.query(`
    WITH selected AS (
      SELECT m.id,c.project_id,(${activeProjectEpoch}) AS epoch
      FROM cloud_memberships m CROSS JOIN (SELECT $4::text AS project_id) c
      WHERE m.id=$2 AND m.revoked_at IS NULL AND m.workspace=$6
    )
    INSERT INTO cloud_connections(id,membership_id,client_name,project_id,project_epoch,scopes,expires)
    SELECT $1,id,$3,project_id,epoch,$5,now()+interval '120 seconds'
    FROM selected WHERE project_id IS NULL OR epoch IS NOT NULL
    RETURNING id
  `, [grant.family, membershipId, clientName, grant.projectId ?? null, grant.scopes, grant.workspace]);
  return created.length > 0;
}
