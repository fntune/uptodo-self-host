import { z } from "zod";
import { CloudItem, type Mutation } from "./items.js";

export const SearchResult = CloudItem.extend({
  snippet: z.string().optional(),
  evidenceId: z.string().optional(),
  occurrenceId: z.uuid().optional(),
});
export type SearchResult = z.infer<typeof SearchResult>;

export interface Capabilities {
  location: "device" | "server";
  keywordSearch: boolean;
  semanticSearch: boolean;
  remoteMCP: boolean;
  sharedCommands?: boolean;
}
export interface LinkCapture {
  requestId: string;
  url: string;
  title: string;
  userNote: string;
}
export interface Repository {
  readonly capabilities: Capabilities;
  list(): Promise<CloudItem[]>;
  get(id: string): Promise<CloudItem | undefined>;
  put(id: string, mutation: Mutation): Promise<CloudItem>;
  captureLink(capture: LinkCapture): Promise<CloudItem>;
  search(query: string): Promise<SearchResult[]>;
  close(): Promise<void>;
}
