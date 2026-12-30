// The hosting guide and the published README must launch the same installers.
export function deploymentLinks(template = "https://github.com/fntune/uptodo-self-host") {
  const repo = template.replace(/(?:\.git)?\/?$/i, "");
  const github = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/i;
  const gitlab = /^https:\/\/gitlab\.com\/(?:[\w.-]+\/)+[\w.-]+$/i;
  if ((!github.test(repo) && !gitlab.test(repo)) || URL.parse(repo)?.href !== repo ||
      repo.toLowerCase() === "https://github.com/fntune/uptodo") {
    throw new Error("UPTODO_CLOUDFLARE_TEMPLATE_URL must point to a public HTTPS GitHub or GitLab repository.");
  }
  const cloudflare = new URL("https://deploy.workers.cloudflare.com/");
  cloudflare.searchParams.set("url", repo);

  const vercel = new URL("https://vercel.com/new/clone");
  vercel.searchParams.set("repository-url", repo);
  const blob = { type: "blob", access: "private" };
  const neon = new URL(vercel);
  neon.searchParams.set("stores", JSON.stringify([
    { type: "integration", integrationSlug: "neon", productSlug: "neon", protocol: "storage", allowConnectExistingProduct: false },
    blob,
  ]));

  const postgres = new URL(vercel);
  postgres.searchParams.set("stores", JSON.stringify([blob]));
  postgres.searchParams.set("env", "DATABASE_URL");
  postgres.searchParams.set("envDescription", "Enter the TLS connection URL for an empty PostgreSQL 17 or 18 database dedicated to UpTodo.");
  postgres.searchParams.set("envLink", "https://uptodo.ai/hosting#postgres");
  return { repo, cloudflare, neon, postgres };
}
