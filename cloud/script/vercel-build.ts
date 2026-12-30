import { installationTarget, vercelMode } from "../src/hosting/vercel-install.js";
import { ensureVercelSetup } from "../src/hosting/vercel-setup.js";
import { initializeVercel } from "./vercel-migrate.js";

if (vercelMode(process.env) === "install") {
  const { db, origin, projectId, setupStore } = installationTarget(process.env);
  let step = "connect to your new Neon database and apply the schema";
  try {
    await initializeVercel(db, projectId);
    step = "write the private setup file in Vercel Blob";
    await ensureVercelSetup(db, origin, setupStore);
    console.log("UpTodo is ready. For a new account, open UPTODO-SETUP.txt in the private Blob store.");
  } catch (error) {
    // Driver and provider error messages can contain credentials or query values.
    console.error("UpTodo could not " + step + ". Check the project connections and retry.",
      error instanceof Error ? error.name : "SetupError");
    process.exitCode = 1;
  }
}
