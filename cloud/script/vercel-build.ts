import { installationTarget, vercelMode } from "../src/hosting/vercel-install.js";
import { ensureVercelSetup } from "../src/hosting/vercel-setup.js";
import { initializeVercel, OccupiedDatabaseError } from "./vercel-migrate.js";

if (vercelMode(process.env) === "install") {
  const { db, origin, projectId, setupStore } = installationTarget(process.env);
  let failure = "UpTodo could not connect to PostgreSQL or apply the schema. Check DATABASE_URL and migration permissions. For a new installation, use an empty PostgreSQL 17 or 18 database.";
  try {
    await initializeVercel(db, projectId);
    failure = "UpTodo could not write the setup file. Check the private Vercel Blob connection and retry.";
    await ensureVercelSetup(db, origin, setupStore);
    console.log("UpTodo is ready. For a new account, open UPTODO-SETUP.txt in the private Blob store.");
  } catch (error) {
    // Driver and provider error messages can contain credentials or query values.
    console.error(error instanceof OccupiedDatabaseError ? error.message : failure);
    process.exitCode = 1;
  }
}
