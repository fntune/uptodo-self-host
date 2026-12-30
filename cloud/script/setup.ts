import { writeFile } from "node:fs/promises";
import { passwordHash, secret } from "../src/auth.js";

const origin = new URL(process.argv[2] ?? "http://localhost:3000").origin;
if (!origin.startsWith("https://") && !["localhost", "127.0.0.1"].includes(new URL(origin).hostname)) throw new Error("Use HTTPS for a remote server");
const password = secret();
await writeFile(new URL("../.env", import.meta.url), `UPTODO_ORIGIN=${origin}\nWEB_ORIGINS=${origin}\nPOSTGRES_PASSWORD=${secret()}\nOWNER_PASSWORD_HASH=${passwordHash(password)}\nCRON_SECRET=${secret()}\nTRUST_PROXY=0\n`, { mode: 0o600, flag: "wx" });
await writeFile(new URL("../access.local.txt", import.meta.url), `Server: ${origin}\nMCP: ${origin}/mcp\nOwner password: ${password}\n`, { mode: 0o600, flag: "wx" });
console.log("Created cloud/.env and cloud/access.local.txt. Keep both private. Run docker compose --env-file cloud/.env -f cloud/compose.yml up --build -d from the repository root.");
