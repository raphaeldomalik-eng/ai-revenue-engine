import { listedDomainLabels } from "../public-suffix.ts";
import { lookup, Resolver } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import type { ResolveHost } from "./types.ts";

const PRIVATE_IPV4 = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as Array<[string, number]>) PRIVATE_IPV4.addSubnet(address, prefix, "ipv4");

const PRIVATE_IPV6 = new BlockList();
for (const [address, prefix] of [
  ["::", 128], ["::1", 128], ["100::", 64], ["2001:2::", 48], ["2001:db8::", 32],
  ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
] as Array<[string, number]>) PRIVATE_IPV6.addSubnet(address, prefix, "ipv6");

function hostOf(url: URL): string {
  return url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

function embeddedIpv4(address: string): string | null {
  const value = address.toLowerCase();
  const dotted = value.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return dotted[1]!;
  const hex = value.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (!hex) return null;
  const high = Number.parseInt(hex[1]!, 16);
  const low = Number.parseInt(hex[2]!, 16);
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

export class NetworkRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NetworkRefusal";
  }
}

export class UnsupportedContent extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedContent";
  }
}

export class DiscoveryTimeout extends Error {
  constructor() {
    super("Discovery request timed out.");
    this.name = "DiscoveryTimeout";
  }
}

// Certificate trust failures never become valid by retrying and TLS verification is never relaxed.
const CERTIFICATE_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_DECRYPT_CERT_SIGNATURE", "CERT_SIGNATURE_FAILURE", "CERT_UNTRUSTED", "CERT_REJECTED",
  "CERT_REVOKED", "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "INVALID_CA", "HOSTNAME_MISMATCH", "ERR_TLS_CERT_ALTNAME_INVALID",
]);
const CERTIFICATE_MESSAGE = /self[- ]signed certificate|unable to (?:get|verify) (?:local )?(?:issuer|the first|leaf)|certificate has expired|certificate is not yet valid|certificate (?:revoked|untrusted|rejected)|does not match certificate/i;
// Transport failures where a later attempt can plausibly succeed: resolver busy/temporary, timeout, reset, TLS handshake alert.
const TRANSIENT_CODES = new Set(["EBUSY", "EAI_AGAIN", "ETIMEDOUT", "ECONNRESET", "ECONNABORTED", "EPIPE", "EPROTO"]);

/** CERTIFICATE is terminal; TRANSIENT may be retried within the crawl budget; OTHER keeps the existing retryable result without in-crawl retry. */
export function classifyTransportFailure(error: unknown): "CERTIFICATE" | "TRANSIENT" | "OTHER" {
  if (!(error instanceof Error)) return "OTHER";
  const raw = (error as Error & { code?: unknown }).code;
  const code = typeof raw === "string" ? raw : "";
  if (CERTIFICATE_CODES.has(code) || CERTIFICATE_MESSAGE.test(error.message)) return "CERTIFICATE";
  if (error instanceof DiscoveryTimeout || TRANSIENT_CODES.has(code)) return "TRANSIENT";
  return "OTHER";
}

export function isPublicNetworkAddress(address: string): boolean {
  const mapped = embeddedIpv4(address);
  if (mapped) return isPublicNetworkAddress(mapped);
  const family = isIP(address);
  if (family === 4) return !PRIVATE_IPV4.check(address, "ipv4");
  if (family === 6) return !PRIVATE_IPV6.check(address, "ipv6");
  return false;
}

function numericHost(hostname: string): boolean {
  return /^(?:\d+$|0x[0-9a-f]+$|\d+(?:\.\d+){1,3})$/i.test(hostname) && isIP(hostname) === 0;
}

export function isPublicHttpsUrl(value: string | null | undefined): boolean {
  return isPublicWebUrl(value, false);
}

/** Same public-host checks as HTTPS. Insecure HTTP is accepted only when a caller is observing an upgrade. */
export function isPublicWebUrl(value: string | null | undefined, allowInsecureHttp = false): boolean {
  if (!value) return false;
  try {
    const url = new URL(value);
    const hostname = hostOf(url);
    const https = url.protocol === "https:";
    const http = allowInsecureHttp && url.protocol === "http:";
    if (
      (!https && !http) || url.username || url.password || !hostname || hostname === "localhost"
      || hostname.endsWith(".localhost") || hostname.endsWith(".local") || hostname.endsWith(".internal")
      || hostname.endsWith(".onion") || numericHost(hostname)
    ) return false;
    return isIP(hostname) === 0 || isPublicNetworkAddress(hostname);
  } catch {
    return false;
  }
}

/** Quote and backslash artefacts come from script-escaped markup, not from a navigable href. */
export function isArtefactHref(value: string): boolean {
  return /["'\\]/.test(value) || /%(?:22|27|5c)/i.test(value);
}

export function canonicalHttpsUrl(value: string, base?: string): string | null {
  try {
    if (isArtefactHref(value)) return null;
    const url = base ? new URL(value, base) : new URL(value);
    url.hash = "";
    if (isArtefactHref(url.pathname) || isArtefactHref(url.href)) return null;
    return isPublicHttpsUrl(url.toString()) ? url.toString() : null;
  } catch {
    return null;
  }
}

const SECOND_LEVEL = new Set(["co", "org", "ac", "gov", "ltd", "plc", "net", "me", "com", "sch", "nhs", "police", "mod"]);
/** Registered domain without a public-suffix dependency: example.co.uk, example.london, example.com. */
export function registeredDomain(hostname: string) {
  const labels = hostname.toLowerCase().replace(/\.$/, "").split(".");
  const n = listedDomainLabels(labels) ?? (labels.length >= 3 && labels.at(-1)!.length === 2 && SECOND_LEVEL.has(labels.at(-2)!) ? 3 : 2);
  return labels.slice(-n).join(".");
}
export type DnsConfirmer = (hostname: string) => Promise<boolean>;
const NXDOMAIN_RESOLVERS = [["1.1.1.1"], ["8.8.8.8"]];
/**
 * True only when two independent public resolvers both answer that the host AND its registered domain do
 * not exist. Any other answer (timeout, SERVFAIL, refused, a record) leaves the original error unchanged.
 */
export const confirmNxdomain: DnsConfirmer = async (hostname) => {
  const domain = registeredDomain(hostname);
  const absent = async (servers: string[]) => {
    const resolver = new Resolver({ timeout: 3000, tries: 1 });
    resolver.setServers(servers);
    const missing = (p: Promise<unknown>) => p.then(() => false, (e: any) => e?.code === "ENOTFOUND");
    const [host, apex] = await Promise.all([missing(resolver.resolve4(hostname)), missing(resolver.resolveNs(domain))]);
    return host && apex;
  };
  try {
    return (await Promise.all(NXDOMAIN_RESOLVERS.map(absent))).every(Boolean);
  } catch {
    return false;
  }
};
export class DnsNxdomainError extends Error {
  readonly code = "DNS_NXDOMAIN";
  readonly hostname: string;
  constructor(hostname: string) {
    super(`The domain ${registeredDomain(hostname)} does not exist (confirmed by two public resolvers).`);
    this.hostname = hostname;
  }
}
export function resolveHostWithConfirmation(confirm: DnsConfirmer = confirmNxdomain, resolve = (h: string) => lookup(h, { all: true, verbatim: true })): ResolveHost {
  return async (hostname) => {
    const family = isIP(hostname);
    if (family) return [{ address: hostname, family }];
    try {
      return (await resolve(hostname)).map((item) => ({ address: item.address, family: item.family }));
    } catch (error: any) {
      // A local resolver can report a missing domain as a temporary failure; confirm before concluding either way.
      if (["ENOTFOUND", "EAI_AGAIN", "EAI_NONAME", "ENODATA"].includes(error?.code) && (await confirm(hostname))) throw new DnsNxdomainError(hostname);
      throw error;
    }
  };
}
export const defaultResolveHost: ResolveHost = resolveHostWithConfirmation();

export async function resolvePublicNetworkAddresses(
  value: string,
  resolveHost: ResolveHost = defaultResolveHost,
  options?: { allowInsecureHttp?: boolean },
) {
  const allowed = options?.allowInsecureHttp ? isPublicWebUrl(value, true) : isPublicHttpsUrl(value);
  if (!allowed) throw new NetworkRefusal(options?.allowInsecureHttp ? "Refused a non-public web URL." : "Refused a non-public HTTPS URL.");
  const addresses = await resolveHost(hostOf(new URL(value)));
  if (!addresses.length || addresses.some((item) => !isPublicNetworkAddress(item.address))) {
    throw new NetworkRefusal("Refused a hostname resolving to a private or reserved network address.");
  }
  return addresses;
}

export async function assertPublicNetworkTarget(value: string, resolveHost: ResolveHost = defaultResolveHost): Promise<void> {
  await resolvePublicNetworkAddresses(value, resolveHost);
}

function pinLookup(addresses: Array<{ address: string; family: number }>): LookupFunction {
  const primary = addresses[0];
  return ((_: string, options: any, callback?: any) => {
    const cb = typeof options === "function" ? options : callback;
    if (typeof cb !== "function" || !primary) return;
    if (options && typeof options === "object" && options.all) cb(null, addresses);
    else cb(null, primary.address, primary.family);
  }) as LookupFunction;
}

export async function fetchPinned(args: {
  url: string;
  resolveHost: ResolveHost;
  userAgent: string;
  accept: string;
  maxBytes: number;
  timeoutMs: number;
  headers?: Record<string, string>;
  refuseContentType?: (contentType: string | null) => string | null;
  /** Observe an authorised HTTP URL while checking it is still a public address. Crawl targets stay HTTPS. */
  allowInsecureHttp?: boolean;
  /** Keep the status when Content-Length exceeds maxBytes, without buffering the body. */
  statusOnOversize?: boolean;
  /** Return observed terminal headers without consuming an irrelevant or broken error body. */
  skipBodyStatuses?: readonly number[];
}): Promise<Response> {
  const addresses = await resolvePublicNetworkAddresses(args.url, args.resolveHost, { allowInsecureHttp: args.allowInsecureHttp });
  const url = new URL(args.url);
  const transport = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const request = transport.request({
      protocol: url.protocol,
      hostname: hostOf(url),
      servername: isIP(hostOf(url)) ? undefined : hostOf(url),
      port: url.port || (url.protocol === "http:" ? 80 : 443),
      path: `${url.pathname}${url.search}`,
      method: "GET",
      headers: { ...args.headers, Host: url.host, "User-Agent": args.userAgent, Accept: args.accept, "Accept-Encoding": "identity" },
      family: addresses[0]?.family,
      lookup: pinLookup(addresses),
    }, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let settled = false;
      const status = response.statusCode ?? 0;
      if (args.skipBodyStatuses?.includes(status)) {
        const headers = new Headers();
        for (const [key, value] of Object.entries(response.headers)) if (value) headers.set(key, Array.isArray(value) ? value.join(", ") : String(value));
        resolve(new Response(null, { status, headers }));
        response.destroy();
        return;
      }
      const contentLength = Number(response.headers["content-length"]);
      if (Number.isFinite(contentLength) && contentLength > args.maxBytes && !args.statusOnOversize) {
        request.destroy();
        reject(new NetworkRefusal("Response exceeded the discovery size limit."));
        return;
      }
      const refusal = status >= 200 && status < 300 ? args.refuseContentType?.(response.headers["content-type"] ?? null) : null;
      if (refusal) {
        request.destroy();
        reject(new UnsupportedContent(refusal));
        return;
      }
      const finish = (body: Buffer | null) => {
        if (settled) return;
        settled = true;
        const headers = new Headers();
        for (const [key, value] of Object.entries(response.headers)) {
          if (value) headers.set(key, Array.isArray(value) ? value.join(", ") : String(value));
        }
        resolve(new Response(body ? new Uint8Array(body) : null, { status, headers }));
      };
      response.on("data", (chunk: Buffer) => {
        if (settled) return;
        if (size + chunk.length > args.maxBytes) {
          if (args.statusOnOversize) {
            const room = args.maxBytes - size;
            if (room > 0) chunks.push(chunk.subarray(0, room));
            response.destroy();
            finish(Buffer.concat(chunks));
            return;
          }
          request.destroy();
          reject(new NetworkRefusal("Response exceeded the discovery size limit."));
          return;
        }
        size += chunk.length;
        chunks.push(chunk);
      });
      response.on("end", () => {
        const nullBody = status === 204 || status === 304 || (status >= 300 && status < 400);
        finish(nullBody ? null : Buffer.concat(chunks));
      });
      response.on("error", () => {
        if (args.statusOnOversize && chunks.length) finish(Buffer.concat(chunks));
      });
    });
    request.setTimeout(args.timeoutMs, () => request.destroy(new DiscoveryTimeout()));
    request.on("error", reject);
    request.end();
  });
}
