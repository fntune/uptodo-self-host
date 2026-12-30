import { lookup } from "node:dns/promises";
import { request as http, type IncomingMessage } from "node:http";
import { request as https } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import type { LookupAddress } from "node:dns";

const maximumBytes = 1_000_000;
const maximumRedirects = 4;
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const nonPublicIPv4 = new BlockList();
const globalIPv6 = new BlockList();
const nonPublicIPv6 = new BlockList();

nonPublicIPv4.addSubnet("0.0.0.0", 8);
nonPublicIPv4.addSubnet("10.0.0.0", 8);
nonPublicIPv4.addSubnet("100.64.0.0", 10);
nonPublicIPv4.addSubnet("127.0.0.0", 8);
nonPublicIPv4.addSubnet("169.254.0.0", 16);
nonPublicIPv4.addSubnet("172.16.0.0", 12);
nonPublicIPv4.addSubnet("192.0.0.0", 24);
nonPublicIPv4.addSubnet("192.0.2.0", 24);
nonPublicIPv4.addSubnet("192.88.99.0", 24);
nonPublicIPv4.addSubnet("192.168.0.0", 16);
nonPublicIPv4.addSubnet("198.18.0.0", 15);
nonPublicIPv4.addSubnet("198.51.100.0", 24);
nonPublicIPv4.addSubnet("203.0.113.0", 24);
nonPublicIPv4.addSubnet("224.0.0.0", 3);
globalIPv6.addSubnet("2000::", 3, "ipv6");
nonPublicIPv6.addSubnet("2001::", 23, "ipv6");
nonPublicIPv6.addSubnet("2001:db8::", 32, "ipv6");
nonPublicIPv6.addSubnet("2002::", 16, "ipv6");
nonPublicIPv6.addSubnet("3fff::", 20, "ipv6");

export class SourceFetchError extends Error {
  constructor(readonly reason: "blockedAddress" | "invalidAddress" | "unreachable" | "oversized" | "unsupportedEncoding") {
    super(reason);
  }
}

interface PublicResponse {
  status: number;
  contentType: string;
  body: string;
  retryAfter?: string;
  finalUrl?: URL;
}
export type PublicFetcher = (url: URL, accept: string, signal?: AbortSignal) => Promise<PublicResponse>;
type Resolve = (hostname: string) => Promise<LookupAddress[]>;

export function isPublicAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4: return !nonPublicIPv4.check(address);
    case 6: return globalIPv6.check(address, "ipv6") && !nonPublicIPv6.check(address, "ipv6");
    default: return false;
  }
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new SourceFetchError("unreachable"));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    void promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export async function resolvePublicAddress(
  url: URL,
  signal: AbortSignal,
  resolve: Resolve = hostname => lookup(hostname, { all: true, order: "ipv4first" }),
): Promise<LookupAddress> {
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port) {
    throw new SourceFetchError("invalidAddress");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (!hostname) throw new SourceFetchError("invalidAddress");
  if (signal.aborted) throw new SourceFetchError("unreachable");
  const family = isIP(hostname);
  const addresses = family ? [{ address: hostname, family }] : await abortable(resolve(hostname), signal).catch(() => {
    throw new SourceFetchError("unreachable");
  });
  const [address] = addresses;
  if (!address) throw new SourceFetchError("unreachable");
  if (addresses.some(entry => isIP(entry.address) !== entry.family || !isPublicAddress(entry.address))) {
    throw new SourceFetchError("blockedAddress");
  }
  return address;
}

function requestPinned(url: URL, address: LookupAddress, accept: string, signal: AbortSignal): Promise<IncomingMessage> {
  const pinned: LookupFunction = (_hostname, options, callback) => {
    if (options.all) callback(null, [address]);
    else callback(null, address.address, address.family);
  };
  return new Promise((resolve, reject) => {
    const request = (url.protocol === "https:" ? https : http)(url, {
      agent: false,
      headers: { accept, "accept-encoding": "identity", "user-agent": "UpTodo/1.0" },
      lookup: pinned,
      maxHeaderSize: 16_384,
      signal,
    }, resolve);
    request.once("error", () => reject(new SourceFetchError("unreachable")));
    request.end();
  });
}

async function readBody(response: IncomingMessage): Promise<string> {
  const encoding = response.headers["content-encoding"];
  if (encoding && encoding !== "identity") throw new SourceFetchError("unsupportedEncoding");
  if (Number(response.headers["content-length"]) > maximumBytes) throw new SourceFetchError("oversized");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    if (!Buffer.isBuffer(chunk)) throw new SourceFetchError("unsupportedEncoding");
    size += chunk.length;
    if (size > maximumBytes) throw new SourceFetchError("oversized");
    chunks.push(chunk);
  }
  const charset = response.headers["content-type"]?.match(/;\s*charset\s*=\s*"?([\w-]+)/i)?.[1] ?? "utf-8";
  try {
    return new TextDecoder(charset).decode(Buffer.concat(chunks, size));
  } catch {
    throw new SourceFetchError("unsupportedEncoding");
  }
}

export const fetchPublic: PublicFetcher = async (initial, accept, externalSignal) => {
  const timeout = AbortSignal.timeout(12_000);
  const signal = externalSignal ? AbortSignal.any([externalSignal, timeout]) : timeout;
  let url = initial;
  for (let redirects = 0; redirects <= maximumRedirects; redirects++) {
    const address = await resolvePublicAddress(url, signal);
    const response = await requestPinned(url, address, accept, signal);
    try {
      const status = response.statusCode ?? 0;
      const location = response.headers.location;
      if (redirectStatuses.has(status) && location) {
        const next = URL.parse(location, url);
        if (!next || (url.protocol === "https:" && next.protocol !== "https:")) throw new SourceFetchError("invalidAddress");
        url = next;
        continue;
      }
      return {
        status,
        contentType: (response.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "",
        body: status >= 200 && status < 300 ? await readBody(response) : "",
        retryAfter: response.headers["retry-after"],
        finalUrl: url,
      };
    } finally {
      response.destroy();
    }
  }
  throw new SourceFetchError("invalidAddress");
};
