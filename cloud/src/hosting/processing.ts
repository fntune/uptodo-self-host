import { z } from "zod";
import { monthlyLimitMicros } from "../automation/budget.js";
import type { Connection } from "../db.js";

interface Provider {
  endpoint: string;
  model: string;
  revision?: string;
}

export function destination(action: "Search" | "Transcription", provider: Provider) {
  const url = new URL(provider.endpoint);
  if (url.protocol !== "https:" || url.search || url.hash || url.username || url.password) {
    throw new Error("Processing requires a valid HTTPS endpoint without credentials or query parameters.");
  }
  return [action, provider.model, provider.revision, url.href].filter(Boolean).join(" · ");
}

export function processingProviders(embedding?: Provider, transcription?: string) {
  return [...(embedding ? [destination("Search", embedding)] : []), ...(transcription ? [transcription] : [])];
}

export const decision = z.strictObject({ aiEnabled: z.boolean(), providers: z.array(z.string().max(8192)).max(2) });

export class Processing {
  constructor(private readonly db: Connection, private readonly providers: string[]) {}

  async get(workspace: string) {
    const [row] = this.db.d1
      ? await this.db.query("SELECT 1 FROM cloud_processing WHERE workspace=? AND providers=?", [workspace, JSON.stringify(this.providers)])
      : await this.db.query("SELECT 1 FROM cloud_processing WHERE workspace=$1 AND providers=$2::text[]", [workspace, this.providers]);
    return { providers: this.providers, aiEnabled: !!row && this.providers.length > 0, monthlyLimitMicros };
  }

  async set(workspace: string, input: z.infer<typeof decision>) {
    if (!input.aiEnabled) {
      await this.db.query(this.db.d1 ? "DELETE FROM cloud_processing WHERE workspace=?" : "DELETE FROM cloud_processing WHERE workspace=$1", [workspace]);
    } else {
      if (!input.providers.length || JSON.stringify(input.providers) !== JSON.stringify(this.providers)) return;
      if (this.db.d1) await this.db.query(`INSERT INTO cloud_processing(workspace,providers) VALUES(?,?)
        ON CONFLICT(workspace) DO UPDATE SET providers=excluded.providers,approved_at=unixepoch()
        WHERE cloud_processing.providers<>excluded.providers`, [workspace, JSON.stringify(this.providers)]);
      else await this.db.query(`INSERT INTO cloud_processing(workspace,providers) VALUES($1,$2)
        ON CONFLICT(workspace) DO UPDATE SET providers=excluded.providers,approved_at=now()
        WHERE cloud_processing.providers IS DISTINCT FROM excluded.providers`, [workspace, this.providers]);
    }
    return this.get(workspace);
  }
}
