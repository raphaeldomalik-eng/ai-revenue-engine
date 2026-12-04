import { verifyNexusSignature } from "../transport.ts";
import {
  ChartmetricBrokerContractError,
  type ChartmetricBrokerRequest,
  type ChartmetricConsumerProduct,
  type ChartmetricIntendedUse,
  type ChartmetricIsolationMode,
} from "./contracts.ts";

/**
 * Product-specific broker principals.
 *
 * Each consumer product signs the existing `x-nexus-timestamp` / `x-nexus-signature`
 * envelope with its OWN server-only secret. The secret that verifies the signature
 * determines the authenticated product; the request body can no longer choose its
 * product, isolation mode, tenant or intended use beyond what that principal allows.
 *
 * The legacy shared `NEXUS_HMAC_SECRET` is not a product identity: it is accepted only
 * by the aggregate status route and the separately gated pilot routes.
 */
export interface ChartmetricConsumerPrincipal {
  principalId: string;
  product: ChartmetricConsumerProduct;
  secret: string;
  isolationModes: readonly ChartmetricIsolationMode[];
  intendedUses: readonly ChartmetricIntendedUse[];
  /** null = shared scope only (no tenant); array = the exact permitted private tenant IDs. */
  tenantIds: readonly string[] | null;
  /** Cache-only unless explicitly allowed; the global live switch and allowance still apply. */
  liveExecutionAllowed: boolean;
}

interface PrincipalDefinition {
  principalId: string;
  product: ChartmetricConsumerProduct;
  secretEnv: string;
  liveEnv: string;
  tenantsEnv: string | null;
  isolationModes: readonly ChartmetricIsolationMode[];
  intendedUses: readonly ChartmetricIntendedUse[];
}

export const CHARTMETRIC_CONSUMER_DEFINITIONS: readonly PrincipalDefinition[] = Object.freeze([
  {
    principalId: "prestige_intelligence",
    product: "prestige_intelligence",
    secretEnv: "AIRE_CHARTMETRIC_PI_HMAC_SECRET",
    liveEnv: "AIRE_CHARTMETRIC_PI_LIVE_ALLOWED",
    tenantsEnv: null,
    isolationModes: ["SHARED_INTERNAL"],
    intendedUses: ["INTERNAL_RESEARCH_ANALYSIS", "DERIVED_OUTPUT_INPUT"],
  },
  {
    principalId: "prestige_nexus",
    product: "prestige_nexus",
    secretEnv: "AIRE_CHARTMETRIC_NEXUS_HMAC_SECRET",
    liveEnv: "AIRE_CHARTMETRIC_NEXUS_LIVE_ALLOWED",
    tenantsEnv: null,
    isolationModes: ["SHARED_INTERNAL"],
    intendedUses: ["INTERNAL_RESEARCH_ANALYSIS", "DERIVED_OUTPUT_INPUT"],
  },
  {
    principalId: "artist_career_platform",
    product: "artist_career_platform",
    secretEnv: "AIRE_CHARTMETRIC_ACP_HMAC_SECRET",
    liveEnv: "AIRE_CHARTMETRIC_ACP_LIVE_ALLOWED",
    tenantsEnv: "AIRE_CHARTMETRIC_ACP_TENANT_IDS",
    isolationModes: ["PRIVATE_TENANT_ONLY"],
    intendedUses: ["NON_PUBLIC_CLIENT_WORKSPACE"],
  },
]);

export const CHARTMETRIC_CONSUMER_MIN_SECRET_LENGTH = 32;
const TENANT_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export type ChartmetricConsumerConfig =
  | { ok: true; principals: ChartmetricConsumerPrincipal[] }
  | { ok: false; code: "CHARTMETRIC_CONSUMER_CONFIGURATION_INVALID"; detail: string };

/**
 * Loads configured principals. Any ambiguity fails the whole registry closed:
 * short secrets, a secret shared by two products, or reuse of the legacy shared
 * `NEXUS_HMAC_SECRET` as a product identity. Detail strings name env keys only.
 */
export function loadChartmetricConsumerPrincipals(
  env: Record<string, string | undefined> = process.env,
): ChartmetricConsumerConfig {
  const principals: ChartmetricConsumerPrincipal[] = [];
  const legacy = env.NEXUS_HMAC_SECRET?.trim() || null;
  const seen = new Set<string>();
  for (const def of CHARTMETRIC_CONSUMER_DEFINITIONS) {
    const secret = env[def.secretEnv]?.trim();
    if (!secret) continue;
    if (secret.length < CHARTMETRIC_CONSUMER_MIN_SECRET_LENGTH) {
      return { ok: false, code: "CHARTMETRIC_CONSUMER_CONFIGURATION_INVALID", detail: `${def.secretEnv} is shorter than ${CHARTMETRIC_CONSUMER_MIN_SECRET_LENGTH} characters` };
    }
    if (legacy && secret === legacy) {
      return { ok: false, code: "CHARTMETRIC_CONSUMER_CONFIGURATION_INVALID", detail: `${def.secretEnv} must differ from NEXUS_HMAC_SECRET` };
    }
    if (seen.has(secret)) {
      return { ok: false, code: "CHARTMETRIC_CONSUMER_CONFIGURATION_INVALID", detail: `${def.secretEnv} duplicates another consumer secret` };
    }
    seen.add(secret);
    let tenantIds: string[] | null = null;
    if (def.tenantsEnv) {
      tenantIds = (env[def.tenantsEnv] ?? "")
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
      if (tenantIds.some((id) => !TENANT_ID_RE.test(id))) {
        return { ok: false, code: "CHARTMETRIC_CONSUMER_CONFIGURATION_INVALID", detail: `${def.tenantsEnv} contains an invalid tenant ID` };
      }
    }
    principals.push({
      principalId: def.principalId,
      product: def.product,
      secret,
      isolationModes: def.isolationModes,
      intendedUses: def.intendedUses,
      tenantIds,
      liveExecutionAllowed: env[def.liveEnv]?.trim().toLowerCase() === "true",
    });
  }
  return { ok: true, principals };
}

/** Returns the principal whose secret verifies this signed body, or null. */
export function resolveChartmetricConsumerPrincipal(
  principals: readonly ChartmetricConsumerPrincipal[],
  signature: string | null,
  timestamp: string | null,
  rawBody: string,
  nowMs: number,
): ChartmetricConsumerPrincipal | null {
  let matched: ChartmetricConsumerPrincipal | null = null;
  // Evaluate every configured principal so timing does not reveal which product matched.
  for (const principal of principals) {
    if (verifyNexusSignature(signature, timestamp, rawBody, principal.secret, nowMs) && !matched) {
      matched = principal;
    }
  }
  return matched;
}

function deny(code: string, message: string): never {
  throw new ChartmetricBrokerContractError(code, message, 403);
}

/**
 * Binds a validated request to its authenticated principal before any cache lookup,
 * idempotency replay, credit reservation or provider call.
 */
export function authorizeChartmetricConsumerRequest(
  principal: ChartmetricConsumerPrincipal,
  request: Pick<ChartmetricBrokerRequest, "originatingProduct" | "intendedUse" | "tenantScope">,
): void {
  if (request.originatingProduct !== principal.product) {
    deny("CHARTMETRIC_CONSUMER_PRODUCT_MISMATCH", "originatingProduct does not match the authenticated consumer.");
  }
  if (!principal.isolationModes.includes(request.tenantScope.isolationMode)) {
    deny("CHARTMETRIC_CONSUMER_SCOPE_FORBIDDEN", "The authenticated consumer may not use this isolation mode.");
  }
  if (!principal.intendedUses.includes(request.intendedUse)) {
    deny("CHARTMETRIC_CONSUMER_USE_FORBIDDEN", "The authenticated consumer may not declare this intended use.");
  }
  if (principal.tenantIds === null) {
    if (request.tenantScope.tenantId !== null) {
      deny("CHARTMETRIC_CONSUMER_TENANT_FORBIDDEN", "The authenticated consumer has no tenant scope.");
    }
  } else if (!request.tenantScope.tenantId || !principal.tenantIds.includes(request.tenantScope.tenantId)) {
    deny("CHARTMETRIC_CONSUMER_TENANT_FORBIDDEN", "The requested tenant is not provisioned for the authenticated consumer.");
  }
}
