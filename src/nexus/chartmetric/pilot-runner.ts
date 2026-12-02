import {
  NEXUS_MAX_AGE_SECONDS,
  NEXUS_MAX_BODY_BYTES,
  parseNexusEnvelope,
  verifyNexusSignature,
} from "../transport.ts";
import {
  CHARTMETRIC_BROKER_CONTRACTS,
  type ChartmetricBrokerResult,
} from "./contracts.ts";
import {
  CHARTMETRIC_PILOT_MAX_APPROVED_CREDITS,
  type ChartmetricPilotPlannedPage,
  type ChartmetricPilotResult,
} from "./pilot.ts";
import { executeChartmetricBrokerRequest, type ChartmetricBrokerOptions } from "./broker.ts";
import { createAireChartmetricTransport } from "./transport.ts";

export const CHARTMETRIC_PILOT_EXECUTION_CONTRACT = "aire.chartmetric-cost-pilot-execution.v1" as const;

export interface ChartmetricPilotOperatorAttestation {
  adoptionEvidenceRef: string;
  providerStatusEvidenceRef: string;
  tariffAttestationRef: string;
  recipientAttestationRefs: Record<string, string>;
  operatorId: string;
  observedAt: string;
}

export interface ChartmetricPilotExecutionReceipt {
  contractVersion: typeof CHARTMETRIC_PILOT_EXECUTION_CONTRACT;
  pilotId: string;
  status: "QUALIFIED_DORMANT" | "DENIED_PRE_NETWORK" | "COMPLETED" | "STOPPED";
  networkCalls: number;
  requestsAttempted: number;
  requestsCompleted: number;
  creditsReserved: number;
  creditsCharged: number;
  creditsConservativelyAccounted: number;
  remainingApprovedCredits: number;
  reasonCode: string | null;
  operatorId: string;
  attestations: ChartmetricPilotOperatorAttestation;
  items: Array<{
    receiptId: string;
    subjectId: string;
    recipientId: string;
    endpointFamily: string;
    endpointId: string;
    status: ChartmetricBrokerResult["status"];
    reasonCode: string | null;
    cacheKeySha256: string;
    creditsReserved: number;
    creditsCharged: number;
    creditsConservativelyAccounted: number;
    liveHttpCalls: number;
    authHttpCalls: number;
  }>;
}

const P = "CHARTMETRIC_PILOT";
function hold(reasonCode: string): Error & { code: string } {
  return Object.assign(new Error(reasonCode), { code: reasonCode });
}

type PilotRecipientBinding = Record<string, { tenantId: string; recipientId: string }>;

function configuredRecipientBindings(env: Record<string, string | undefined>): PilotRecipientBinding | null {
  const raw = env.AIRE_CHARTMETRIC_PILOT_RECIPIENTS?.trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const bindings: PilotRecipientBinding = {};
    for (const [subjectId, value] of Object.entries(parsed)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) return null;
      const row = value as Record<string, unknown>;
      if (typeof row.tenantId !== "string" || !row.tenantId.trim()
        || typeof row.recipientId !== "string" || !row.recipientId.trim()) return null;
      bindings[subjectId] = { tenantId: row.tenantId.trim(), recipientId: row.recipientId.trim() };
    }
    return bindings;
  } catch {
    return null;
  }
}

function eligiblePages(plan: ChartmetricPilotResult): ChartmetricPilotPlannedPage[] {
  return plan.pages.filter((page) =>
    page.endpointExecution === "BROKER_SHAPE_QUALIFIED"
    && page.operation !== null
    && page.brokerParams !== null);
}

export function qualifyChartmetricCostPilotExecution(
  plan: ChartmetricPilotResult,
  attestations: ChartmetricPilotOperatorAttestation,
): {
  pages: ChartmetricPilotPlannedPage[];
  endpointCredits: number;
  tokenExchangeCredits: number;
  combinedCredits: number;
  held: Array<{ pageId: string; subjectId: string; reasonCode: string }>;
} {
  if (plan.status !== "PLANNED_DORMANT_NO_NETWORK") throw hold(`${P}_PLAN_STATUS_INVALID`);
  if (!plan.pilotId || !attestations.adoptionEvidenceRef.trim()) throw hold(`${P}_ADOPTION_ATTESTATION_REQUIRED`);
  if (!attestations.providerStatusEvidenceRef.trim()) throw hold(`${P}_PROVIDER_STATUS_ATTESTATION_REQUIRED`);
  if (!attestations.tariffAttestationRef.trim()) throw hold(`${P}_TARIFF_ATTESTATION_REQUIRED`);
  if (!attestations.operatorId.trim()) throw hold(`${P}_OPERATOR_REQUIRED`);
  if (!Number.isFinite(Date.parse(attestations.observedAt))) throw hold(`${P}_ATTESTATION_DATE_INVALID`);
  if (!attestations.providerStatusEvidenceRef.startsWith("owner:") &&
    !attestations.providerStatusEvidenceRef.startsWith("custodian:") &&
    !attestations.providerStatusEvidenceRef.startsWith("verified-runtime:")) {
    throw hold(`${P}_PROVIDER_STATUS_EVIDENCE_INVALID`);
  }
  const held: Array<{ pageId: string; subjectId: string; reasonCode: string }> = [];
  const pages = eligiblePages(plan);
  for (const subject of plan.bySubject) {
    const ref = attestations.recipientAttestationRefs[subject.subjectId];
    if (subject.recipientEntitlementStatus !== "CONFIRMED" || !ref) {
      held.push({ pageId: "subject", subjectId: subject.subjectId, reasonCode: `${P}_RECIPIENT_NOT_CONFIRMED` });
    }
  }
  for (const page of plan.pages) {
    if (page.endpointExecution !== "BROKER_SHAPE_QUALIFIED" || page.operation === null || page.brokerParams === null) {
      held.push({ pageId: page.receiptId, subjectId: page.subjectId, reasonCode: `${P}_OFFLINE_FAMILY_NOT_EXECUTABLE` });
      continue;
    }
    if (page.tariff.rateBasis !== "PROVIDER_CONFIRMED" || page.tariff.conditional) {
      held.push({ pageId: page.receiptId, subjectId: page.subjectId, reasonCode: `${P}_TARIFF_NOT_CONFIRMED` });
    }
  }
  const blockingHeld = held.filter((item) =>
    item.reasonCode !== `${P}_OFFLINE_FAMILY_NOT_EXECUTABLE`);
  if (blockingHeld.length) {
    const error = hold(blockingHeld[0]!.reasonCode);
    Object.assign(error, { held: blockingHeld });
    throw error;
  }
  if (pages.length && plan.accounting.tokenExchange.maxExchanges < 1) {
    throw hold(`${P}_TOKEN_EXCHANGE_BOUND_REQUIRED`);
  }
  if (plan.accounting.tokenExchange.maxExchanges > 1) {
    throw hold(`${P}_TOKEN_EXCHANGE_BOUND_EXCEEDED`);
  }
  if (plan.accounting.tokenExchange.rateBasis !== "PROVIDER_CONFIRMED"
    && plan.accounting.tokenExchange.rateBasis !== "OWNER_COMBINED_CAP") {
    throw hold(`${P}_TOKEN_TARIFF_NOT_CONFIRMED`);
  }
  const endpointCredits = pages.reduce((sum, page) => sum + page.tariff.credits, 0);
  const tokenExchangeCredits = plan.accounting.tokenExchange.creditsPerExchange * plan.accounting.tokenExchange.maxExchanges;
  const tokenFailureRiskCredits = pages.length ? Math.max(tokenExchangeCredits, 1) : 0;
  const combinedCredits = endpointCredits + tokenFailureRiskCredits;
  if (combinedCredits > CHARTMETRIC_PILOT_MAX_APPROVED_CREDITS || plan.totals.maxCredits > CHARTMETRIC_PILOT_MAX_APPROVED_CREDITS) {
    throw hold(`${P}_COMBINED_220_CAP_EXCEEDED`);
  }
  return { pages, endpointCredits, tokenExchangeCredits, combinedCredits, held };
}

export function isChartmetricPilotLiveEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.AIRE_CHARTMETRIC_PILOT_LIVE_ENABLED?.trim().toLowerCase() === "true";
}

export async function executeChartmetricCostPilotProbes(
  plan: ChartmetricPilotResult,
  input: {
    attestations: ChartmetricPilotOperatorAttestation;
    execute: boolean;
    options: ChartmetricBrokerOptions;
  },
): Promise<ChartmetricPilotExecutionReceipt> {
  const qualification = qualifyChartmetricCostPilotExecution(plan, input.attestations);
  const base = {
    contractVersion: CHARTMETRIC_PILOT_EXECUTION_CONTRACT,
    pilotId: plan.pilotId,
    networkCalls: 0,
    requestsAttempted: 0,
    requestsCompleted: 0,
    creditsReserved: 0,
    creditsCharged: 0,
    creditsConservativelyAccounted: 0,
    remainingApprovedCredits: CHARTMETRIC_PILOT_MAX_APPROVED_CREDITS,
    operatorId: input.attestations.operatorId,
    attestations: input.attestations,
    items: [] as ChartmetricPilotExecutionReceipt["items"],
  };
  if (!input.execute || !isChartmetricPilotLiveEnabled(input.options.env ?? process.env)) {
    return {
      ...base,
      status: "QUALIFIED_DORMANT",
      remainingApprovedCredits: CHARTMETRIC_PILOT_MAX_APPROVED_CREDITS - qualification.combinedCredits,
      reasonCode: !input.execute ? "EXECUTION_NOT_REQUESTED" : "PILOT_LIVE_SWITCH_DISABLED",
    };
  }
  const recipientBindings = configuredRecipientBindings(input.options.env ?? process.env);
  if (!recipientBindings) {
    return { ...base, status: "DENIED_PRE_NETWORK", reasonCode: "CHARTMETRIC_RUNTIME_RECIPIENT_BINDINGS_NOT_CONFIGURED" };
  }
  for (const page of qualification.pages) {
    const binding = recipientBindings[page.subjectId];
    if (!binding || binding.tenantId !== page.tenantId || binding.recipientId !== page.recipientId) {
      return { ...base, status: "DENIED_PRE_NETWORK", reasonCode: `${P}_RECIPIENT_BINDING_MISMATCH` };
    }
  }
  if (!input.options.env?.CHARTMETRIC_REFRESH_TOKEN?.trim()) {
    return { ...base, status: "DENIED_PRE_NETWORK", reasonCode: "CHARTMETRIC_RUNTIME_CREDENTIAL_NOT_CONFIGURED" };
  }
  const status = await input.options.store.readStatus(new Date(input.options.now?.() ?? Date.now()).toISOString());
  if (!status.allowance.enabled || status.allowance.creditsRemaining < qualification.combinedCredits) {
    return { ...base, status: "DENIED_PRE_NETWORK", reasonCode: `${P}_DURABLE_ALLOWANCE_INSUFFICIENT` };
  }
  if (status.allowance.maxCredits > CHARTMETRIC_PILOT_MAX_APPROVED_CREDITS) {
    return { ...base, status: "DENIED_PRE_NETWORK", reasonCode: `${P}_DURABLE_ALLOWANCE_EXCEEDS_220` };
  }
  const token = input.options.env?.CHARTMETRIC_REFRESH_TOKEN?.trim();
  const nowIso = new Date(input.options.now?.() ?? Date.now()).toISOString();
  const pilotScope = `PRIVATE_TENANT:ai_revenue_engine:chartmetric-pilot:${plan.pilotId}`;
  const authIdempotencyKey = `${plan.pilotId}:${input.attestations.operatorId}:auth:v1`;
  const authCacheKey = createHash("sha256")
    .update(`chartmetric-pilot-auth:${plan.pilotId}:${input.attestations.operatorId}`)
    .digest("hex");
  const auth = await input.options.store.reserve({
    idempotencyKey: authIdempotencyKey,
    cacheKeySha256: authCacheKey,
    isolationScope: pilotScope,
    originatingProduct: "ai_revenue_engine",
    tenantScopeId: plan.pilotId,
    intendedUse: "INTERNAL_RESEARCH_ANALYSIS",
    operation: "PILOT_AUTH_TOKEN_EXCHANGE",
    creditsRequested: 1,
    maxAgeHours: 1,
    allowReserveLive: true,
    nowIso,
  });
  if (auth.state === "REPLAYED") return { ...base, status: "STOPPED", reasonCode: `${P}_NO_REPLAY_POLICY` };
  if (auth.state !== "RESERVED") {
    return { ...base, status: "DENIED_PRE_NETWORK", reasonCode: `${P}_AUTH_RESERVATION_${auth.state === "DENIED" ? auth.reason : "INVALID"}` };
  }
  const transport = input.options.transport ?? createAireChartmetricTransport({
    refreshToken: token!,
    fetcher: input.options.fetcher,
    now: input.options.now,
  });
  let remaining = CHARTMETRIC_PILOT_MAX_APPROVED_CREDITS;
  let firstTokenUse = true;
  let authSettled = false;
  for (const page of qualification.pages) {
    if (remaining < page.tariff.credits) {
      return { ...base, status: "STOPPED", reasonCode: `${P}_COMBINED_CAP_REACHED`, creditsConservativelyAccounted: base.creditsConservativelyAccounted, remainingApprovedCredits: remaining };
    }
    const request = {
      contractVersion: CHARTMETRIC_BROKER_CONTRACTS.REQUEST,
      requestId: page.requestId,
      idempotencyKey: page.idempotencyKey,
      correlationId: page.correlationId,
      originatingProduct: page.originatingProduct,
      intendedUse: page.subjectRole === "PRIVATE_ARTIST" ? "NON_PUBLIC_CLIENT_WORKSPACE" : "INTERNAL_RESEARCH_ANALYSIS",
      licenceConfirmed: true,
      tenantScope: { isolationMode: "PRIVATE_TENANT_ONLY", tenantId: page.tenantId },
      operation: page.operation!,
      params: page.brokerParams!,
      cachePolicy: { maxAgeHours: 168, allowCachedReadWhenLiveDisabled: false },
      gates: {
        discoveryTariffApproved: false,
        statPathConfirmed: page.operation === "ARTIST_FAN_STAT",
        premiumEntitlementConfirmed: page.tariff.tier === "PREMIUM" && page.tariff.rateBasis === "PROVIDER_CONFIRMED",
      },
      requestedBy: { actorType: "OPERATOR", actorId: input.attestations.operatorId },
      createdAt: new Date(input.options.now?.() ?? Date.now()).toISOString(),
    };
    base.requestsAttempted += 1;
    const result = await executeChartmetricBrokerRequest(request, { ...input.options, transport });
    const conservative = result.status === "CACHED" || result.usage.liveHttpCalls === 0
      ? 0
      : Math.max(result.usage.creditsCharged, result.usage.creditsReserved);
    base.networkCalls += result.usage.liveHttpCalls + result.usage.authHttpCalls;
    base.creditsReserved += result.usage.creditsReserved;
    base.creditsCharged += result.usage.creditsCharged;
    base.creditsConservativelyAccounted += conservative;
    remaining -= conservative;
    base.remainingApprovedCredits = remaining;
    base.items.push({
      receiptId: page.receiptId,
      subjectId: page.subjectId,
      recipientId: page.recipientId,
      endpointFamily: page.endpointFamily,
      endpointId: page.endpointId,
      status: result.status,
      reasonCode: result.reasonCode,
      cacheKeySha256: result.cacheKeySha256,
      creditsReserved: result.usage.creditsReserved,
      creditsCharged: result.usage.creditsCharged,
      creditsConservativelyAccounted: conservative,
      liveHttpCalls: result.usage.liveHttpCalls,
      authHttpCalls: result.usage.authHttpCalls,
    });
    if (firstTokenUse && result.status !== "CACHED" && result.status !== "DENIED") {
      firstTokenUse = false;
      {
        const authCharge = Math.max(
          qualification.tokenExchangeCredits,
          result.status === "FAILED" || result.status === "UNAVAILABLE" ? 1 : 0,
        );
        await input.options.store.settle({
          reservationId: auth.reservationId,
          outcome: result.status === "COMPLETED" ? "CONSUMED" : "FAILED",
          creditsCharged: authCharge,
          costMicroUsd: authCharge * auth.costPerCreditMicroUsd,
          errorCode: result.reasonCode,
          nowIso: new Date(input.options.now?.() ?? Date.now()).toISOString(),
        });
        base.creditsCharged += authCharge;
        base.creditsConservativelyAccounted += authCharge;
        remaining -= authCharge;
        base.remainingApprovedCredits = remaining;
      }
      authSettled = true;
    }
    if (result.reasonCode === "IDEMPOTENT_REPLAY" || result.reasonCode === "PRIOR_REQUEST_FAILED") {
      if (!authSettled) {
        await input.options.store.settle({
          reservationId: auth.reservationId,
          outcome: "RELEASED",
          creditsCharged: 0,
          costMicroUsd: 0,
          errorCode: result.reasonCode,
          nowIso: new Date(input.options.now?.() ?? Date.now()).toISOString(),
        });
      }
      return { ...base, status: "STOPPED", reasonCode: `${P}_NO_REPLAY_POLICY` };
    }
    if (!authSettled) {
      await input.options.store.settle({
        reservationId: auth.reservationId,
        outcome: "RELEASED",
        creditsCharged: 0,
        costMicroUsd: 0,
        errorCode: "NO_DATA_ATTEMPT",
        nowIso: new Date(input.options.now?.() ?? Date.now()).toISOString(),
      });
    }
    if (result.status === "COMPLETED" || result.status === "CACHED") {
      base.requestsCompleted += 1;
      continue;
    }
    if (!authSettled) {
      await input.options.store.settle({
        reservationId: auth.reservationId,
        outcome: "RELEASED",
        creditsCharged: 0,
        costMicroUsd: 0,
        errorCode: result.reasonCode,
        nowIso: new Date(input.options.now?.() ?? Date.now()).toISOString(),
      });
    }
    return { ...base, status: "STOPPED", reasonCode: result.reasonCode ?? `${P}_REQUEST_STOPPED` };
  }
  return {
    ...base,
    status: "COMPLETED",
    creditsConservativelyAccounted: base.creditsConservativelyAccounted,
    remainingApprovedCredits: base.remainingApprovedCredits,
    reasonCode: null,
  };
}

async function boundedBody(request: Request): Promise<string> {
  const length = request.headers.get("content-length");
  if (length && Number(length) > NEXUS_MAX_BODY_BYTES) throw new Error("NEXUS_PAYLOAD_TOO_LARGE");
  if (!request.body) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let body = "";
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.byteLength;
    if (size > NEXUS_MAX_BODY_BYTES) {
      await reader.cancel();
      throw new Error("NEXUS_PAYLOAD_TOO_LARGE");
    }
    body += decoder.decode(chunk.value, { stream: true });
  }
  return body + decoder.decode();
}

function signedFailure(request: Request, rawBody: string, secret: string, nowMs: number): Response | null {
  if (!secret) return Response.json({ code: "NEXUS_HMAC_SECRET_NOT_CONFIGURED" }, { status: 503 });
  const timestamp = request.headers.get("x-nexus-timestamp");
  const signature = request.headers.get("x-nexus-signature");
  if (!signature) return Response.json({ code: "NEXUS_SIGNATURE_REQUIRED" }, { status: 401 });
  if (!timestamp || !Number.isInteger(Number(timestamp))) return Response.json({ code: "NEXUS_TIMESTAMP_INVALID" }, { status: 401 });
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > NEXUS_MAX_AGE_SECONDS) return Response.json({ code: "NEXUS_TIMESTAMP_EXPIRED" }, { status: 401 });
  if (!verifyNexusSignature(signature, timestamp, rawBody, secret, nowMs)) return Response.json({ code: "NEXUS_SIGNATURE_INVALID" }, { status: 401 });
  return null;
}

export async function handleChartmetricPilotOperatorRequest(
  request: Request,
  input: {
    secret: string;
    plan: ChartmetricPilotResult | ((payload: Record<string, unknown>) => ChartmetricPilotResult);
    options: ChartmetricBrokerOptions;
    execute: boolean;
  },
): Promise<Response> {
  const nowMs = input.options.now?.() ?? Date.now();
  let rawBody: string;
  try {
    rawBody = await boundedBody(request);
  } catch (error) {
    return Response.json({ code: error instanceof Error && error.message === "NEXUS_PAYLOAD_TOO_LARGE"
      ? "NEXUS_PAYLOAD_TOO_LARGE"
      : "NEXUS_BODY_READ_FAILED" }, { status: 400 });
  }
  const authFailure = signedFailure(request, rawBody, input.secret, nowMs);
  if (authFailure) return authFailure;
  let envelope: Record<string, unknown>;
  try {
    envelope = parseNexusEnvelope(rawBody);
  } catch {
    return Response.json({ code: "NEXUS_ENVELOPE_INVALID" }, { status: 400 });
  }
  const attestationsValue = envelope.attestations;
  if (!attestationsValue || typeof attestationsValue !== "object" || Array.isArray(attestationsValue)) {
    return Response.json({ code: "CHARTMETRIC_PILOT_ATTESTATIONS_REQUIRED" }, { status: 422 });
  }
  try {
    const plan = typeof input.plan === "function" ? input.plan(envelope) : input.plan;
    const result = await executeChartmetricCostPilotProbes(plan, {
      attestations: attestationsValue as ChartmetricPilotOperatorAttestation,
      execute: input.execute,
      options: input.options,
    });
    return Response.json(result, {
      status: result.status === "COMPLETED" || result.status === "QUALIFIED_DORMANT" ? 200 : 409,
    });
  } catch (error) {
    const code = error instanceof Error && "code" in error && typeof error.code === "string"
      ? error.code
      : "CHARTMETRIC_PILOT_OPERATOR_FAILED";
    return Response.json({ code }, { status: 409 });
  }
}
import { createHash } from "node:crypto";
