// pg also reads connection settings from the query. Keep the destination, credentials and TLS settings unambiguous.
const reservedParameters: readonly string[] = [
  "host", "hostaddr", "port", "user", "password", "db", "dbname", "database", "service", "connectionstring",
  "ssl", "sslmode", "sslcert", "sslkey", "sslrootcert", "uselibpqcompat",
];

function remoteHost(hostname: string): boolean {
  // The HTTP URL parser normalizes numeric IPv4 forms, escapes and host name case.
  const host = URL.parse("https://" + hostname)?.hostname.replace(/\.$/, "");
  return !!host && host !== "localhost" && !host.endsWith(".localhost") &&
    host !== "0.0.0.0" && !/^127\.\d+\.\d+\.\d+$/.test(host) && host !== "[::]" && host !== "[::1]" &&
    !/^\[::ffff:7f[0-9a-f]{2}:/.test(host);
}

export function isPostgresUrl(value: string, provider: "vercel" | "cloudflare"): boolean {
  // Check the original path before URL parsing can remove dot segments.
  if (!/^postgres(?:ql)?:\/\/[^/?#]+\/[^/?#]+(?:\?[^#]*)?$/i.test(value) || /\s/.test(value)) return false;
  const db = URL.parse(value);
  if (!db?.hostname || !db.username || !db.password || db.port === "0" || db.pathname === "/") return false;
  if (provider === "vercel" && !remoteHost(db.hostname)) return false;
  try {
    if (decodeURIComponent(value).includes("\0") || decodeURIComponent(db.pathname.slice(1)).includes("/")) return false;
  } catch (error) {
    if (error instanceof URIError) return false;
    throw error;
  }
  for (const key of db.searchParams.keys()) {
    if (key !== "sslmode" && reservedParameters.includes(key.toLowerCase())) return false;
  }
  const modes = db.searchParams.getAll("sslmode");
  return modes.length === 1 && ["require", "verify-ca", "verify-full"].includes(modes[0]);
}
