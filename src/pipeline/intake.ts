// Incoming entity classification and routing: validate -> reuse identity/evidence -> route ->
// record the observation -> submit at most one bounded work item. Recording an observation never
// creates a prospect, account, contact, opportunity or communication.
import { createHash } from "node:crypto";
import { validateObservation, type ExpansionPolicy, type ObservationInput, type WorkSubmission } from "./contracts.ts";
import { candidateSubjectKeys, resolveIdentity } from "./identity.ts";
import { routeObservation, type RevisitIntent, type RouteDecision } from "./routing.ts";
import type { PipelineStore, RecordResult, SubmitResult } from "./store.ts";

export type ExpansionContext = {
  expansionBudgetId: string;
  parentWorkId: string;
  depth: number;
  expansionMaxDepth: number;
  acceptanceRun?: string | null;
};

/** What the store already holds for a subject, for the Nexus research lane. */
export type SubjectHistory = {
  work(subjectKey: string): Promise<Array<{ workId: string; type: string }>>;
  keysFor(sourceUrl: string): Promise<string[]>;
};

export type IntakeResult = {
  // Set when the work that answers this request is research of the site as a different kind of subject.
  heldBehindType?: string;
  observationId: string;
  observationOutcome: RecordResult["outcome"];
  subjectKey: string;
  identityState: string;
  nextAction: string;
  nextActionReason: string;
  decision: RouteDecision;
  work: SubmitResult | null;
};

// An operator-supplied subject. The key is stable per operator and content, so resubmitting the
// same form replays the earlier decision instead of creating new work.
export function operatorObservation(body: Record<string, unknown>, userId: string) {
  const token = (value: string) => value.trim().toUpperCase().replace(/[\s-]+/g, "_");
  const roles = Array.isArray(body.roles) ? body.roles : typeof body.roles === "string" ? body.roles.split(",") : [];
  const fields = {
    subjectLabel: body.subjectLabel, sourceUrl: body.sourceUrl || null, subjectEntityType: body.subjectEntityType || "UNKNOWN",
    businessType: typeof body.businessType === "string" && body.businessType.trim() ? token(body.businessType) : null,
    roles: roles.filter((role): role is string => typeof role === "string" && Boolean(role.trim())).map(token),
    locality: body.locality || null, marketScope: body.marketScope || "GB",
  };
  const fingerprint = createHash("sha256").update(JSON.stringify(fields)).digest("hex").slice(0, 32);
  return {
    ...fields,
    idempotencyKey: `operator:${userId}:${fingerprint}`,
    originatingProduct: "ai_revenue_engine",
    observationKind: "SOURCE_URL",
    sourceClass: fields.sourceUrl ? "OPERATOR_SUPPLIED" : "SECONDARY_PUBLIC_WEB",
    evidenceRefs: [`operator-intake:${fingerprint}`],
  };
}

// A root submission may narrow its expansion budget below the default (a signed Nexus research job
// carries its own bounds). It never widens it: the database budget and hard limits still apply.
export async function intakeObservation(
  input: unknown,
  store: PipelineStore,
  expansion?: ExpansionContext,
  rootPolicy?: ExpansionPolicy,
  acceptanceRun?: string | null,
  narrowedExtractors?: readonly string[] | null,
  revisit?: RevisitIntent | null,
  declaredSubjectType?: string | null,
  history?: SubjectHistory,
): Promise<IntakeResult> {
  const observation: ObservationInput = validateObservation(input);
  const priorKeys = history && observation.sourceUrl ? await history.keysFor(observation.sourceUrl) : [];
  const keys = [...priorKeys, ...candidateSubjectKeys(observation)].slice(0, 20);
  const lookup = await store.lookupIdentity(keys.length ? keys : [`observation:${observation.idempotencyKey}`]);
  const identity = resolveIdentity(observation, lookup, priorKeys);
  // Identity lookup reports the kind a subject was FIRST recorded as. What matters is the kind it was LAST read as.
  if (history && identity.previousEntityType) {
    identity.previousEntityType = (await history.work(identity.subjectKey))[0]?.type ?? identity.previousEntityType;
  }  const decision = routeObservation(observation, identity, { revisit: revisit ?? null });

  const recorded = await store.recordObservation({
    idempotencyKey: observation.idempotencyKey,
    originatingProduct: observation.originatingProduct,
    observationKind: observation.observationKind,
    subjectEntityType: observation.subjectEntityType,
    subjectKey: identity.subjectKey,
    subjectLabel: observation.subjectLabel,
    canonicalEntityId: identity.canonicalEntityId,
    externalRefs: observation.externalRefs,
    sourceUrl: observation.sourceUrl,
    sourceClass: observation.sourceClass,
    evidenceRefs: observation.evidenceRefs,
    identityState: identity.identityState,
    duplicateOf: identity.duplicateOf,
    entityDisposition: decision.entityDisposition,
    productDispositions: decision.productDispositions,
    commercialDisposition: decision.commercialDisposition,
    nextAction: decision.nextAction,
    nextActionReason: decision.nextActionReason,
    routeVersion: decision.routeVersion,
    observedAt: observation.observedAt,
  });

  // A replay or a concurrently detected duplicate keeps the recorded decision and submits nothing new.
  const effectiveAction = recorded.nextAction;
  let work: SubmitResult | null = null;
  if (recorded.outcome === "CREATED" && effectiveAction === decision.nextAction && decision.work) {
    // A narrowed root reserves no more than its own budget: the claim stops an item whose reservation exceeds the
    // budget's max_requests (EXPANSION_REQUEST_BUDGET_EXHAUSTED) before it fetches anything.
    const root = !expansion && rootPolicy && decision.work.expansion
      ? { ...decision.work, expansion: { ...rootPolicy }, requestBudget: Math.max(1, Math.min(decision.work.requestBudget, rootPolicy.maxRequests)) }
      : decision.work;
    const effectiveRun = expansion?.acceptanceRun ?? acceptanceRun ?? null;
    const baseExtractors = Array.isArray(root.payload.requestedExtractors) ? (root.payload.requestedExtractors as string[]) : null;
    const effectiveExtractors = baseExtractors && narrowedExtractors?.length
      ? baseExtractors.filter((e) => narrowedExtractors.includes(e))
      : baseExtractors;
    const submission: WorkSubmission = {
      ...root,
      ...(effectiveExtractors?.length ? { requestedOutputs: effectiveExtractors } : {}),
      observationId: recorded.observationId,
      ...(expansion ? {
        expansion: null,
        expansionBudgetId: expansion.expansionBudgetId,
        parentWorkId: expansion.parentWorkId,
        depth: expansion.depth,
        priority: Math.max(0, decision.work.priority - 10 * expansion.depth),
      } : {}),
      payload: {
        ...root.payload,
        ...(effectiveExtractors?.length ? { requestedExtractors: effectiveExtractors } : {}),
        expansionMaxDepth: expansion ? expansion.expansionMaxDepth : root.expansion?.maxDepth ?? 0,
        ...(effectiveRun ? { acceptanceRun: effectiveRun } : {}),
        ...(declaredSubjectType ? { declaredSubjectType } : {}),
      },
    };
    work = await store.submitWork(submission);
  }
  let heldBehindType: string | undefined;
  if (history && work && (work.outcome === "DUPLICATE_ACTIVE" || work.outcome === "FRESH_RESULT_EXISTS")) {
    const answering = (await history.work(identity.subjectKey)).find((item) => item.workId === work!.workId);
    if (answering && answering.type !== observation.subjectEntityType) heldBehindType = answering.type;
  }
  return {
    ...(heldBehindType ? { heldBehindType } : {}),
    observationId: recorded.observationId,
    observationOutcome: recorded.outcome,
    subjectKey: identity.subjectKey,
    identityState: recorded.identityState,
    nextAction: effectiveAction,
    nextActionReason: recorded.outcome === "CREATED" && effectiveAction === decision.nextAction ? decision.nextActionReason : "Recorded decision retained.",
    decision,
    work,
  };
}
