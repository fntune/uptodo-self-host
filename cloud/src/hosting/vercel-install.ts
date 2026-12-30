import { BlobNotFoundError, BlobPreconditionFailedError, del, head, put } from "@vercel/blob";
import { z } from "zod";
import { database } from "../db.js";
import type { SetupStore } from "./vercel-setup.js";

const setupFile = "UPTODO-SETUP.txt";
const installation = z.object({
  VERCEL_ENV: z.literal("production"),
  VERCEL_PROJECT_ID: z.string().regex(/^prj_[a-zA-Z0-9_-]+$/),
  VERCEL_PROJECT_PRODUCTION_URL: z.string().regex(/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/, hostname: /\.neon\.tech$/ }),
  BLOB_STORE_ID: z.string().regex(/^store_[a-zA-Z0-9_-]+$/),
});

export function vercelMode(env: NodeJS.ProcessEnv) {
  // An incomplete manual configuration must never turn into a new installation.
  if (env.VERCEL !== "1" || [
    "UPTODO_ORIGIN", "UPTODO_AUTH_MODE", "OWNER_PASSWORD_HASH", "UPTODO_CAPTURE_V2_KEY", "UPTODO_REGISTRATION_KEY", "CRON_SECRET",
  ].some(key => env[key] !== undefined)) return "manual";
  return env.VERCEL_ENV === "preview" || env.VERCEL_ENV === "development" ? "preview" : "install";
}

export function installationTarget(env: NodeJS.ProcessEnv) {
  const result = installation.safeParse(env);
  if (!result.success) {
    const fields = result.error.issues.map(issue => issue.path.join(".")).join(", ");
    throw new Error("Check the production project, Neon and private Blob connections. Missing or invalid settings include " + fields);
  }
  const settings = result.data;
  const url = new URL(settings.DATABASE_URL);
  if (!url.password) throw new Error("Select the standard Neon database credentials so the production build can run migrations.");
  if (!["require", "verify-ca", "verify-full"].includes(url.searchParams.get("sslmode") ?? "")) {
    throw new Error("The Neon connection must require TLS.");
  }
  return {
    projectId: settings.VERCEL_PROJECT_ID,
    origin: "https://" + settings.VERCEL_PROJECT_PRODUCTION_URL,
    db: database(settings.DATABASE_URL),
    setupStore: invitationFile(settings.BLOB_STORE_ID),
  };
}

// The SDK reads the current Vercel project identity for each operation.
function invitationFile(storeId: string): SetupStore {
  return {
    async head() {
      try {
        return (await head(setupFile, { storeId })).etag;
      } catch (error) {
        if (error instanceof BlobNotFoundError) return;
        throw error;
      }
    },
    async put(contents, previous) {
      try {
        const result = await put(setupFile, contents, {
          storeId, access: "private", contentType: "text/plain; charset=utf-8", addRandomSuffix: false,
          ...(previous ? { ifMatch: previous } : { allowOverwrite: false }),
        });
        return result.etag;
      } catch (error) {
        if (error instanceof BlobPreconditionFailedError) return;
        throw error;
      }
    },
    async remove() { await del(setupFile, { storeId }); },
  };
}
