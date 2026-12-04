// AIRE internal pipeline vocabulary (PRD aire-platform-pipeline-v1, sections 10, 11, 13, 14).
// These are AIRE-local execution names. They are not a cross-product contract: Prestige Nexus
// remains the canonical identity, classification and evidence authority, and any future
// cross-product intake contract must be versioned by Nexus first.
import { ENTITY_TYPES, ORIGINATING_PRODUCTS, PROVIDER_ALLOWANCES } from "../nexus/contracts.ts";

export const PIPELINE_ROUTE_VERSION = "aire-pipeline-route-v1";

export type EntityType = (typeof ENTITY_TYPES)[number];
export type OriginatingProduct = (typeof ORIGINATING_PRODUCTS)[number];
// The Nexus research contract's provider classes plus AIRE's structured event providers. Structured
// providers are execution resources inside AIRE; they are not a Nexus contract provider class, so
// their evidence cannot be handed to Nexus until Nexus versions a contract for it.
export const STRUCTURED_EVENT_PROVIDERS = ["TICKETMASTER"] as const;
export type StructuredEventProvider = (typeof STRUCTURED_EVENT_PROVIDERS)[number];
export const PIPELINE_PROVIDER_ALLOWANCES = [...PROVIDER_ALLOWANCES, ...STRUCTURED_EVENT_PROVIDERS] as const;
export type ProviderAllowance = (typeof PIPELINE_PROVIDER_ALLOWANCES)[number];

export const OBSERVATION_KINDS = ["SOURCE_URL", "EVENT_CANDIDATE", "ENTITY_MENTION", "PROVIDER_RECORD", "EXPANSION_CANDIDATE"] as const;
export type ObservationKind = (typeof OBSERVATION_KINDS)[number];

// Section 11.2: what kind of source/evidence this is, which bounds what it can support.
export const SOURCE_CLASSES = [
  "PROVIDER_API", "OFFICIAL_FIRST_PARTY_PAGE", "OFFICIAL_FEED", "OFFICIAL_PDF", "PUBLIC_CONTACT",
  "SECONDARY_PUBLIC_WEB", "LEGAL_REGISTRY", "COMMERCIAL_PEOPLE_PROVIDER", "AI_DERIVED", "OPERATOR_SUPPLIED",
] as const;
export type SourceClass = (typeof SOURCE_CLASSES)[number];

export const IDENTITY_STATES = ["CANONICAL_MATCH", "CANDIDATE_MATCH", "AMBIGUOUS", "UNRESOLVED", "DUPLICATE_OBSERVATION"] as const;
export type IdentityState = (typeof IDENTITY_STATES)[number];

// Section 13: machine-readable next action. Classification authorises work; it performs none.
export const NEXT_ACTIONS = [
  "STOP", "NO_ACTION", "IDENTITY_REVIEW", "ENTITY_CLASSIFICATION", "SOURCE_DISCOVERY", "WEBSITE_RESOLUTION",
  "EVENT_DISCOVERY", "RESOURCES_REVIEW", "RESOURCES_CREATE_LISTING", "COMMERCIAL_CLASSIFICATION",
  "COMMERCIAL_RESEARCH", "BUYER_RESEARCH", "HUMAN_REVIEW", "COMMUNICATION_READY", "DEFER",
] as const;
export type NextAction = (typeof NEXT_ACTIONS)[number];

export const WORK_PURPOSES = [
  "SOURCE_DISCOVERY", "EVENT_PROVIDER_DISCOVERY", "WEBSITE_RESOLUTION", "ENTITY_CLASSIFICATION", "IDENTITY_REVIEW",
  "LEGAL_IDENTITY_RESEARCH", "COMMERCIAL_RESEARCH", "BUYER_RESEARCH",
] as const;
export type WorkPurpose = (typeof WORK_PURPOSES)[number];

export const WORK_STATES = ["QUEUED", "LEASED", "SUCCEEDED", "NO_FURTHER_ACTION", "HELD", "STOPPED", "DEAD", "CANCELLED"] as const;
export type WorkState = (typeof WORK_STATES)[number];

// Paid or credentialed providers stay off unless separately authorised. The database also holds
// any work naming them, so this list is a second, not the only, guard.
export const PAID_PROVIDERS: ReadonlySet<ProviderAllowance> = new Set(["GOOGLE_PLACES", "APOLLO", "OPENAI"]);
export const ZERO_COST_PROVIDERS: ReadonlySet<ProviderAllowance> = new Set(["PUBLIC_WEB"]);
// Phase 2: deterministic verified first-party crawling. Phase 3 adds structured-provider event
// discovery, which the database still holds (PROVIDER_NOT_ACTIVATED) until providers are activated.
export const EXECUTABLE_PURPOSES: ReadonlySet<WorkPurpose> = new Set(["SOURCE_DISCOVERY", "EVENT_PROVIDER_DISCOVERY"]);

// Hard ceilings for any expansion budget, aligned with the existing bounded discovery loop
// (PHASE3B: at most two hops).
export const EXPANSION_HARD_LIMITS = Object.freeze({ maxDepth: 2, maxSpawned: 100, maxRequests: 2000, maxPages: 1000, maxBytes: 200_000_000 });

export type ExternalRef = { system: string; id: string };

export type EntityDisposition = {
  kind: EntityType;
  businessType: string | null;
  roles: string[];
  authority: "NEXUS_CANONICAL" | "AIRE_PROPOSED" | "UNRESOLVED";
  confidence: "HIGH" | "MEDIUM" | "LOW" | "NONE";
  evidenceRefs: string[];
};

export type ProductDisposition = { disposition: "RELEVANT_CANDIDATE" | "NOT_APPLICABLE" | "UNASSESSED"; reason: string };
export type ProductDispositions = Partial<Record<"event_suite_resources" | "last_train_home" | "ticket_report" | "prestige_global" | "event_suite_commercial", ProductDisposition>>;

export type CommercialDisposition = {
  relationship: "UNKNOWN" | "PROSPECT" | "CUSTOMER" | "PARTNER" | "COMPETITOR" | "FIRST_PARTY";
  fit: "UNASSESSED" | "RELEVANT" | "NOT_RELEVANT" | "AMBIGUOUS";
  productLenses: string[];
  readiness: "RESEARCH" | "BUYER_RESEARCH" | "REVIEW" | "ENGAGEMENT" | "DEFER" | "STOP" | "NONE";
  lifecycle: "DISCOVERED";
  decisionBasis: "DETERMINISTIC";
  // Commercial fit is not approval and never triggers communication.
  communicationAuthorised: false;
};

export type ObservationInput = {
  idempotencyKey: string;
  originatingProduct: OriginatingProduct;
  observationKind: ObservationKind;
  subjectEntityType: EntityType;
  subjectLabel: string | null;
  canonicalEntityId: string | null;
  externalRefs: ExternalRef[];
  sourceUrl: string | null;
  sourceClass: SourceClass;
  evidenceRefs: string[];
  businessType: string | null;
  roles: string[];
  locality: string | null;
  marketScope: string;
  observedAt: string;
};

export type ExpansionPolicy = {
  marketScope: string;
  allowedEntityTypes: EntityType[];
  maxDepth: number;
  maxSpawned: number;
  maxRequests: number;
  maxPages: number;
  maxBytes: number;
  costCeilingMicroUsd: number;
  // Optional: allowances follow-up work may use (default: the root work's own allowances).
  providerAllowances?: ProviderAllowance[];
};

export type WorkSubmission = {
  idempotencyKey: string;
  purpose: WorkPurpose;
  originatingProduct: OriginatingProduct;
  subjectEntityType: EntityType;
  subjectKey: string;
  subjectLabel: string | null;
  canonicalEntityId: string | null;
  observationId: string | null;
  triggerRef: string | null;
  requestedOutputs: string[];
  providerAllowances: ProviderAllowance[];
  depth: number;
  parentWorkId: string | null;
  expansionBudgetId: string | null;
  expansion: ExpansionPolicy | null;
  requestBudget: number;
  costCeilingMicroUsd: number;
  freshnessHours: number;
  originKey: string | null;
  priority: number;
  maxAttempts: number;
  payload: Record<string, unknown>;
};

export type WorkItem = {
  id: string;
  idempotency_key: string;
  purpose: WorkPurpose;
  originating_product: OriginatingProduct;
  subject_entity_type: EntityType;
  subject_key: string;
  subject_label: string | null;
  canonical_entity_id: string | null;
  observation_id: string | null;
  trigger_ref: string | null;
  requested_outputs: string[];
  provider_allowances: ProviderAllowance[];
  expansion_budget_id: string | null;
  depth: number;
  parent_work_id: string | null;
  request_budget: number;
  freshness_hours: number;
  origin_key: string | null;
  priority: number;
  payload: Record<string, unknown>;
  state: WorkState;
  attempt_count: number;
  max_attempts: number;
  lease_owner: string | null;
  lease_expires_at: string | null;
  checkpoint: Record<string, unknown> | null;
};

export type WorkUsage = { requests: number; pages: number; bytes: number; costMicroUsd: number };

export type WorkOutcome =
  | { kind: "SUCCEEDED" | "NO_FURTHER_ACTION"; resultRef?: string | null; resultSummary?: Record<string, unknown>; usage: WorkUsage }
  | { kind: "HELD"; holdReason: string; errorCode?: string; error?: string; resultSummary?: Record<string, unknown>; usage: WorkUsage }
  | { kind: "RETRY"; errorCode: string; error: string; retryNotBefore?: string | null; usage: WorkUsage }
  | { kind: "FAILED"; errorCode: string; error: string; resultSummary?: Record<string, unknown>; usage: WorkUsage };

export class PipelineInputError extends Error {
  readonly code: string;
  constructor(code: string, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
  }
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], code: string): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) throw new PipelineInputError(code, String(value));
  return value as T;
}
function optionalText(value: unknown, max: number, code: string): string | null {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || value.trim().length > max) throw new PipelineInputError(code);
  return value.trim();
}
function textList(value: unknown, maxItems: number, maxLength: number, code: string): string[] {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > maxItems) throw new PipelineInputError(code);
  return value.map((item) => {
    if (typeof item !== "string" || !item.trim() || item.length > maxLength) throw new PipelineInputError(code);
    return item.trim();
  });
}
function httpsUrl(value: unknown, code: string): string | null {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || value.length > 2048) throw new PipelineInputError(code);
  let parsed: URL;
  try { parsed = new URL(value); } catch { throw new PipelineInputError(code); }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) throw new PipelineInputError(code);
  parsed.hash = "";
  return parsed.toString();
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function validateObservation(input: unknown): ObservationInput {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new PipelineInputError("PIPELINE_OBSERVATION_INVALID");
  const v = input as Record<string, unknown>;
  // AI or model permissions never ride on an observation; AI needs an explicit workflow policy.
  for (const key of ["model", "ai", "allowAi", "allowModel", "sendMessage", "communication"]) {
    if (key in v) throw new PipelineInputError("PIPELINE_OBSERVATION_FIELD_NOT_ALLOWED", key);
  }
  const idempotencyKey = optionalText(v.idempotencyKey, 200, "PIPELINE_IDEMPOTENCY_KEY_INVALID");
  if (!idempotencyKey || idempotencyKey.length < 8) throw new PipelineInputError("PIPELINE_IDEMPOTENCY_KEY_INVALID");
  const canonicalEntityId = optionalText(v.canonicalEntityId, 36, "PIPELINE_CANONICAL_ID_INVALID");
  if (canonicalEntityId && !UUID.test(canonicalEntityId)) throw new PipelineInputError("PIPELINE_CANONICAL_ID_INVALID");
  const refs = v.externalRefs == null ? [] : v.externalRefs;
  if (!Array.isArray(refs) || refs.length > 10) throw new PipelineInputError("PIPELINE_EXTERNAL_REFS_INVALID");
  const externalRefs = refs.map((ref) => {
    const r = ref as Record<string, unknown>;
    const system = optionalText(r?.system, 64, "PIPELINE_EXTERNAL_REFS_INVALID");
    const id = optionalText(r?.id, 256, "PIPELINE_EXTERNAL_REFS_INVALID");
    if (!system || !id || !/^[a-z0-9_.-]+$/i.test(system)) throw new PipelineInputError("PIPELINE_EXTERNAL_REFS_INVALID");
    return { system: system.toLowerCase(), id };
  });
  const observedAt = optionalText(v.observedAt, 40, "PIPELINE_OBSERVED_AT_INVALID") ?? new Date().toISOString();
  if (Number.isNaN(Date.parse(observedAt))) throw new PipelineInputError("PIPELINE_OBSERVED_AT_INVALID");
  return {
    idempotencyKey,
    originatingProduct: oneOf(v.originatingProduct, ORIGINATING_PRODUCTS, "PIPELINE_ORIGINATING_PRODUCT_INVALID"),
    observationKind: oneOf(v.observationKind, OBSERVATION_KINDS, "PIPELINE_OBSERVATION_KIND_INVALID"),
    subjectEntityType: oneOf(v.subjectEntityType ?? "UNKNOWN", ENTITY_TYPES, "PIPELINE_ENTITY_TYPE_INVALID"),
    subjectLabel: optionalText(v.subjectLabel, 300, "PIPELINE_SUBJECT_LABEL_INVALID"),
    canonicalEntityId,
    externalRefs,
    sourceUrl: httpsUrl(v.sourceUrl, "PIPELINE_SOURCE_URL_INVALID"),
    sourceClass: oneOf(v.sourceClass, SOURCE_CLASSES, "PIPELINE_SOURCE_CLASS_INVALID"),
    evidenceRefs: textList(v.evidenceRefs, 50, 512, "PIPELINE_EVIDENCE_REFS_INVALID"),
    businessType: optionalText(v.businessType, 80, "PIPELINE_BUSINESS_TYPE_INVALID")?.toUpperCase() ?? null,
    roles: textList(v.roles, 12, 80, "PIPELINE_ROLES_INVALID").map((role) => role.toUpperCase()),
    locality: optionalText(v.locality, 120, "PIPELINE_LOCALITY_INVALID"),
    marketScope: optionalText(v.marketScope, 80, "PIPELINE_MARKET_SCOPE_INVALID") ?? "GB",
    observedAt: new Date(observedAt).toISOString(),
  };
}

export function validateExpansionPolicy(input: unknown): ExpansionPolicy {
  const v = (input ?? {}) as Record<string, unknown>;
  const int = (value: unknown, min: number, max: number, code: string) => {
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw new PipelineInputError(code, String(value));
    return value;
  };
  const allowedEntityTypes = textList(v.allowedEntityTypes, 6, 20, "PIPELINE_EXPANSION_ENTITY_TYPES_INVALID")
    .map((type) => oneOf(type, ENTITY_TYPES, "PIPELINE_EXPANSION_ENTITY_TYPES_INVALID"));
  if (!allowedEntityTypes.length) throw new PipelineInputError("PIPELINE_EXPANSION_ENTITY_TYPES_INVALID");
  return {
    marketScope: optionalText(v.marketScope, 80, "PIPELINE_MARKET_SCOPE_INVALID") ?? "GB",
    allowedEntityTypes,
    maxDepth: int(v.maxDepth, 0, EXPANSION_HARD_LIMITS.maxDepth, "PIPELINE_EXPANSION_DEPTH_INVALID"),
    maxSpawned: int(v.maxSpawned, 0, EXPANSION_HARD_LIMITS.maxSpawned, "PIPELINE_EXPANSION_SPAWN_INVALID"),
    maxRequests: int(v.maxRequests, 1, EXPANSION_HARD_LIMITS.maxRequests, "PIPELINE_EXPANSION_REQUESTS_INVALID"),
    maxPages: int(v.maxPages, 1, EXPANSION_HARD_LIMITS.maxPages, "PIPELINE_EXPANSION_PAGES_INVALID"),
    maxBytes: int(v.maxBytes, 1, EXPANSION_HARD_LIMITS.maxBytes, "PIPELINE_EXPANSION_BYTES_INVALID"),
    // Cost ceiling stays zero while paid providers are disabled.
    costCeilingMicroUsd: int(v.costCeilingMicroUsd ?? 0, 0, 0, "PIPELINE_EXPANSION_COST_NOT_AUTHORISED"),
  };
}

export const DEFAULT_EXPANSION_POLICY: ExpansionPolicy = Object.freeze({
  marketScope: "GB",
  allowedEntityTypes: ["VENUE", "ORGANISATION", "CREATIVE_ENTITY", "PLACE"] as EntityType[],
  maxDepth: 1,
  maxSpawned: 10,
  maxRequests: 200,
  maxPages: 60,
  maxBytes: 30_000_000,
  costCeilingMicroUsd: 0,
}) as ExpansionPolicy;
