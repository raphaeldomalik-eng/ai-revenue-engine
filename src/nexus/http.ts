import { wwwCounterpart } from "./source-discovery/site-identity.ts";
import { createHash } from "node:crypto";
import { CONTENT_CONTRACTS, validateContentInterpretationResult, validateContentInterpretationRequest } from "./content-interpretation-contracts.mjs";
import { executeContentInterpretation, type ContentExecutionOptions } from "./content-interpretation.ts";
import {
  CONTRACTS,
  validateResearchRequest,
  validateResearchResult,
  validateSourceDiscoveryRequest,
  validateSourceDiscoveryResult,
} from "./contracts.ts";
import {
  executeResearchRequest,
  executeSourceDiscoveryRequest,
  retryableProviderFailure,
  type ResearchContext,
  type ResearchExecutorOptions,
  type NexusResultStore,
} from "./executor.ts";
import {
  NEXUS_MAX_AGE_SECONDS,
  NEXUS_MAX_BODY_BYTES,
  parseNexusEnvelope,
  verifyNexusSignature,
} from "./transport.ts";

type Executor = (
  input: unknown,
  options: { store: NexusResultStore },
) => Promise<Record<string, unknown>>;

export type NexusHttpOptions = {
  secret: string;
  store: NexusResultStore;
  now?: () => number;
  publicWeb?: ResearchExecutorOptions["publicWeb"];
  researchContext?: (input: Record<string, unknown>) => ResearchContext;
  researchExecutionVersion?: string;
  executeResearch?: Executor;
  executeSourceDiscovery?: Executor;
  sourceDiscoveryOptions?: import("./executor.ts").SourceDiscoveryExecutorOptions;
  sourceDiscoveryBatchScope?: import("./source-discovery/batch-scope.ts").SourceDiscoveryBatchScope;
  allowScopedSourceDiscovery?: boolean;
  /** Separate default-off exception; never enables general source discovery. */
  allowCommunionEvents?: boolean;
  /**
   * When omitted, both lanes stay available for direct in-process callers.
   * The HTTP route always sets these from the environment policy.
   */
  allowResearch?: boolean;
  allowSourceDiscovery?: boolean;
  allowContentInterpretation?: boolean;
  contentModel?: ContentExecutionOptions["model"];
};

function json(status: number, body: Record<string, unknown>) {
  return Response.json(body, { status });
}

async function readBoundedBody(request: Request): Promise<string> {
  const declaredLength = request.headers.get("content-length");
  if (declaredLength && Number(declaredLength) > NEXUS_MAX_BODY_BYTES) {
    throw new Error("NEXUS_PAYLOAD_TOO_LARGE");
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let body = "";
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    bytes += chunk.value.byteLength;
    if (bytes > NEXUS_MAX_BODY_BYTES) {
      await reader.cancel();
      throw new Error("NEXUS_PAYLOAD_TOO_LARGE");
    }
    body += decoder.decode(chunk.value, { stream: true });
  }
  return body + decoder.decode();
}

function timestampStatus(timestamp: string | null, now: number) {
  if (!timestamp || !Number.isInteger(Number(timestamp))) return "NEXUS_TIMESTAMP_INVALID";
  if (Math.abs(now / 1000 - Number(timestamp)) > NEXUS_MAX_AGE_SECONDS) return "NEXUS_TIMESTAMP_EXPIRED";
  return null;
}

function versionedUuid(seed: string) {
  const hex = createHash("sha256").update(seed).digest("hex").slice(0, 32).split("");
  hex[12] = "4";
  hex[16] = ["8", "9", "a", "b"][Number.parseInt(hex[16]!, 16) % 4]!;
  return `${hex.slice(0, 8).join("")}-${hex.slice(8, 12).join("")}-${hex.slice(12, 16).join("")}-${hex.slice(16, 20).join("")}-${hex.slice(20).join("")}`;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
  return JSON.stringify(value);
}

function researchExecutionIdentity(request: ReturnType<typeof validateResearchRequest>, version: string) {
  const context = request.researchContext ?? {};
  const semanticInput = {
    version,
    originatingProduct: request.originatingProduct,
    subject: request.subject,
    researchPurpose: request.researchPurpose,
    requestedFactTypes: [...request.requestedFactTypes].sort(),
    providerAllowances: [...request.providerAllowances].sort(),
    costCeiling: request.costCeiling,
    freshnessRequirements: request.freshnessRequirements,
    existingEvidenceRefs: [...request.existingEvidenceRefs].sort(),
    researchContext: {
      ...context,
      existingFacts: [...(context.existingFacts ?? [])].sort((left, right) => stableJson(left).localeCompare(stableJson(right))),
    },
  };
  return createHash("sha256").update(stableJson(semanticInput)).digest("hex");
}

function rebindResearchResult(result: Record<string, unknown>, requestId: string, idempotencyKey: string) {
  return { ...result, requestId, idempotencyKey };
}

function retryEligibleResearchResult(result: Record<string, unknown> | null) {
  if (!result || result.status !== "UNRESOLVED") return false;
  const errors = Array.isArray(result.researchErrors) ? result.researchErrors : [];
  return errors.every((error) => !error || typeof error !== "object" || (error as Record<string, unknown>).retryable !== false);
}

async function prepareVersionedResearchInput(input: Record<string, unknown>, options: NexusHttpOptions) {
  if (!options.researchExecutionVersion) return { input };
  const request = validateResearchRequest(input);
  const prior = await options.store.get(request.idempotencyKey);
  if (prior && !retryEligibleResearchResult(prior)) return { input, stored: prior };
  const identity = researchExecutionIdentity(request, options.researchExecutionVersion);
  const requestId = versionedUuid(`nexus-research-request:${identity}`);
  const idempotencyKey = versionedUuid(`nexus-research-idempotency:${identity}`);
  const refreshed = await options.store.get(idempotencyKey);
  if (refreshed && !retryableProviderFailure(refreshed)) return { input, stored: rebindResearchResult(refreshed, request.requestId, request.idempotencyKey) };
  return { input: { ...input, requestId, idempotencyKey }, responseIds: { requestId: request.requestId, idempotencyKey: request.idempotencyKey } };
}

function explicitlyEnabled(value: string | undefined) {
  return value?.trim().toLowerCase() === "true";
}

/** Research and provider execution. Production stays closed even if the preview switch is set. */
export function nexusExecutorDisabled(env: NodeJS.ProcessEnv = process.env) {
  return env.VERCEL_ENV === "production" || env.NEXUS_EXECUTOR_ENABLED !== "true";
}

/**
 * Deterministic source discovery. Production is held for this code-only release.
 * Preview retains its explicit discovery flag and existing executor fallback.
 */
export function nexusSourceDiscoveryDisabled(env: NodeJS.ProcessEnv = process.env) {
  // The signed handler may admit a matching batch scope without opening global discovery.
  // This remains fail-closed for every other production request.
  if (env.VERCEL_ENV === "production") return true;
  if (explicitlyEnabled(env.NEXUS_SOURCE_DISCOVERY_ENABLED)) return false;
  return nexusExecutorDisabled(env);
}

/**
 * Per-host batch-budget accounting (reserveBatchRequest/completeBatchRequest) for signed source discovery.
 * Vercel Production always requires it. A non-Vercel runtime (the private SA render service) opts in
 * explicitly with AIRE_DIRECTORY_BUDGET_ACCOUNTING=required; the flag can only make execution stricter.
 */
export function directoryBudgetAccountingRequired(env: Readonly<Record<string, string | undefined>> = process.env) {
  return env.VERCEL_ENV === "production" || env.AIRE_DIRECTORY_BUDGET_ACCOUNTING?.trim() === "required";
}

export function nexusContentInterpretationDisabled(env: NodeJS.ProcessEnv = process.env) {
  return !explicitlyEnabled(env.NEXUS_CONTENT_INTERPRETATION_ENABLED);
}

export async function handleNexusExecuteRequest(request: Request, options: NexusHttpOptions): Promise<Response> {
  if (!options.secret) return json(503, { code: "NEXUS_HMAC_SECRET_NOT_CONFIGURED" });

  let rawBody: string;
  try {
    rawBody = await readBoundedBody(request);
  } catch (error) {
    if (error instanceof Error && error.message === "NEXUS_PAYLOAD_TOO_LARGE") {
      return json(413, { code: "NEXUS_PAYLOAD_TOO_LARGE" });
    }
    return json(400, { code: "NEXUS_BODY_READ_FAILED" });
  }

  const timestamp = request.headers.get("x-nexus-timestamp");
  const signature = request.headers.get("x-nexus-signature");
  if (!signature) return json(401, { code: "NEXUS_SIGNATURE_REQUIRED" });
  const timestampError = timestampStatus(timestamp, options.now?.() ?? Date.now());
  if (timestampError) return json(401, { code: timestampError });
  if (!verifyNexusSignature(signature, timestamp, rawBody, options.secret, options.now?.() ?? Date.now())) {
    return json(401, { code: "NEXUS_SIGNATURE_INVALID" });
  }

  let payload: Record<string, unknown>;
  try {
    payload = parseNexusEnvelope(rawBody);
  } catch (error) {
    const code = error instanceof Error && error.message === "NEXUS_PAYLOAD_TOO_LARGE"
      ? "NEXUS_PAYLOAD_TOO_LARGE"
      : "NEXUS_ENVELOPE_INVALID";
    return json(code === "NEXUS_PAYLOAD_TOO_LARGE" ? 413 : 400, { code });
  }

  try {
    if (payload.contractVersion === CONTENT_CONTRACTS.REQUEST) {
      if (options.allowContentInterpretation !== true) return json(404, { code: "NEXUS_CONTENT_INTERPRETATION_NOT_AVAILABLE" });
      const input = validateContentInterpretationRequest(payload);
      const result = await executeContentInterpretation(input, { now: options.now, model: options.contentModel }, options.store);
      return json(200, validateContentInterpretationResult(result, input));
    }
    if (payload.contractVersion === CONTRACTS.RESEARCH_REQUEST) {
      if (options.allowResearch === false) return json(404, { code: "NEXUS_EXECUTOR_NOT_AVAILABLE" });
      const prepared = await prepareVersionedResearchInput(payload, options);
      if (prepared.stored) return json(200, validateResearchResult(prepared.stored));
      const execute = options.executeResearch ?? (async (input, context) =>
        executeResearchRequest(input, options.researchContext?.(input as Record<string, unknown>) ?? {}, { publicWeb: options.publicWeb }, context.store));
      const result = await execute(prepared.input, { store: options.store });
      const responseResult = prepared.responseIds ? rebindResearchResult(result, prepared.responseIds.requestId, prepared.responseIds.idempotencyKey) : result;
      return json(200, validateResearchResult(responseResult));
    }
    if (payload.contractVersion === CONTRACTS.SOURCE_DISCOVERY_REQUEST) {
      const production = process.env.VERCEL_ENV === "production";
      if (production && options.allowCommunionEvents === true) {
        const input = validateSourceDiscoveryRequest(payload);
        const { communionProductionRequest, executeCommunionProduction } = await import('./source-discovery/communion-production.ts');
        if (communionProductionRequest(payload,input)) {
          try { return json(200,await executeCommunionProduction(input,options.store,options.sourceDiscoveryOptions,options.now?.()??Date.now())); }
          catch(error) {
            if(error instanceof Error&&error.message==='COMMUNION_RESERVATION_DENIED')return json(409,{code:error.message});
            throw error;
          }
        }
      }
      const budgetAccounting = directoryBudgetAccountingRequired();
      if (options.allowSourceDiscovery === false && !(budgetAccounting && options.allowScopedSourceDiscovery === true)) return json(404, { code: "NEXUS_SOURCE_DISCOVERY_NOT_AVAILABLE" });
      if (budgetAccounting) {
        const scope = options.sourceDiscoveryBatchScope;
        if (!scope || !options.store.reserveBatchRequest || !options.store.completeBatchRequest) return json(404, { code: "NEXUS_SOURCE_DISCOVERY_NOT_AVAILABLE" });
        const { authorizeBatchRequest } = await import("./source-discovery/batch-scope.ts");
        const { sourceDiscoveryExecutionKey, sourceDiscoveryReplayable } = await import("./executor.ts");
        const request = validateSourceDiscoveryRequest(payload);
        let binding;
        try { binding = authorizeBatchRequest(scope, request, options.now?.() ?? Date.now()); }
        catch (error) { return json(403, { code: error instanceof Error ? error.message : "BATCH_SCOPE_DENIED" }); }
        const versionedKey = sourceDiscoveryExecutionKey(request.idempotencyKey, undefined, request.acquisitionGoal);
        const cached = await options.store.get(versionedKey);
        if (sourceDiscoveryReplayable(cached)) return json(200, validateSourceDiscoveryResult(cached));
        const reserved = await options.store.reserveBatchRequest({ ...binding, idempotencyKey: request.idempotencyKey,
          validFrom: scope.validFrom, validUntil: scope.validUntil, maxVenues: scope.maxVenues,
          maxRequestsPerVenue: scope.maxRequestsPerVenue, maxTotalRequests: scope.maxTotalRequests });
        if (!reserved) return json(409, { code: "BATCH_SCOPE_BUDGET_OR_REPLAY_DENIED" });
        const observation: { current: import("./source-discovery/types.ts").CrawlObservability | null } = { current: null };
        const execute = options.executeSourceDiscovery ?? (async (input, context) => executeSourceDiscoveryRequest(input,
          { ...options.sourceDiscoveryOptions, allowedHosts: [binding.host, wwwCounterpart(binding.host)], onCrawlObservability: async value => {
            observation.current = value;
            await options.sourceDiscoveryOptions?.onCrawlObservability?.(value);
          } }, context.store));
        try {
          const result = validateSourceDiscoveryResult(await execute(payload, { store: options.store }));
          await options.store.completeBatchRequest({ ...binding, idempotencyKey: request.idempotencyKey, status: "COMPLETED",
            requestCount: result.crawl.requestCount, bytesRead: result.crawl.bytesRead ?? 0, providerCostUsd: 0, resultStatus: result.crawl.status });
          return json(200, result);
        } catch (error) {
          await options.store.completeBatchRequest({ ...binding, idempotencyKey: request.idempotencyKey, status: "FAILED",
            requestCount: observation.current?.requests ?? 0, bytesRead: observation.current?.bytes ?? 0, providerCostUsd: 0,
            resultStatus: observation.current?.finalStatus ?? "FAILED" });
          throw error;
        }
      }
      const execute = options.executeSourceDiscovery ?? (async (input, context) =>
        executeSourceDiscoveryRequest(input, options.sourceDiscoveryOptions ?? {}, context.store));
      return json(200, validateSourceDiscoveryResult(await execute(payload, { store: options.store })));
    }
    return json(422, { code: "NEXUS_CONTRACT_UNSUPPORTED" });
  } catch (error) {
    const code = error instanceof Error && "code" in error && typeof error.code === "string"
      ? error.code
      : error instanceof Error && /^CONTENT_[A-Z_0-9]+$/.test(error.message) ? error.message : "NEXUS_CONTRACT_INVALID";
    return json(code === "CONTENT_MODEL_BUDGET_ALREADY_RESERVED" ? 503 : 422, { code });
  }
}
