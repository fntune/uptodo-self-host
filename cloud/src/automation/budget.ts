import { z } from "zod";
import { ID } from "@uptodo/protocol";
import type { Database } from "../db.js";

export const monthlyLimitMicros = 50_000_000;
const currency = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const label = z.string().min(1).max(128);
const base = z.strictObject({ workspace: ID, attemptId: z.uuid() });
const reservation = base.extend({
  provider: label,
  priceVersion: label,
  maximumMicros: currency.positive(),
  priceValidUntil: z.date(),
});
const resolution = base.extend({ providerOperationId: z.string().min(1).max(256).optional() });
const settlement = resolution.extend({
  chargedMicros: currency,
  basis: z.enum(["provider", "upperBound"]).default("provider"),
});
const lock = "SELECT pg_advisory_xact_lock(hashtextextended($1, 450288))";
const monthAt = "date_trunc('month', $2::timestamptz AT TIME ZONE 'Asia/Kolkata')::date";
const monthStart = `(${monthAt}::timestamp AT TIME ZONE 'Asia/Kolkata')`;
const monthlyTotals = (start: string, workspace: string) => `
  SELECT COALESCE(sum(charged_micros) FILTER (WHERE state='settled' AND charged_at>=${start}),0) AS "settledMicros",
         COALESCE(sum(maximum_micros) FILTER (WHERE state='reserved'),0) AS "reservedMicros",
         COALESCE(sum(maximum_micros) FILTER (WHERE state='unresolved'),0) AS "unresolvedMicros"
  FROM cloud_spend_attempts WHERE workspace=${workspace}`;
const totals = monthlyTotals(monthStart, "$1");
// Shift to India Standard Time before selecting the first day of the month.
const d1Totals = monthlyTotals("unixepoch(?2,'unixepoch','+330 minutes','start of month','-330 minutes')", "?1");
const balanceRow = z.object({
  settledMicros: z.coerce.number(),
  reservedMicros: z.coerce.number(),
  unresolvedMicros: z.coerce.number(),
});

export class SpendLedger {
  constructor(readonly db: Database, private readonly clock: () => Date = () => new Date()) {}

  async reserve(input: z.input<typeof reservation>): Promise<boolean> {
    const request = reservation.parse(input);
    const now = this.clock();
    if (request.priceValidUntil <= now || request.maximumMicros > monthlyLimitMicros) return false;
    const [, admitted] = await this.db.batch([
      { text: lock, params: [request.workspace] },
      {
        text: `WITH exposure AS (${totals})
          INSERT INTO cloud_spend_attempts
            (workspace,attempt_id,provider,price_version,price_valid_until,maximum_micros,reserved_month,reserved_at,state)
          SELECT $1,$3,$4,$5,$6,$7::integer,${monthAt},$2,'reserved'
          FROM exposure WHERE "settledMicros"+"reservedMicros"+"unresolvedMicros"+$7::integer <= $8::bigint
            AND $6::timestamptz>statement_timestamp()
          ON CONFLICT (workspace,attempt_id) DO NOTHING RETURNING attempt_id`,
        params: [request.workspace, now.toISOString(), request.attemptId, request.provider, request.priceVersion,
          request.priceValidUntil.toISOString(), request.maximumMicros, monthlyLimitMicros],
      },
    ]);
    return Boolean(admitted?.length);
  }

  async settle(input: z.input<typeof settlement>): Promise<void> {
    const request = settlement.parse(input);
    const [, settled] = await this.db.batch([
      { text: lock, params: [request.workspace] },
      {
        text: `UPDATE cloud_spend_attempts
          SET state='settled', charged_micros=$3::bigint, charged_at=COALESCE(charged_at,$4::timestamptz),
              provider_operation_id=COALESCE(provider_operation_id,$5::text), basis=$6::text
          WHERE workspace=$1 AND attempt_id=$2
            AND (provider_operation_id IS NULL OR $5::text IS NULL OR provider_operation_id=$5::text)
            AND (state<>'settled' OR (charged_micros=$3::bigint AND basis=$6::text) OR (basis='upperBound' AND $6::text='provider'))
          RETURNING attempt_id`,
        params: [request.workspace, request.attemptId, request.chargedMicros, this.clock().toISOString(),
          request.providerOperationId ?? null, request.basis],
      },
    ]);
    if (!settled?.length) throw new Error("Spend attempt is missing or already reconciled with different usage");
  }

  async unresolved(input: z.input<typeof resolution>): Promise<void> {
    const request = resolution.parse(input);
    const [, unresolved] = await this.db.batch([
      { text: lock, params: [request.workspace] },
      {
        text: `UPDATE cloud_spend_attempts SET state='unresolved', provider_operation_id=COALESCE(provider_operation_id,$3::text)
          WHERE workspace=$1 AND attempt_id=$2 AND state<>'settled'
            AND (provider_operation_id IS NULL OR $3::text IS NULL OR provider_operation_id=$3::text)
          RETURNING attempt_id`,
        params: [request.workspace, request.attemptId, request.providerOperationId ?? null],
      },
    ]);
    if (!unresolved?.length) throw new Error("Spend attempt is missing or already reconciled");
  }

  async balance(workspace: string) {
    const now = this.clock();
    const [result] = await this.db.query(this.db.d1 ? d1Totals : totals,
      [ID.parse(workspace), this.db.d1 ? Math.floor(now.getTime() / 1000) : now.toISOString()]);
    const balance = balanceRow.parse(result);
    return { ...balance, availableMicros: Math.max(0,
      monthlyLimitMicros - balance.settledMicros - balance.reservedMicros - balance.unresolvedMicros) };
  }

  async outstanding(workspace: string) {
    const rows = await this.db.query(`SELECT attempt_id AS "attemptId", provider, price_version AS "priceVersion",
      maximum_micros AS "maximumMicros", provider_operation_id AS "providerOperationId",
      reserved_at AS "reservedAt", state, basis FROM cloud_spend_attempts
      WHERE workspace=$1 AND (state<>'settled' OR (basis='upperBound' AND charged_at>=${monthStart}))
      ORDER BY (state='settled'),reserved_at LIMIT 200`, [ID.parse(workspace), this.clock().toISOString()]);
    return z.array(z.object({
      attemptId: z.uuid(), provider: label, priceVersion: label, maximumMicros: currency,
      providerOperationId: z.string().nullable(), reservedAt: z.coerce.date(),
      state: z.enum(["reserved", "unresolved", "settled"]), basis: z.literal("upperBound").nullable(),
    })).parse(rows);
  }
}
