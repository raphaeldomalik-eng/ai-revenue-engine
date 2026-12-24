// Signed receiving lane for Prestige Nexus research jobs (nexus.research-job.v1 / nexus.research-job-result.v1,
// Prestige-Nexus#137). Nexus plans the job; AIRE executes it with what already exists here:
//  - the shared Nexus HMAC envelope (src/nexus/transport.ts), as the industry catalogue read uses;
//  - pipeline intake (intakeObservation), whose identity lookup and fresh-result check reuse evidence;
//  - the Slice 3 queue and an expansion budget narrowed to the job's bounds;
//  - the hosted worker (runHostedBatch): deterministic first-party crawling, follow-up expansion, gig
//    registration and the Slice 5 industry catalogue, with stored results replayed instead of re-crawled.
//
// Three actions, all signed, all off unless AIRE_NEXUS_RESEARCH_JOB_ENABLED=true:
//  SUBMIT (default) queues one job; RESULT reads its tree back; RUN executes one bounded hosted batch
//  atomically scoped at claim time (aire_pipeline_claim_work) to the named Nexus acceptanceRun and its
//  permitted follow-up jobs, so unrelated queued or concurrently arriving work can never be claimed.
//  Public web only: paid providers stay disabled by the database, nothing is scheduled, nothing is
//  published and no canonical identity is asserted (Nexus decides identity).
import type { PipelineStore } from "../pipeline/store.ts";
import type { ExpansionPolicy } from "../pipeline/contracts.ts";
import type { SubjectHistory } from "../pipeline/intake.ts";
import { intakeObservation } from "../pipeline/intake.ts";
import { PipelineInputError } from "../pipeline/contracts.ts";
import { REVISIT_REASONS, type RevisitIntent, type RevisitReason } from "../pipeline/routing.ts";
import { NEXUS_MAX_AGE_SECONDS, NEXUS_MAX_BODY_BYTES, parseNexusEnvelope, verifyNexusSignature } from "./transport.ts";

export const RESEARCH_JOB_CONTRACT = "nexus.research-job.v1";
export const RESEARCH_JOB_RESULT_CONTRACT = "nexus.research-job-result.v1";
export const RESEARCH_JOB_LIMITS = Object.freeze({ maxDepth: 1, maxSpawned: 12, maxRequests: 40, maxPages: 25 });
const PROGRAMMES = new Set(["MUSIC_INTELLIGENCE"]);
const KEY = /^nexus-research:[0-9a-f]{32}:[1-9][0-9]{0,3}$/;
const RUN = /^[a-z0-9][a-z0-9-]{2,63}$/;

// Every subject type a job may name, and what AIRE records it as. Nothing is guessed: a category that is not
// listed here is refused. Only an artist is a performer and only a venue is a venue; everyone else is an
// organisation. `declaredType` travels with the work so the page reader does not read, say, a festival's or a
// radio station's listings as a promoter's. Venue and artist jobs carry none and behave as they always have.
type SubjectKind = {
  entityType: "VENUE" | "CREATIVE_ENTITY" | "ORGANISATION";
  businessType: string | null;
  roles: readonly string[];
  declaredType: string | null;
};
const organisation = (declaredType: string, ...roles: string[]): SubjectKind => ({ entityType: "ORGANISATION", businessType: null, roles, declaredType });
const VENUE: SubjectKind = { entityType: "VENUE", businessType: "MUSIC_VENUE", roles: ["LIVE_MUSIC"], declaredType: null };
const ARTIST: SubjectKind = { entityType: "CREATIVE_ENTITY", businessType: null, roles: ["ARTIST"], declaredType: null };
// A festival is not its organiser: an organiser is recorded only when the festival's own pages name one.
const FESTIVAL = organisation("FESTIVAL", "FESTIVAL");
const SOURCE_IDENTITY = /^[a-z0-9.-]{3,200}(?:\/[a-z0-9._~%-]+)*$/;
const PROMOTER = organisation("PROMOTER", "PROMOTER");
const LABEL = organisation("RECORD_LABEL", "RECORD_LABEL");
const AGENCY = organisation("BOOKING_AGENCY", "BOOKING_AGENCY");
const MANAGEMENT = organisation("MANAGEMENT_COMPANY", "MANAGEMENT_COMPANY");
const PR = organisation("PR_AGENCY", "PR_AGENCY");
const OTHER = organisation("ORGANISATION");
// Nexus's ROSTER_SITE says who it represents, not which kind of company it is: AIRE reads that from its pages.
const ROSTER = organisation("ROSTER_ORGANISATION");
const SUBJECT_KINDS: Readonly<Record<string, SubjectKind>> = {
  VENUE, ARTIST, FESTIVAL, PROMOTER,
  LABEL, RECORD_LABEL: LABEL,
  AGENCY, BOOKING_AGENCY: AGENCY,
  MANAGEMENT, MANAGEMENT_COMPANY: MANAGEMENT,
  PR, PR_AGENCY: PR,
  PUBLICATION: organisation("PUBLICATION", "PUBLICATION"),
  RADIO: organisation("RADIO", "RADIO"),
  BRAND: organisation("BRAND", "BRAND"),
  ORGANISATION: OTHER, OTHER_ORGANISATION: OTHER, COMPANY: OTHER,
};

function subjectKind(category: unknown, sourceType: unknown): SubjectKind {
  const name = typeof category === "string" ? category.trim().toUpperCase() : "";
  if (!name) throw new PipelineInputError("RESEARCH_JOB_SUBJECT_TYPE_MISSING");
  if (!Object.hasOwn(SUBJECT_KINDS, name)) throw new PipelineInputError("RESEARCH_JOB_SUBJECT_TYPE_UNKNOWN");
  // Nexus sends "company" for both promoter calendars and roster sites; the source type tells them apart.
  if (name === "COMPANY") {
    const source = String(sourceType ?? "").toUpperCase();
    if (source === "PROMOTER_CALENDAR") return PROMOTER;
    if (source === "ROSTER_SITE") return ROSTER;
  }
  return SUBJECT_KINDS[name]!;
}

export type JobWorkRow = {
  id: string; idempotency_key: string; depth: number; parent_work_id: string | null; state: string;
  subject_label: string | null; subject_entity_type: string; payload: Record<string, unknown>;
  result_ref: string | null; result_summary: Record<string, unknown> | null; usage: Record<string, unknown> | null;
  last_error_code: string | null; completed_at: string | null; updated_at: string; expansion_budget_id: string | null;
  stop_reason?: string | null; hold_reason?: string | null;
};
export type JobTree = {
  observation: { next_action: string; next_action_reason: string; identity_state: string; work_item_id: string | null; created_at: string } | null;
  items: JobWorkRow[];
  budget: { max_requests: number; requests_used: number; max_pages: number; pages_used: number; spawned_count: number; max_spawned: number; state: string; stop_reason: string | null } | null;
  relationships: Array<{ work_item_id: string; relation: string; source_url: string | null; from: { id: string; label: string; kind: string; official_url: string | null }; to: { id: string; label: string; kind: string; official_url: string | null } }>;
};

export type ResearchJobDeps = {
  enabled: boolean;
  secret: string;
  store: PipelineStore | null;
  readTree: (((observationKey: string) => Promise<JobTree | null>) & { history?: SubjectHistory }) | null;
  run: ((workerId: string, batchSize: number, acceptanceRun: string) => Promise<{ claimed: number; items: unknown[] }>) | null;
  now?: () => number;
};

const json = (status: number, body: Record<string, unknown>) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const refused = (jobKey: unknown, reason: string, status = 422) =>
  json(status, { contractVersion: RESEARCH_JOB_RESULT_CONTRACT, jobKey: typeof jobKey === "string" ? jobKey : null, state: "REFUSED", reason });

function int(value: unknown, min: number, max: number) {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

/** Validates one SUBMIT payload and maps it to an AIRE observation plus the narrowed expansion policy. */
export function researchJobIntake(p: Record<string, unknown>) {
  const source = (p.source ?? {}) as Record<string, unknown>;
  const subject = (p.subject ?? {}) as Record<string, unknown>;
  const discovery = (p.discovery ?? {}) as Record<string, unknown>;
  const e = (p.expansion ?? {}) as Record<string, unknown>;
  if (!PROGRAMMES.has(String(p.programme))) throw new PipelineInputError("RESEARCH_JOB_PROGRAMME_NOT_ACCEPTED");
  if (typeof p.idempotencyKey !== "string" || !KEY.test(p.idempotencyKey) || !p.idempotencyKey.includes(`:${p.jobKey}:`)) throw new PipelineInputError("RESEARCH_JOB_KEY_INVALID");
  if (!["VERIFIED", "SUPPORTED"].includes(String(subject.siteIdentityStatus))) throw new PipelineInputError("RESEARCH_JOB_SITE_NOT_RESEARCHABLE");
  if (!int(e.maxDepth, 0, RESEARCH_JOB_LIMITS.maxDepth) || !int(e.maxSpawned, 0, RESEARCH_JOB_LIMITS.maxSpawned)
    || !int(e.maxRequests, 1, RESEARCH_JOB_LIMITS.maxRequests) || !int(e.maxPages, 1, RESEARCH_JOB_LIMITS.maxPages)
    || JSON.stringify(e.providers) !== JSON.stringify(["PUBLIC_WEB"]) || e.paidProviders !== false || e.scheduledCrawl !== false) {
    throw new PipelineInputError("RESEARCH_JOB_EXPANSION_OUT_OF_BOUNDS");
  }
  if (!int(discovery.depth, 0, 2)) throw new PipelineInputError("RESEARCH_JOB_DEPTH_INVALID");
  let acceptanceRun: string | null = null;
  if (p.acceptanceRun !== undefined && p.acceptanceRun !== null) {
    if (typeof p.acceptanceRun !== "string" || !RUN.test(p.acceptanceRun)) throw new PipelineInputError("RESEARCH_JOB_RUN_INVALID");
    acceptanceRun = p.acceptanceRun;
  }
  // A signed revisit intent is only accepted on a repeat attempt (attempt > 1) with a known reason; AIRE applies its
  // own minimum revisit interval, identity dedupe and the job's budget (src/pipeline/routing.ts).
  let revisit: RevisitIntent | null = null;
  if (p.revisit !== undefined && p.revisit !== null) {
    const r = p.revisit as Record<string, unknown>;
    const attempt = Number(String(p.idempotencyKey).split(":").pop());
    if (typeof r !== "object" || !REVISIT_REASONS.includes(r.reason as RevisitReason) || typeof r.ref !== "string"
      || !/^[A-Za-z0-9:._-]{1,120}$/.test(r.ref) || !(attempt > 1)) {
      throw new PipelineInputError("RESEARCH_JOB_REVISIT_INVALID");
    }
    revisit = { reason: r.reason as RevisitReason, ref: r.ref, attempt };
  }
  const kind = subjectKind(subject.category, source.type);
  const venue = kind.entityType === "VENUE";
  const refs = Array.isArray(subject.refs) ? subject.refs.filter((r): r is string => typeof r === "string").slice(0, 10) : [];
  const policy: ExpansionPolicy = {
    marketScope: "GB",
    allowedEntityTypes: ["VENUE", "ORGANISATION", "CREATIVE_ENTITY", "PLACE"],
    maxDepth: e.maxDepth as number,
    maxSpawned: e.maxSpawned as number,
    maxRequests: e.maxRequests as number,
    maxPages: e.maxPages as number,
    maxBytes: 30_000_000,
    costCeilingMicroUsd: 0,
  };
  const objective = typeof source.objective === "string" ? source.objective.toUpperCase() : null;
  // Music live-listings / venue-programme jobs focus on events, identity, and public contact rather than commercial venue-hire facts.
  const narrowedExtractors = venue && (objective === "LIVE_LISTINGS" || objective === "VENUE_PROGRAMME")
    ? ["IDENTITY", "PUBLIC_CONTACT", "EVENTS"]
    : null;
  return {
    acceptanceRun,
    narrowedExtractors,
    revisit,
    policy,
    declaredType: kind.declaredType,
    observation: {
      idempotencyKey: p.idempotencyKey,
      originatingProduct: "prestige_nexus",
      observationKind: "SOURCE_URL",
      subjectEntityType: kind.entityType,
      subjectLabel: typeof subject.name === "string" ? subject.name.slice(0, 300) : null,
      // Nexus asserts no canonical identity here: the refs are Nexus research candidates, kept as references.
      // The site identity is the stable key; the candidate refs (several per site, and they change) follow it.
      externalRefs: [
        ...(typeof source.identity === "string" && SOURCE_IDENTITY.test(source.identity) ? [{ system: "prestige_nexus_source", id: source.identity }] : []),
        ...refs.slice(0, 9).map((id) => ({ system: "prestige_nexus_research", id })),
      ],
      sourceUrl: source.url,
      // A Nexus-verified site, or a site whose host carries the subject's name (the rule AIRE's own expansion
      // already applies to performer sites), is crawled as first-party; promotion stays a Nexus decision.
      sourceClass: "OFFICIAL_FIRST_PARTY_PAGE",
      evidenceRefs: [`nexus-research-job:${p.jobKey}`],
      businessType: kind.businessType,
      roles: [...kind.roles],
      marketScope: "GB",
    },
  };
}

// Only executed work is a visit. STOPPED (budget or depth limit), HELD and CANCELLED work never fetched anything;
// it is reported as a follow-up with its state instead.
const VISIT_OUTCOME: Record<string, string> = { SUCCEEDED: "OK", NO_FURTHER_ACTION: "OK", DEAD: "PERMANENT_FAILURE" };
const n = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** Builds nexus.research-job-result.v1 from the stored work tree. Pure; no identity is asserted. */
export function researchJobResult(jobKey: string, tree: JobTree) {
  const visits = tree.items.filter((w) => w.state in VISIT_OUTCOME).map((w) => {
    const summary = w.result_summary ?? {};
    // An error code left by an earlier attempt is not the outcome of work that ended well.
    const code = (w.state === "DEAD" ? w.last_error_code : null) ?? (summary.crawlStatus as string | undefined) ?? w.state;
    const restricted = /ROBOTS|BLOCKED|FORBIDDEN|RESTRICT/i.test(String(code));
    const industry = (summary.industry ?? {}) as Record<string, unknown>;
    const events = (summary.events ?? {}) as Record<string, unknown>;
    const yieldCounts = {
      entities: n(industry.entities) + n(industry.recorded),
      relationships: n(industry.relationships),
      events: n(summary.eventCandidates),
      eventsRegistered: n(events.registered) + n(events.created),
      followUps: n((summary.expansion as Record<string, unknown> | undefined)?.spawned),
    };
    return {
      aireVisitRef: w.id, visitedAt: w.completed_at ?? w.updated_at, outcome: restricted ? "RESTRICTED" : VISIT_OUTCOME[w.state]!,
      outcomeCode: String(code).slice(0, 80), requestsUsed: n(w.usage?.requests), pagesRead: n(w.usage?.pages), fromCache: summary.replayed === true,
      sourceUrl: typeof w.payload.verifiedSourceUrl === "string" ? w.payload.verifiedSourceUrl : null, depth: w.depth, yield: yieldCounts,
    };
  });
  const followUps = tree.items.filter((w) => w.depth > 0).map((w) => ({
    aireWorkId: w.id, parentWorkId: w.parent_work_id, depth: w.depth, state: w.state, entityType: w.subject_entity_type,
    name: w.subject_label, url: typeof w.payload.verifiedSourceUrl === "string" ? w.payload.verifiedSourceUrl : null,
  })).sort((a, b) => a.depth - b.depth || String(a.url).localeCompare(String(b.url)));
  const seen = new Map<string, Record<string, unknown>>();
  for (const r of tree.relationships) {
    for (const [side, other] of [[r.from, r.to], [r.to, r.from]] as const) {
      if (seen.has(side.id)) continue;
      seen.set(side.id, { aireEntityId: side.id, name: side.label, category: side.kind.toUpperCase(), officialUrl: side.official_url, relation: `${r.relation}:${other.label}`.slice(0, 200), evidenceRefs: [r.source_url ?? `aire_pipeline_work_item:${r.work_item_id}`] });
    }
  }
  const relationships = tree.relationships.map((r) => ({ from: r.from.id, relation: r.relation, to: r.to.id, evidenceUrl: r.source_url, aireWorkId: r.work_item_id }));
  const usage = { requests: tree.items.reduce((s, w) => s + n(w.usage?.requests), 0), pages: tree.items.reduce((s, w) => s + n(w.usage?.pages), 0), paidProviderCalls: 0 };
  const open = tree.items.some((w) => w.state === "QUEUED" || w.state === "LEASED");
  const root = tree.items.find((w) => w.depth === 0) ?? null;
  // Outcomes are reported as they happened: an observation that routed to no work is NO_ACTION (nothing was
  // researched), and a root that never executed (budget/depth stop, hold, cancel) is STOPPED with its reason.
  const notExecuted = root && ["STOPPED", "HELD", "CANCELLED"].includes(root.state) && !visits.length;
  const state = !tree.items.length ? "NO_ACTION" : open ? (visits.length || tree.items.some((w) => w.state === "LEASED") ? "RUNNING" : "ACCEPTED")
    : root?.state === "DEAD" ? "FAILED" : notExecuted ? "STOPPED" : "COMPLETED";
  // What the job's own subject links from its own pages; a follow-up's links belong to a different subject.
  const listening = (root?.result_summary?.industry as Record<string, unknown> | undefined)?.listening;
  return {
    contractVersion: RESEARCH_JOB_RESULT_CONTRACT, jobKey, state,
    ...(Array.isArray(listening) && listening.length ? { listeningIdentifiers: listening } : {}),
    reason: !tree.items.length ? tree.observation?.next_action_reason ?? null
      : notExecuted ? (root.stop_reason ?? root.hold_reason ?? root.state) : root && VISIT_OUTCOME[root.state] === "OK" ? null : root?.last_error_code ?? null,
    aireRequestRef: root ? `aire_pipeline_work_item:${root.id}` : tree.observation ? `aire_pipeline_observation:${tree.observation.next_action}` : null,
    budget: tree.budget, usage, visits, followUps, discovered: [...seen.values()], relationships,
    authority: "AIRE_PROPOSALS_NEXUS_DECIDES_IDENTITY",
  };
}

export async function handleResearchJobRequest(request: Request, deps: ResearchJobDeps): Promise<Response> {
  if (!deps.enabled) return json(404, { code: "AIRE_RESEARCH_JOB_NOT_AVAILABLE" });
  if (!deps.secret || !deps.store || !deps.readTree) return json(503, { code: "AIRE_RESEARCH_JOB_CONFIGURATION_MISSING" });
  if (request.method !== "POST") return json(405, { code: "AIRE_RESEARCH_JOB_METHOD_NOT_ALLOWED" });
  if (Number(request.headers.get("content-length") ?? 0) > NEXUS_MAX_BODY_BYTES) return json(413, { code: "NEXUS_PAYLOAD_TOO_LARGE" });
  const raw = await request.text();
  if (Buffer.byteLength(raw, "utf8") > NEXUS_MAX_BODY_BYTES) return json(413, { code: "NEXUS_PAYLOAD_TOO_LARGE" });
  const timestamp = request.headers.get("x-nexus-timestamp");
  const signature = request.headers.get("x-nexus-signature");
  if (!signature) return json(401, { code: "NEXUS_SIGNATURE_REQUIRED" });
  const now = deps.now?.() ?? Date.now();
  if (!timestamp || !Number.isInteger(Number(timestamp))) return json(401, { code: "NEXUS_TIMESTAMP_INVALID" });
  if (Math.abs(now / 1000 - Number(timestamp)) > NEXUS_MAX_AGE_SECONDS) return json(401, { code: "NEXUS_TIMESTAMP_EXPIRED" });
  if (!verifyNexusSignature(signature, timestamp, raw, deps.secret, now)) return json(401, { code: "NEXUS_SIGNATURE_INVALID" });
  let p: Record<string, unknown>;
  try { p = parseNexusEnvelope(raw); } catch { return json(400, { code: "NEXUS_ENVELOPE_INVALID" }); }
  if (p.contractVersion !== RESEARCH_JOB_CONTRACT) return json(422, { code: "NEXUS_CONTRACT_UNSUPPORTED" });
  const action = p.action ?? "SUBMIT";

  if (action === "RUN") {
    if (typeof p.acceptanceRun !== "string" || !RUN.test(p.acceptanceRun)) return json(422, { code: "AIRE_RESEARCH_JOB_RUN_INVALID" });
    if (!deps.run) return json(409, { code: "AIRE_PIPELINE_WORKER_DISABLED" });
    const batch = int(p.batchSize, 1, 5) ? (p.batchSize as number) : 3;
    const report = await deps.run(`nexus-research:${p.acceptanceRun}:${crypto.randomUUID()}`, batch, p.acceptanceRun);
    return json(200, { code: "AIRE_RESEARCH_JOB_BATCH_RAN", acceptanceRun: p.acceptanceRun, ...report });
  }
  if (typeof p.idempotencyKey !== "string" || !KEY.test(p.idempotencyKey) || typeof p.jobKey !== "string") return refused(p.jobKey, "RESEARCH_JOB_KEY_INVALID");
  if (action === "RESULT") {
    const tree = await deps.readTree(p.idempotencyKey);
    if (!tree || (!tree.observation && !tree.items.length)) return json(404, { code: "AIRE_RESEARCH_JOB_NOT_FOUND", jobKey: p.jobKey });
    return json(200, researchJobResult(p.jobKey, tree));
  }
  if (action !== "SUBMIT") return json(422, { code: "AIRE_RESEARCH_JOB_ACTION_INVALID" });

  let intake: ReturnType<typeof researchJobIntake>;
  try { intake = researchJobIntake(p); } catch (error) { return refused(p.jobKey, error instanceof PipelineInputError ? error.code : "RESEARCH_JOB_INVALID"); }
  try {
    const result = await intakeObservation(intake.observation, deps.store, undefined, intake.policy, intake.acceptanceRun, intake.narrowedExtractors, intake.revisit, intake.declaredType, deps.readTree.history);
    const duplicate = result.observationOutcome !== "CREATED";
    // Honest answer when earlier research of this site as another kind will answer instead: nothing was queued for
    // this job. The reply is REFUSED, not NO_ACTION: Nexus records NO_ACTION as a visit that went well and would not
    // send the site again for days, while a refusal is retried after a day and records no visit.
    const held = !duplicate && result.heldBehindType
      ? `AIRE_HELD_BEHIND_EARLIER_RESEARCH: this site is queued or was just read as ${result.heldBehindType}. Send again after that research is 12 hours old.` : null;
    return json(duplicate || held ? 200 : 202, {
      contractVersion: RESEARCH_JOB_RESULT_CONTRACT, jobKey: p.jobKey,
      // NO_ACTION: the observation was recorded but routed to no work, so nothing was researched (nextAction says why).
      state: duplicate ? "DUPLICATE" : held ? "REFUSED" : result.work ? "ACCEPTED" : "NO_ACTION",
      reason: held ?? (result.work ? null : result.nextActionReason),
      aireRequestRef: result.work ? `aire_pipeline_work_item:${result.work.workId}` : `aire_pipeline_observation:${result.observationId}`,
      nextAction: result.nextAction, identityState: result.identityState,
      work: result.work ? { workId: result.work.workId, state: result.work.state, outcome: result.work.outcome, expansionBudgetId: result.work.expansionBudgetId ?? null } : null,
      usage: { requests: 0, pages: 0, paidProviderCalls: 0 }, visits: [], discovered: [],
    });
  } catch (error) {
    if (error instanceof PipelineInputError) return refused(p.jobKey, error.code);
    return json(503, { code: "AIRE_RESEARCH_JOB_STORE_FAILED" });
  }
}
