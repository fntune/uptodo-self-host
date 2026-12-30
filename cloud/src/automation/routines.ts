import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ID } from "@uptodo/protocol";
import type { Database } from "../db.js";
import { itemRead } from "../d1/item-write.js";
import { d1Json } from "../d1/items.js";
import type { XBookmarks } from "./x.js";
import { workspaceWriteLock } from "../items.js";
import { syncBookmarks, type ScanProgress } from "./bookmarks.js";

const routine = z.enum(["bookmark-digest", "kb-maintenance", "bookmark-reconcile"]);
type Routine = z.infer<typeof routine>;
const hours = { "bookmark-digest": 9, "kb-maintenance": 10, "bookmark-reconcile": 11 };
const ist = 330 * 60_000;
const day = 86_400_000;
const claimRow = z.object({ id: z.uuid(), window_start: z.coerce.date() });
const outputRow = z.object({
  id: z.uuid(), routine, scheduledDate: z.string(), windowStart: z.coerce.date(), windowEnd: z.coerce.date(),
  state: z.enum(["complete", "partial", "blocked"]),
  result: z.object({ reason: z.enum(["budget", "credentials", "rateLimit", "source", "busy"]).optional(),
    pages: z.number().int().nonnegative().optional() }).default({}),
  resources: z.array(z.object({ id: ID, title: z.string(), tags: z.array(z.string()).default([]) })),
});

export function dueRoutine(kind: Routine, now: Date) {
  const local = new Date(now.getTime() + ist);
  local.setUTCHours(hours[kind], 0, 0, 0);
  if (local.getTime() - ist > now.getTime()) local.setUTCDate(local.getUTCDate() - 1);
  while (kind === "kb-maintenance" && [0, 6].includes(local.getUTCDay()) ||
         kind === "bookmark-reconcile" && local.getUTCDay() !== 0) {
    local.setUTCDate(local.getUTCDate() - 1);
  }
  return { date: local.toISOString().slice(0, 10), time: new Date(local.getTime() - ist) };
}

export async function runRoutines(input: {
  db: Database;
  workspace: string;
  captureKey: string;
  x?: XBookmarks;
  now?: Date;
}): Promise<Routine[]> {
  const workspace = ID.parse(input.workspace);
  const completed: Routine[] = [];
  for (const kind of routine.options) {
    const now = input.now ?? new Date();
    const due = dueRoutine(kind, now);
    const lease = randomUUID();
    const params = [workspace, kind, due.date, randomUUID(), due.time.toISOString(),
      new Date(due.time.getTime() - day * (kind === "bookmark-reconcile" ? 7 : 1)).toISOString(), lease, now.toISOString()];
    const [, rows] = await input.db.batch([
      { text: workspaceWriteLock, params: [workspace] },
      { text: `INSERT INTO cloud_routine_runs
        (workspace,routine,scheduled_date,id,window_end,window_start,state,lease,expires_at)
        SELECT $1,$2,$3,$4,$5,COALESCE(
          (SELECT max(window_end) FROM cloud_routine_runs WHERE workspace=$1 AND routine=$2
            AND scheduled_date<$3 AND state IN ('complete','partial')), $6::timestamptz),
          'running',$7,$8::timestamptz+interval '15 minutes'
        WHERE NOT EXISTS (SELECT 1 FROM cloud_routine_runs WHERE workspace=$1 AND routine=$2
          AND state='running' AND expires_at>$8 AND scheduled_date<>$3)
        ON CONFLICT (workspace,routine,scheduled_date) DO UPDATE SET
          state='running',lease=EXCLUDED.lease,expires_at=EXCLUDED.expires_at
        WHERE (cloud_routine_runs.state IN ('running','blocked') OR
          (cloud_routine_runs.routine='bookmark-reconcile' AND cloud_routine_runs.state='partial'))
          AND cloud_routine_runs.expires_at<=$8
        RETURNING id,window_start`, params },
    ]);
    if (!rows?.[0]) continue;
    const claim = claimRow.parse(rows[0]);
    let status: ScanProgress = { state: "complete", pages: 0 };
    if (kind !== "kb-maintenance") {
      status = input.x
        ? await syncBookmarks({ db: input.db, x: input.x, workspace, captureKey: input.captureKey,
            kind: kind === "bookmark-digest" ? "daily" : "reconcile", period: due.date })
        : { state: "blocked", pages: 0, reason: "credentials" };
    }
    const finished = input.now ?? new Date();
    const predicate = kind === "bookmark-digest" ? `
      EXISTS (SELECT 1 FROM cloud_x_bookmarks b JOIN cloud_x_connections c USING (workspace,account_id)
        WHERE b.workspace=i.workspace AND b.item_id=i.id AND b.first_seen_at BETWEEN $4 AND $5)` : kind === "kb-maintenance" ? `
      i.kind='resource' AND i.updated_at BETWEEN $4 AND $5` : `false AND $4::timestamptz <= $5::timestamptz`;
    await input.db.batch([
      { text: workspaceWriteLock, params: [workspace] },
      { text: `UPDATE cloud_routine_runs SET state=$4,result=$5::jsonb,window_end=$6,completed_at=$6,
          expires_at=$6::timestamptz+CASE WHEN routine='bookmark-reconcile' AND $4='partial'
            THEN interval '1 hour' ELSE interval '10 minutes' END
        WHERE workspace=$1 AND id=$2 AND lease=$3 AND state='running' AND expires_at>$6`,
        params: [workspace, claim.id, lease, status.state, JSON.stringify(status), finished.toISOString()] },
      { text: `INSERT INTO cloud_routine_dependencies(workspace,run_id,item_id,epoch)
        SELECT i.workspace,$2,i.id,g.epoch FROM cloud_items i JOIN cloud_grants g
          ON g.workspace=i.workspace AND g.item_id=i.id AND g.state='active'
        WHERE i.workspace=$1 AND NOT i.deleted AND (${predicate})
          AND EXISTS (SELECT 1 FROM cloud_routine_runs WHERE workspace=$1 AND id=$2
            AND lease=$3 AND completed_at=$5)
        ORDER BY i.updated_at DESC LIMIT 100 ON CONFLICT DO NOTHING`,
        params: [workspace, claim.id, lease, claim.window_start.toISOString(), finished.toISOString()] },
    ]);
    completed.push(kind);
  }
  return completed;
}

export async function routineHistory(db: Database, workspace: string) {
  const resources = db.d1
    ? `json_group_array(json_object('id',i.id,'title',coalesce(i.fields->>'title','Saved link'),
        'tags',json(coalesce(i.fields->'tags','[]'))) ORDER BY i.id)`
    : `jsonb_agg(jsonb_build_object('id',i.id,'title',coalesce(i.fields->>'title','Saved link'),
        'tags',coalesce(i.fields->'tags','[]'::jsonb)) ORDER BY i.id)`;
  const rows = await itemRead(db, `SELECT r.id,r.routine,CAST(r.scheduled_date AS TEXT) AS "scheduledDate",
      r.window_start AS "windowStart",r.window_end AS "windowEnd",r.state,r.result,
      COALESCE((SELECT ${resources}
      FROM cloud_routine_dependencies d
      JOIN cloud_grants g ON g.workspace=d.workspace AND g.item_id=d.item_id AND g.epoch=d.epoch AND g.state='active'
      JOIN cloud_items i ON i.workspace=d.workspace AND i.id=d.item_id AND NOT i.deleted
      WHERE d.workspace=r.workspace AND d.run_id=r.id), '[]') AS resources
    FROM cloud_routine_runs r WHERE workspace=$1 AND state<>'running'
    ORDER BY scheduled_date DESC,routine LIMIT 30`, [ID.parse(workspace)]);
  return rows.map(row => {
    const run = outputRow.parse(db.d1 ? {
      ...row, resources: d1Json(row.resources), result: row.result === null ? undefined : d1Json(row.result),
      windowStart: z.number().parse(row.windowStart) * 1000, windowEnd: z.number().parse(row.windowEnd) * 1000,
    } : row);
    const themes = new Map<string, string[]>();
    if (run.routine === "kb-maintenance") for (const resource of run.resources) for (const tag of new Set(resource.tags)) {
      themes.set(tag, [...(themes.get(tag) ?? []), resource.id]);
    }
    return { ...run, suggestions: [...themes].filter(([, resourceIds]) => resourceIds.length > 1)
      .slice(0, 10).map(([theme, resourceIds]) => ({ theme, resourceIds })) };
  }).filter(run => run.resources.length || run.state !== "complete");
}
