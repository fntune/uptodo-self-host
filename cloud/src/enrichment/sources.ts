import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import { z } from "zod";
import type { Retrieval, SourceEvidence, SourceMetadata } from "./model.js";
import { fetchPublic, SourceFetchError, type PublicFetcher } from "./fetch.js";

const textLimit = 120_000;
const htmlTypes = new Set(["text/html", "application/xhtml+xml"]);
const previewHosts = new Set([
  "x.com", "www.x.com", "twitter.com", "www.twitter.com", "mobile.twitter.com",
  "youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be",
  "instagram.com", "www.instagram.com",
]);
const githubName = /^[a-z0-9_.-]+$/i;
const githubMetadata = z.object({
  title: z.string(),
  body: z.string().nullish(),
  user: z.object({ login: z.string() }).nullish(),
  created_at: z.string().optional(),
});
const githubRepo = z.object({ full_name: z.string(), description: z.string().nullish(), created_at: z.string().optional() });
const githubFile = z.object({ content: z.string(), encoding: z.literal("base64"), sha: z.string().optional() });

function clean(value: string | null | undefined, limit = 1000): string | undefined {
  return value?.replace(/\x00/g, "").trim().slice(0, limit).replace(/[\ud800-\udbff]$/u, "") || undefined;
}

function unavailable(adapter: string, reason: Extract<SourceEvidence["coverage"], { kind: "unavailable" }>["reason"]): Retrieval {
  return { kind: "finished", evidence: { adapter, body: "", metadata: {}, coverage: { kind: "unavailable", reason } } };
}

function finished(adapter: string, value: string | undefined, metadata: SourceMetadata, preview = false, location?: string): Retrieval {
  const body = clean(value, textLimit) ?? "";
  if (body) {
    return {
      kind: "finished",
      evidence: { adapter, body, metadata, coverage: { kind: "sourceText", truncated: (value?.length ?? 0) > textLimit, location } },
    };
  }
  if (!Object.values(metadata).some(Boolean)) return unavailable(adapter, "invalidSource");
  return { kind: "finished", evidence: { adapter, body: "", metadata, coverage: { kind: "metadata", reason: preview ? "previewOnly" : "noReadableText" } } };
}

export function readArticle(html: string, preview: boolean): Retrieval {
  const adapter = preview ? "public-preview:v1" : "article:v1";
  const { document } = parseHTML(html);
  const meta = (name: string) => document.querySelector(`meta[property="${name}"],meta[name="${name}"]`)?.getAttribute("content");
  const information: SourceMetadata = {
    title: clean(meta("og:title") ?? document.title),
    byline: clean(meta("author")),
    description: clean(meta("og:description") ?? meta("description"), 4000),
    siteName: clean(meta("og:site_name")),
    publishedAt: clean(meta("article:published_time"), 100),
  };
  if (preview) return finished(adapter, undefined, information, true);
  document.querySelectorAll("script,style,iframe,object,template,noscript").forEach(element => element.remove());
  document.querySelectorAll("p,li,blockquote,h1,h2,h3,h4,pre,br").forEach(element => {
    element.appendChild(document.createTextNode("\n"));
  });
  let article: ReturnType<Readability["parse"]>;
  try {
    article = new Readability(document, { charThreshold: 100, maxElemsToParse: 25_000, disableJSONLD: true }).parse();
  } catch {
    return finished(adapter, undefined, information);
  }
  return finished(adapter, article?.textContent ?? undefined, {
    title: clean(article?.title) ?? information.title,
    byline: clean(article?.byline) ?? information.byline,
    description: information.description ?? clean(article?.excerpt, 4000),
    siteName: information.siteName ?? clean(article?.siteName),
    publishedAt: information.publishedAt ?? clean(article?.publishedTime, 100),
  });
}

function responseFailure(adapter: string, response: Awaited<ReturnType<PublicFetcher>>): Retrieval | undefined {
  if (response.status >= 200 && response.status < 300) return;
  if (response.status === 429 || (response.status === 403 && response.retryAfter)) {
    const header = response.retryAfter?.trim();
    const delay = header && /^\d+$/.test(header) ? Number(header) :
      header ? Math.ceil((Date.parse(header) - Date.now()) / 1000) : 0;
    return { kind: "retry", reason: "rateLimited", delaySeconds: Number.isFinite(delay) ? Math.max(0, delay) : undefined };
  }
  if ([401, 403, 451].includes(response.status)) return unavailable(adapter, "accessRestricted");
  if ([404, 410].includes(response.status)) return unavailable(adapter, "missing");
  if (response.status >= 500 || [0, 408, 425].includes(response.status)) return { kind: "retry", reason: "unreachable" };
  return unavailable(adapter, "invalidSource");
}

function fromJson<T>(schema: z.ZodType<T>, body: string): T | undefined {
  try {
    const parsed = schema.safeParse(JSON.parse(body));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function lines(content: string, fragment: string): { body: string; location?: string } {
  const match = fragment.match(/^#L([1-9]\d{0,5})(?:-L([1-9]\d{0,5}))?$/);
  if (!match) return { body: content };
  const start = Number(match[1]);
  const end = Number(match[2] ?? match[1]);
  const rows = content.split(/\r?\n/);
  if (end < start || start > rows.length) return { body: "", location: fragment };
  return { body: rows.slice(start - 1, end).join("\n"), location: `#L${start}-L${Math.min(end, rows.length)}` };
}

async function github(url: URL, fetch: PublicFetcher, signal?: AbortSignal): Promise<Retrieval | undefined> {
  const [owner, repo, kind, ref, ...path] = url.pathname.split("/").filter(Boolean);
  if (!owner || !repo || !githubName.test(owner) || !githubName.test(repo) || [".", ".."].includes(owner) || [".", ".."].includes(repo)) return;
  const api = `https://api.github.com/repos/${owner}/${repo.replace(/\.git$/, "")}`;
  const adapter = "github-public:v1";
  const accept = "application/vnd.github+json";
  if ((kind === "issues" || kind === "pull") && ref && /^[1-9]\d{0,11}$/.test(ref) && path.length === 0) {
    const response = await fetch(new URL(`${api}/${kind === "pull" ? "pulls" : "issues"}/${ref}`), accept, signal);
    const failure = responseFailure(adapter, response);
    if (failure) return failure;
    const issue = fromJson(githubMetadata, response.body);
    if (!issue) return unavailable(adapter, "invalidSource");
    return finished(adapter, issue.body ?? undefined, {
      title: clean(issue.title), byline: clean(issue.user?.login), publishedAt: clean(issue.created_at, 100), siteName: "GitHub",
    });
  }
  if (kind === "blob" && ref && path.length > 0) {
    const fileUrl = new URL(`${api}/contents/${path.join("/")}`);
    fileUrl.searchParams.set("ref", decodeURIComponent(ref));
    const response = await fetch(fileUrl, accept, signal);
    if (response.status === 404) return undefined;
    const failure = responseFailure(adapter, response);
    if (failure) return failure;
    const file = fromJson(githubFile, response.body);
    if (!file) return unavailable(adapter, "unsupportedType");
    const content = Buffer.from(file.content, "base64").toString("utf8");
    if (content.includes("\x00")) return unavailable(adapter, "unsupportedType");
    const excerpt = lines(content, url.hash);
    return finished(adapter, excerpt.body, { title: clean(path.at(-1)), siteName: "GitHub" }, false, excerpt.location);
  }
  if (kind !== undefined) return undefined;
  const response = await fetch(new URL(api), accept, signal);
  const failure = responseFailure(adapter, response);
  if (failure) return failure;
  const repository = fromJson(githubRepo, response.body);
  if (!repository) return unavailable(adapter, "invalidSource");
  const readme = await fetch(new URL(`${api}/readme`), accept, signal);
  const document = readme.status === 200 ? fromJson(githubFile, readme.body) : undefined;
  return finished(adapter, document ? Buffer.from(document.content, "base64").toString("utf8") : undefined, {
    title: clean(repository.full_name), description: clean(repository.description, 4000),
    publishedAt: clean(repository.created_at, 100), siteName: "GitHub",
  });
}

export async function retrieveSource(raw: string, fetch: PublicFetcher = fetchPublic, externalSignal?: AbortSignal): Promise<Retrieval> {
  const adapter = "article:v1";
  const url = URL.parse(raw);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port) {
    return unavailable(adapter, "invalidAddress");
  }
  const deadline = AbortSignal.timeout(18_000);
  const signal = externalSignal ? AbortSignal.any([externalSignal, deadline]) : deadline;
  try {
    if (["github.com", "www.github.com"].includes(url.hostname)) {
      const found = await github(url, fetch, signal);
      if (found) return found;
    }
    const response = await fetch(url, "text/html,application/xhtml+xml,text/plain;q=0.8", signal);
    const failure = responseFailure(adapter, response);
    if (failure) return failure;
    const preview = previewHosts.has((response.finalUrl ?? url).hostname);
    if (htmlTypes.has(response.contentType)) return readArticle(response.body, preview);
    if (response.contentType === "text/plain" && !preview) {
      return finished("plain-text:v1", response.body, {});
    }
    return unavailable(adapter, "unsupportedType");
  } catch (error) {
    if (error instanceof SourceFetchError) {
      return error.reason === "unreachable" ? { kind: "retry", reason: error.reason } : unavailable(adapter, error.reason);
    }
    return signal.aborted ? { kind: "retry", reason: "unreachable" } : unavailable(adapter, "invalidSource");
  }
}
