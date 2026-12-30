import { z } from "zod";
import { CloudItem, Fields, ID, Kind } from "./items.js";

const uuid = z.uuid().transform(value => value.toLowerCase());
const revision = z.number().int().nonnegative();
const cursor = z.coerce.number().int().nonnegative();
function safeText(value: unknown): boolean {
  return typeof value !== "string" || !/[\u0000\ud800-\udfff]/u.test(value);
}

const safeFields = Fields.refine(
  fields => Object.values(fields).every(value => Array.isArray(value) ? value.every(safeText) : safeText(value)),
  "Fields contain an unsupported character",
);
const command = {
  version: z.literal(2),
  commandId: uuid,
  itemId: ID,
  grantEpoch: revision,
  baseVersion: revision,
};

export const SharedCommand = z.discriminatedUnion("op", [
  z.strictObject({
    ...command,
    op: z.literal("edit"),
    patch: safeFields.refine(fields => Object.keys(fields).length > 0, "Edit has no fields"),
    baseValues: z.partialRecord(Fields.keyof(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string()), z.null()])).optional(),
    rootIntentId: uuid.optional(),
    replacesCommandId: uuid.optional(),
    recoversCommandId: uuid.optional(),
  }).refine(value => !!value.rootIntentId === !!value.replacesCommandId &&
    value.commandId !== value.replacesCommandId && value.commandId !== value.rootIntentId &&
    value.commandId !== value.recoversCommandId && !(value.recoversCommandId && value.rootIntentId),
  "Supply a distinct command and either a replacement or a recovery"),
  z.strictObject({ ...command, op: z.literal("share"), kind: Kind, fields: safeFields }),
  z.strictObject({ ...command, op: z.literal("beginPrivate") }),
  z.strictObject({ ...command, op: z.literal("finalizePrivate"), preservationId: uuid, attachmentIds: z.array(uuid).max(10000).optional() }),
  z.strictObject({ ...command, op: z.literal("delete") }),
]);
export type SharedCommand = z.infer<typeof SharedCommand>;

export const GrantState = z.enum(["active", "revoking", "revoked", "deleted"]);
export type GrantState = z.infer<typeof GrantState>;

export const SharedReceipt = z.strictObject({
  commandId: uuid,
  itemId: ID,
  status: z.enum(["accepted", "conflict", "grantRevoked"]),
  grantEpoch: revision,
  version: revision,
  state: GrantState,
  safeRebase: z.boolean().optional(),
  replacementId: uuid.optional(),
  mediaErasurePending: z.boolean().optional(),
});
export type SharedReceipt = z.infer<typeof SharedReceipt>;

const change = { cursor, itemId: ID, grantEpoch: cursor, version: cursor };
export const SharedChange = z.discriminatedUnion("state", [
  z.strictObject({ ...change, state: z.literal("active"), snapshot: CloudItem.extend({ deleted: z.literal(false) }) }),
  z.strictObject({ ...change, state: z.enum(["revoking", "revoked", "deleted"]) }),
]);
export type SharedChange = z.infer<typeof SharedChange>;
