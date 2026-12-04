import {
  NEXUS_MAX_AGE_SECONDS,
  NEXUS_MAX_BODY_BYTES,
  parseNexusEnvelope,
  verifyNexusSignature,
} from "../transport.ts";
import {
  CHARTMETRIC_BROKER_CONTRACTS,
  CHARTMETRIC_PROVIDER_ID,
  ChartmetricBrokerContractError,
  validateChartmetricBrokerRequest,
  type ChartmetricBrokerResult,
  type ChartmetricBudgetStatus,
} from "./contracts.ts";
import type { ChartmetricBrokerStore } from "./store.ts";
import { createAireChartmetricTransport, type ChartmetricTransport } from "./transport.ts";
import { planChartmetricCostPilot } from "./pilot.ts";
import {
  authorizeChartmetricConsumerRequest,
  loadChartmetricConsumerPrincipals,
  resolveChartmetricConsumerPrincipal,
  type ChartmetricConsumerPrincipal,
} from "./consumers.ts";

export interface ChartmetricBrokerOptions {
  store: ChartmetricBrokerStore;
  env?: Record<string, string | undefined>;
  transport?: ChartmetricTransport | null;
  fetcher?: typeof fetch;
  now?: () => number;
  /**
   * Authenticated external consumer. When present, the request is bound to this
   * principal's product, isolation, tenants and intended uses, and is cache-only
   * unless the principal is explicitly live-enabled. Omitted only for AIRE-internal
   * callers (scheduler, operator pilot) that never accept an external identity.
   */
  principal?: ChartmetricConsumerPrincipal | null;
}

export interface ChartmetricBrokerHttpOptions extends ChartmetricBrokerOptions {
  /** Legacy shared `NEXUS_HMAC_SECRET`; accepted for aggregate status only, never as a product identity. */
  secret: string;
}

/**
 * Live Chartmetric execution defaults to CLOSED (`false`) across all environments.
 * Token presence alone NEVER authorises paid Chartmetric requests.
 */
export function isChartmetricLiveEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.AIRE_CHARTMETRIC_LIVE_ENABLED?.trim().toLowerCase() === "true";
}

export function isChartmetricTokenConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(env.CHARTMETRIC_REFRESH_TOKEN?.trim());
}

/**
 * Executes one governed Chartmetric broker request:
 *  1. Validates contract, 5 Nov 2026 licence rules, private ACP tenant isolation, and allow-list path.
 *  2. Checks idempotency replay and scoped cache BEFORE touching live budget (cache hits cost 0 credits).
 *  3. Fails closed whenever AIRE_CHARTMETRIC_LIVE_ENABLED !== "true", credential is missing, or allowance is exhausted.
 *  4. Atomically reserves credit -> executes upstream Chartmetric transport -> settles ledger & populates cache.
 */
export async function executeChartmetricBrokerRequest(
  input: unknown,
  options: ChartmetricBrokerOptions,
): Promise<ChartmetricBrokerResult> {
  const env = options.env ?? process.env;
  const nowMs = options.now?.() ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const { request, endpoint, isolationScope, cacheKeySha256, rights } = validateChartmetricBrokerRequest(input);
  if (options.principal) authorizeChartmetricConsumerRequest(options.principal, request);
  const liveEnabled = isChartmetricLiveEnabled(env);
  const consumerCacheOnly = Boolean(options.principal && !options.principal.liveExecutionAllowed);
  const token = env.CHARTMETRIC_REFRESH_TOKEN?.trim() || "";
  const canExecuteLive = liveEnabled && !consumerCacheOnly && Boolean(options.transport || token);
  const deniedResult = (reasonCode: string): ChartmetricBrokerResult => ({
    contractVersion: CHARTMETRIC_BROKER_CONTRACTS.RESULT,
    requestId: request.requestId,
    idempotencyKey: request.idempotencyKey,
    correlationId: request.correlationId,
    originatingProduct: request.originatingProduct,
    operation: request.operation,
    status: "DENIED",
    reasonCode,
    cacheHit: false,
    cacheKeySha256,
    isolationScope,
    observedAt: null,
    expiresAt: null,
    rights,
    usage: {
      creditsReserved: 0,
      creditsCharged: 0,
      costMicroUsd: 0,
      liveHttpCalls: 0,
      authHttpCalls: 0,
      rateLimitRemaining: null,
      rateLimitResetAt: null,
    },
    payload: null,
  });

  const reservation = await options.store.reserve({
    idempotencyKey: request.idempotencyKey,
    cacheKeySha256,
    isolationScope,
    originatingProduct: request.originatingProduct,
    tenantScopeId: request.tenantScope.tenantId,
    intendedUse: request.intendedUse,
    operation: request.operation,
    creditsRequested: endpoint.estimatedCredits,
    maxAgeHours: request.cachePolicy.maxAgeHours,
    allowReserveLive: canExecuteLive,
    nowIso,
  });

  if (reservation.state === "CACHED") {
    if (!liveEnabled && !request.cachePolicy.allowCachedReadWhenLiveDisabled) {
      return {
        contractVersion: CHARTMETRIC_BROKER_CONTRACTS.RESULT,
        requestId: request.requestId,
        idempotencyKey: request.idempotencyKey,
        correlationId: request.correlationId,
        originatingProduct: request.originatingProduct,
        operation: request.operation,
        status: "DENIED",
        reasonCode: "CHARTMETRIC_LIVE_DISABLED",
        cacheHit: false,
        cacheKeySha256,
        isolationScope,
        observedAt: null,
        expiresAt: null,
        rights,
        usage: {
          creditsReserved: 0,
          creditsCharged: 0,
          costMicroUsd: 0,
          liveHttpCalls: 0,
          authHttpCalls: 0,
          rateLimitRemaining: null,
          rateLimitResetAt: null,
        },
        payload: null,
      };
    }
    return {
      contractVersion: CHARTMETRIC_BROKER_CONTRACTS.RESULT,
      requestId: request.requestId,
      idempotencyKey: request.idempotencyKey,
      correlationId: request.correlationId,
      originatingProduct: request.originatingProduct,
      operation: request.operation,
      status: "CACHED",
      reasonCode: null,
      cacheHit: true,
      cacheKeySha256,
      isolationScope,
      observedAt: reservation.entry.observedAt,
      expiresAt: reservation.entry.expiresAt,
      rights,
      usage: {
        creditsReserved: 0,
        creditsCharged: 0,
        costMicroUsd: 0,
        liveHttpCalls: 0,
        authHttpCalls: 0,
        rateLimitRemaining: null,
        rateLimitResetAt: null,
      },
      payload: reservation.entry.payload,
    };
  }

  if (reservation.state === "REPLAYED") {
    // Defence in depth: a replayed payload must belong to this request's own isolation scope and cache key.
    if (
      reservation.entry &&
      (reservation.entry.isolationScope !== isolationScope || reservation.entry.cacheKeySha256 !== cacheKeySha256)
    ) {
      return deniedResult("CHARTMETRIC_IDEMPOTENCY_KEY_REUSED");
    }
    return {
      contractVersion: CHARTMETRIC_BROKER_CONTRACTS.RESULT,
      requestId: request.requestId,
      idempotencyKey: request.idempotencyKey,
      correlationId: request.correlationId,
      originatingProduct: request.originatingProduct,
      operation: request.operation,
      status: reservation.status === "CONSUMED" ? "CACHED" : reservation.status === "FAILED" ? "FAILED" : "DENIED",
      reasonCode: reservation.errorCode ?? (reservation.status === "CONSUMED" ? "IDEMPOTENT_REPLAY" : "PRIOR_REQUEST_FAILED"),
      cacheHit: Boolean(reservation.entry),
      cacheKeySha256,
      isolationScope,
      observedAt: reservation.entry?.observedAt ?? null,
      expiresAt: reservation.entry?.expiresAt ?? null,
      rights,
      usage: {
        creditsReserved: 0,
        creditsCharged: 0,
        costMicroUsd: 0,
        liveHttpCalls: 0,
        authHttpCalls: 0,
        rateLimitRemaining: null,
        rateLimitResetAt: null,
      },
      payload: reservation.entry?.payload ?? null,
    };
  }

  if (reservation.state === "DENIED") {
    const reasonCode =
      reservation.reason === "LIVE_EXECUTION_DISABLED"
        ? !liveEnabled
          ? "CHARTMETRIC_LIVE_DISABLED"
          : consumerCacheOnly
            ? "CHARTMETRIC_CONSUMER_CACHE_ONLY"
            : "CHARTMETRIC_CREDENTIAL_NOT_CONFIGURED"
        : `CHARTMETRIC_${reservation.reason}`;
    return {
      contractVersion: CHARTMETRIC_BROKER_CONTRACTS.RESULT,
      requestId: request.requestId,
      idempotencyKey: request.idempotencyKey,
      correlationId: request.correlationId,
      originatingProduct: request.originatingProduct,
      operation: request.operation,
      status: reasonCode === "CHARTMETRIC_CREDENTIAL_NOT_CONFIGURED" ? "UNAVAILABLE" : "DENIED",
      reasonCode,
      cacheHit: false,
      cacheKeySha256,
      isolationScope,
      observedAt: null,
      expiresAt: null,
      rights,
      usage: {
        creditsReserved: 0,
        creditsCharged: 0,
        costMicroUsd: 0,
        liveHttpCalls: 0,
        authHttpCalls: 0,
        rateLimitRemaining: null,
        rateLimitResetAt: null,
      },
      payload: null,
    };
  }

  const transport =
    options.transport ??
    createAireChartmetricTransport({
      refreshToken: token,
      fetcher: options.fetcher,
      now: options.now,
    });

  const response = await transport.getJson(endpoint.path, endpoint.queryParams);
  const finishedMs = options.now?.() ?? Date.now();
  const finishedIso = new Date(finishedMs).toISOString();

  if (!response.ok) {
    // Conservative spend accounting: if the paid endpoint HTTP call was actually dispatched,
    // settle at reserved credits so provider credit consumption is never understated.
    // If blocked locally before dispatch (e.g. local throttle or token refusal), release 0 credits.
    const creditsCharged = response.paidEndpointDispatched ? reservation.creditsReserved : 0;
    const costMicroUsd = creditsCharged * reservation.costPerCreditMicroUsd;
    await options.store.settle({
      reservationId: reservation.reservationId,
      outcome: response.paidEndpointDispatched ? "FAILED" : "RELEASED",
      creditsCharged,
      costMicroUsd,
      rateLimitRemaining: response.rateLimit.remaining,
      errorCode: response.code,
      nowIso: finishedIso,
    });
    return {
      contractVersion: CHARTMETRIC_BROKER_CONTRACTS.RESULT,
      requestId: request.requestId,
      idempotencyKey: request.idempotencyKey,
      correlationId: request.correlationId,
      originatingProduct: request.originatingProduct,
      operation: request.operation,
      status: "FAILED",
      reasonCode: `CHARTMETRIC_${response.code}`,
      cacheHit: false,
      cacheKeySha256,
      isolationScope,
      observedAt: null,
      expiresAt: null,
      rights,
      usage: {
        creditsReserved: reservation.creditsReserved,
        creditsCharged,
        costMicroUsd,
        liveHttpCalls: response.paidEndpointDispatched ? 1 : 0,
        authHttpCalls: response.authHttpCalls ?? 0,
        rateLimitRemaining: response.rateLimit.remaining,
        rateLimitResetAt: response.rateLimit.resetAt ? new Date(response.rateLimit.resetAt).toISOString() : null,
      },
      payload: null,
    };
  }

  const ttlHours = Math.max(endpoint.defaultTtlHours, request.cachePolicy.maxAgeHours);
  const expiresAt = new Date(finishedMs + ttlHours * 3_600_000).toISOString();
  const creditsCharged = reservation.creditsReserved;
  const costMicroUsd = creditsCharged * reservation.costPerCreditMicroUsd;

  await options.store.settle({
    reservationId: reservation.reservationId,
    outcome: "CONSUMED",
    creditsCharged,
    costMicroUsd,
    cacheEntry: {
      cacheKeySha256,
      isolationScope,
      operation: request.operation,
      payload: response.value,
      rights,
      observedAt: finishedIso,
      expiresAt,
      originatingProduct: request.originatingProduct,
      tenantScopeId: request.tenantScope.tenantId,
      creditsCharged,
    },
    rateLimitRemaining: response.rateLimit.remaining,
    nowIso: finishedIso,
  });

  return {
    contractVersion: CHARTMETRIC_BROKER_CONTRACTS.RESULT,
    requestId: request.requestId,
    idempotencyKey: request.idempotencyKey,
    correlationId: request.correlationId,
    originatingProduct: request.originatingProduct,
    operation: request.operation,
    status: "COMPLETED",
    reasonCode: null,
    cacheHit: false,
    cacheKeySha256,
    isolationScope,
    observedAt: finishedIso,
    expiresAt,
    rights,
    usage: {
      creditsReserved: reservation.creditsReserved,
      creditsCharged,
      costMicroUsd,
      liveHttpCalls: response.httpCalls,
      authHttpCalls: response.authHttpCalls,
      rateLimitRemaining: response.rateLimit.remaining,
      rateLimitResetAt: response.rateLimit.resetAt ? new Date(response.rateLimit.resetAt).toISOString() : null,
    },
    payload: response.value,
  };
}

export async function readChartmetricBrokerStatus(
  options: Pick<ChartmetricBrokerOptions, "store" | "env" | "now">,
): Promise<ChartmetricBudgetStatus> {
  const env = options.env ?? process.env;
  const nowIso = new Date(options.now?.() ?? Date.now()).toISOString();
  const summary = await options.store.readStatus(nowIso);
  return {
    contractVersion: CHARTMETRIC_BROKER_CONTRACTS.STATUS,
    providerId: CHARTMETRIC_PROVIDER_ID,
    custodianRepo: "raphaeldomalik-eng/ai-revenue-engine",
    credentialCustody: {
      envKeyName: "CHARTMETRIC_REFRESH_TOKEN",
      configured: isChartmetricTokenConfigured(env),
      liveSwitchEnvKeyName: "AIRE_CHARTMETRIC_LIVE_ENABLED",
      liveEnabled: isChartmetricLiveEnabled(env),
    },
    allowance: summary.allowance,
    cache: summary.cache,
    schedules: summary.schedules,
    observedAt: nowIso,
  };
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

function checkSignedHeaders(request: Request, rawBody: string, secret: string, nowMs: number): Response | null {
  if (!secret) {
    return Response.json({ code: "NEXUS_HMAC_SECRET_NOT_CONFIGURED" }, { status: 503 });
  }
  const timestamp = request.headers.get("x-nexus-timestamp");
  const signature = request.headers.get("x-nexus-signature");
  if (!signature) return Response.json({ code: "NEXUS_SIGNATURE_REQUIRED" }, { status: 401 });
  if (!timestamp || !Number.isInteger(Number(timestamp))) {
    return Response.json({ code: "NEXUS_TIMESTAMP_INVALID" }, { status: 401 });
  }
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > NEXUS_MAX_AGE_SECONDS) {
    return Response.json({ code: "NEXUS_TIMESTAMP_EXPIRED" }, { status: 401 });
  }
  if (!verifyNexusSignature(signature, timestamp, rawBody, secret, nowMs)) {
    return Response.json({ code: "NEXUS_SIGNATURE_INVALID" }, { status: 401 });
  }
  return null;
}

/**
 * Signed HTTP handler for `POST /api/integrations/nexus/chartmetric`.
 * Reuses AIRE's existing HMAC transport (`x-nexus-timestamp`, `x-nexus-signature`).
 */
export async function handleChartmetricBrokerHttpRequest(
  request: Request,
  options: ChartmetricBrokerHttpOptions,
): Promise<Response> {
  const nowMs = options.now?.() ?? Date.now();
  let rawBody: string;
  try {
    rawBody = await readBoundedBody(request);
  } catch (error) {
    if (error instanceof Error && error.message === "NEXUS_PAYLOAD_TOO_LARGE") {
      return Response.json({ code: "NEXUS_PAYLOAD_TOO_LARGE" }, { status: 413 });
    }
    return Response.json({ code: "NEXUS_BODY_READ_FAILED" }, { status: 400 });
  }

  const consumers = loadChartmetricConsumerPrincipals(options.env ?? process.env);
  if (!consumers.ok) {
    return Response.json({ code: consumers.code }, { status: 503 });
  }
  const signature = request.headers.get("x-nexus-signature");
  const timestamp = request.headers.get("x-nexus-timestamp");
  if (!signature) return Response.json({ code: "NEXUS_SIGNATURE_REQUIRED" }, { status: 401 });
  if (!timestamp || !Number.isInteger(Number(timestamp))) {
    return Response.json({ code: "NEXUS_TIMESTAMP_INVALID" }, { status: 401 });
  }
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > NEXUS_MAX_AGE_SECONDS) {
    return Response.json({ code: "NEXUS_TIMESTAMP_EXPIRED" }, { status: 401 });
  }
  const principal = resolveChartmetricConsumerPrincipal(consumers.principals, signature, timestamp, rawBody, nowMs);
  if (!principal) {
    // The legacy shared secret authenticates a caller but identifies no product.
    if (options.secret && verifyNexusSignature(signature, timestamp, rawBody, options.secret, nowMs)) {
      return Response.json({ code: "CHARTMETRIC_CONSUMER_PRINCIPAL_REQUIRED" }, { status: 403 });
    }
    return Response.json({ code: "NEXUS_SIGNATURE_INVALID" }, { status: 401 });
  }

  let payload: Record<string, unknown>;
  try {
    payload = parseNexusEnvelope(rawBody);
  } catch (error) {
    const code =
      error instanceof Error && error.message === "NEXUS_PAYLOAD_TOO_LARGE"
        ? "NEXUS_PAYLOAD_TOO_LARGE"
        : "NEXUS_ENVELOPE_INVALID";
    return Response.json({ code }, { status: code === "NEXUS_PAYLOAD_TOO_LARGE" ? 413 : 400 });
  }

  try {
    const result = await executeChartmetricBrokerRequest(payload, { ...options, principal });
    const status =
      result.status === "COMPLETED" || result.status === "CACHED"
        ? 200
        : result.status === "DENIED"
          ? 409
          : result.status === "UNAVAILABLE"
            ? 503
            : 502;
    return Response.json(result, { status });
  } catch (error) {
    if (error instanceof ChartmetricBrokerContractError) {
      return Response.json({ code: error.code, message: error.message }, { status: error.httpStatus });
    }
    return Response.json({ code: "CHARTMETRIC_BROKER_FAILED" }, { status: 503 });
  }
}

/**
 * Signed HTTP handler for `GET /api/integrations/nexus/chartmetric/status`.
 * Signs empty body `""` with `x-nexus-timestamp` + `x-nexus-signature` so Prestige Intelligence
 * and Nexus can inspect aggregate custody/budget status with zero secret or tenant leakage.
 */
export async function handleChartmetricStatusHttpRequest(
  request: Request,
  options: ChartmetricBrokerHttpOptions,
): Promise<Response> {
  const nowMs = options.now?.() ?? Date.now();
  // Aggregate status (no tenant data) accepts the legacy shared secret or any product principal.
  const consumers = loadChartmetricConsumerPrincipals(options.env ?? process.env);
  const signature = request.headers.get("x-nexus-signature");
  const timestamp = request.headers.get("x-nexus-timestamp");
  const principalVerified =
    consumers.ok && resolveChartmetricConsumerPrincipal(consumers.principals, signature, timestamp, "", nowMs) !== null;
  if (!principalVerified) {
    const authFailure = checkSignedHeaders(request, "", options.secret, nowMs);
    if (authFailure) return authFailure;
  }

  try {
    const status = await readChartmetricBrokerStatus(options);
    return Response.json(status, { status: 200 });
  } catch {
    return Response.json({ code: "CHARTMETRIC_STATUS_UNAVAILABLE" }, { status: 503 });
  }
}

/**
 * Signed, zero-network planning handler for a two-artist ACP cost pilot.
 * It performs no Supabase reservation, credential lookup, provider request, cache read,
 * schedule mutation or Product write. Its result is a bounded executable plan/receipt
 * for a separately authorised live operation.
 */
export async function handleChartmetricPilotPlanHttpRequest(
  request: Request,
  options: { secret: string; now?: () => number },
): Promise<Response> {
  const nowMs = options.now?.() ?? Date.now();
  let rawBody: string;
  try {
    rawBody = await readBoundedBody(request);
  } catch (error) {
    if (error instanceof Error && error.message === "NEXUS_PAYLOAD_TOO_LARGE") {
      return Response.json({ code: "NEXUS_PAYLOAD_TOO_LARGE" }, { status: 413 });
    }
    return Response.json({ code: "NEXUS_BODY_READ_FAILED" }, { status: 400 });
  }
  const authFailure = checkSignedHeaders(request, rawBody, options.secret, nowMs);
  if (authFailure) return authFailure;
  let payload: Record<string, unknown>;
  try {
    payload = parseNexusEnvelope(rawBody);
  } catch (error) {
    const tooLarge = error instanceof Error && error.message === "NEXUS_PAYLOAD_TOO_LARGE";
    return Response.json({ code: tooLarge ? "NEXUS_PAYLOAD_TOO_LARGE" : "NEXUS_ENVELOPE_INVALID" }, {
      status: tooLarge ? 413 : 400,
    });
  }
  try {
    return Response.json(planChartmetricCostPilot(payload, { now: () => nowMs }), { status: 200 });
  } catch (error) {
    if (error instanceof ChartmetricBrokerContractError) {
      return Response.json({ code: error.code, message: error.message }, { status: error.httpStatus });
    }
    return Response.json({ code: "CHARTMETRIC_PILOT_PLAN_FAILED" }, { status: 503 });
  }
}
