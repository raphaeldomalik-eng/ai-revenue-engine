// Verifies the short-lived identity token Vercel gives each deployment, so one Prestige app can prove to another which project and
// environment it is without a shared secret. https://vercel.com/docs/oidc/api
//
// The caller is accepted only when the token is signed by Vercel (RS256, keys from Vercel's published key set), was issued for this team,
// is within its lifetime, and names exactly the expected project and environment. Everything else is refused.
import { createPublicKey, verify, type JsonWebKey, type KeyObject } from "node:crypto";

export const VERCEL_TEAM = { slug: "event-suite-team", id: "team_7e0dqKmLkWnN0A6MM3GVklEe" } as const;
const ISSUERS = [`https://oidc.vercel.com/${VERCEL_TEAM.slug}`, "https://oidc.vercel.com"]; // the team's own issuer, or Vercel's global one
const AUDIENCE = `https://vercel.com/${VERCEL_TEAM.slug}`;
const CLOCK_SKEW_SECONDS = 60;
const KEY_CACHE_MS = 10 * 60_000;
const KEY_REFETCH_MS = 30_000; // an unknown key id cannot make AIRE hammer Vercel

export type ExpectedCaller = { projectId: string; environment: "production" };
export type OidcResult = { ok: true } | { ok: false; code: "OIDC_TOKEN_REQUIRED" | "OIDC_TOKEN_INVALID" | "OIDC_CALLER_NOT_ALLOWED" | "OIDC_KEYS_UNAVAILABLE" };
type Jwk = JsonWebKey & { kid?: string };
type KeySet = { keys: Map<string, KeyObject>; at: number };

const decode = (part: string): Record<string, unknown> => {
  const value = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
  return value as Record<string, unknown>;
};

export function createVercelOidcVerifier(deps: { fetchImpl?: typeof fetch; now?: () => number } = {}) {
  const now = deps.now ?? Date.now;
  const cache = new Map<string, KeySet>();

  async function keyFor(issuer: string, kid: string): Promise<KeyObject | undefined> {
    const cached = cache.get(issuer);
    const age = cached ? now() - cached.at : Infinity;
    if (cached && age < KEY_CACHE_MS && (cached.keys.has(kid) || age < KEY_REFETCH_MS)) return cached.keys.get(kid);
    const response = await (deps.fetchImpl ?? fetch)(`${issuer}/.well-known/jwks`, { redirect: "error", signal: AbortSignal.timeout(5_000) });
    if (!response.ok) throw new Error(`key set HTTP ${response.status}`);
    const body = (await response.json()) as { keys?: Jwk[] };
    const keys = new Map<string, KeyObject>();
    for (const jwk of body.keys ?? []) if (jwk.kty === "RSA" && jwk.kid) keys.set(jwk.kid, createPublicKey({ key: jwk, format: "jwk" }));
    cache.set(issuer, { keys, at: now() });
    return keys.get(kid);
  }

  return async function verifyCaller(token: string | null | undefined, expected: ExpectedCaller): Promise<OidcResult> {
    if (!token) return { ok: false, code: "OIDC_TOKEN_REQUIRED" };
    const invalid = { ok: false, code: "OIDC_TOKEN_INVALID" } as const;
    const parts = token.split(".");
    if (token.length > 8_192 || parts.length !== 3) return invalid;
    let header: Record<string, unknown>, claims: Record<string, unknown>;
    try { header = decode(parts[0]); claims = decode(parts[1]); } catch { return invalid; }
    const issuer = ISSUERS.find((i) => i === claims.iss); // the address the keys come from is ours, never the token's
    if (header.alg !== "RS256" || typeof header.kid !== "string" || !issuer) return invalid;

    let key: KeyObject | undefined;
    try { key = await keyFor(issuer, header.kid); } catch { return { ok: false, code: "OIDC_KEYS_UNAVAILABLE" }; }
    if (!key || !verify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], "base64url"))) return invalid;

    const seconds = now() / 1000;
    if (claims.aud !== AUDIENCE || typeof claims.exp !== "number" || claims.exp < seconds - CLOCK_SKEW_SECONDS) return invalid;
    if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || claims.nbf > seconds + CLOCK_SKEW_SECONDS)) return invalid;
    if (claims.owner_id !== VERCEL_TEAM.id || claims.project_id !== expected.projectId || claims.environment !== expected.environment) {
      return { ok: false, code: "OIDC_CALLER_NOT_ALLOWED" };
    }
    return { ok: true };
  };
}
