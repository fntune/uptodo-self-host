export function stagingWorker(origin: URL): boolean {
  return origin.protocol === "https:" && /^uptodo-staging\.[a-z0-9-]+\.workers\.dev$/.test(origin.host);
}
