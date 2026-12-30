import { z } from "zod";

export const ID = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/);
export const Link = z.string().max(8192).refine(value => !value || /^https?:\/\//i.test(value));
export const Kind = z.enum(["note", "resource", "task", "project", "relation", "card"]);
export const Fields = z.object({
  title: z.string().max(1000).optional(), body: z.string().max(1_000_000).optional(),
  url: Link.optional(),
  tags: z.array(z.string().max(100)).max(100).optional(), category: z.string().max(200).optional(),
  project: z.string().max(128).optional(), sourceId: z.string().max(128).optional(), targetId: z.string().max(128).optional(),
  type: z.string().max(100).optional(), status: z.enum(["next", "scheduled", "later", "done"]).optional(),
  priority: z.number().int().min(0).max(3).optional(), estimate: z.number().int().min(0).max(10080).optional(),
  due: z.number().nonnegative().optional(), scheduledStart: z.number().nonnegative().optional(), scheduledEnd: z.number().nonnegative().optional(),
  inbox: z.boolean().optional(), archived: z.boolean().optional(), starred: z.boolean().optional(),
  prompt: z.string().max(50000).optional(), answer: z.string().max(100000).optional(),
}).strict();
export const CloudItem = z.object({ id: ID, kind: Kind, fields: Fields, version: z.coerce.number().int().nonnegative(), deleted: z.boolean() });
export type CloudItem = z.infer<typeof CloudItem>;
export const Mutation = z.object({ kind: Kind, fields: Fields, expectedVersion: z.number().int().nonnegative(), deleted: z.boolean().default(false), republish: z.boolean().optional() });
export type Mutation = z.infer<typeof Mutation>;
