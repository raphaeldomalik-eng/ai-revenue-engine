// Daily attention board for the sales workspace.
// Pure and deterministic: it ranks leads already returned by the governed queue and
// explains why each needs attention and what the owner should do next. It never
// sends communication, calls providers or changes records.
import { isExcludedClassification } from "./workspace.ts";

export const ATTENTION_REASONS = [
  "OVERDUE",
  "HOLD_REVIEW_DUE",
  "NEW_HIGH_INTENT",
  "DUE_TODAY",
  "UNASSIGNED",
  "INCOMPLETE_PLAN",
  "NEEDS_REVIEW",
  "QUALIFY",
] as const;
export type AttentionReason = (typeof ATTENTION_REASONS)[number];

export const ATTENTION_SEGMENTS = ["NEW_PROSPECT", "TRIAL", "EXISTING_CUSTOMER"] as const;
export type AttentionSegment = (typeof ATTENTION_SEGMENTS)[number];

export const attentionReasonLabels: Record<AttentionReason, string> = {
  OVERDUE: "Overdue follow-up",
  HOLD_REVIEW_DUE: "Hold review due",
  NEW_HIGH_INTENT: "New high-intent enquiry",
  DUE_TODAY: "Follow-up due today",
  UNASSIGNED: "No owner",
  INCOMPLETE_PLAN: "Work plan incomplete",
  NEEDS_REVIEW: "Awaiting triage",
  QUALIFY: "Ready to qualify",
};

export const attentionSegmentLabels: Record<AttentionSegment, string> = {
  NEW_PROSPECT: "New prospects",
  TRIAL: "Trials",
  EXISTING_CUSTOMER: "Existing customers",
};

export type AttentionLead = {
  id: string;
  display_name?: string | null;
  organisation_name?: string | null;
  lead_classification?: string | null;
  current_intent?: string | null;
  stage?: string | null;
  owner_id?: string | null;
  next_action?: string | null;
  follow_up_at?: string | null;
  last_contacted_at?: string | null;
  latest_source_category?: string | null;
  highest_intent_source_category?: string | null;
  product_opportunity_id?: string | null;
  hold_reason?: string | null;
  hold_review_at?: string | null;
  hold_review_condition?: string | null;
  communication_policy?: { permittedTreatment?: string; responseUrgency?: string } | null;
  is_test?: boolean | null;
  last_activity_at?: string | null;
};

export type AttentionItem = {
  leadId: string;
  name: string;
  organisation: string;
  reason: AttentionReason;
  rank: number;
  segment: AttentionSegment;
  why: string;
  nextStep: string;
  permittedContact: string | null;
  ownerId: string | null;
  dueAt: string | null;
  intent: string | null;
  stage: string | null;
};

export type AttentionBoard = {
  generatedAt: string;
  items: AttentionItem[];
  byReason: Record<AttentionReason, number>;
  bySegment: Record<AttentionSegment, number>;
  total: number;
};

const terminalStages = new Set(["CONVERTED", "DISQUALIFIED", "LOST"]);
const intentRank: Record<string, number> = { VERY_HIGH: 5, HIGH: 4, MEDIUM: 3, LOW: 2, NURTURE: 1, EXCLUDED: 0 };
const sourceLabel: Record<string, string> = {
  DEMO_REQUEST: "requested a demo",
  TALK_TO_SALES: "asked to talk to sales",
  TRIAL_STARTED: "started a trial",
  PRODUCT_ENQUIRY: "sent a product enquiry",
  RESOURCE_DOWNLOAD: "downloaded a resource",
  TEMPLATE_DOWNLOAD: "downloaded a template",
  NEWSLETTER_SIGNUP: "signed up to the newsletter",
};

function time(value?: string | null) {
  if (!value) return null;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

function endOfDay(now: Date) {
  const end = new Date(now);
  end.setUTCHours(23, 59, 59, 999);
  return end.getTime();
}

function days(ms: number) {
  const value = Math.max(1, Math.round(ms / 86_400_000));
  return `${value} day${value === 1 ? "" : "s"}`;
}

export function leadSegment(lead: AttentionLead): AttentionSegment {
  // A trial tenant is recorded as a customer/tenant record; an active trial still needs trial handling.
  if (lead.stage === "TRIAL_ACTIVE") return "TRIAL";
  if (lead.lead_classification === "EXISTING_CUSTOMER") return "EXISTING_CUSTOMER";
  if (lead.latest_source_category === "TRIAL_STARTED") return "TRIAL";
  return "NEW_PROSPECT";
}

function signal(lead: AttentionLead) {
  const source = sourceLabel[lead.highest_intent_source_category ?? lead.latest_source_category ?? ""];
  return source ? `They ${source}` : "They engaged with Prestige";
}

/** Returns the single most urgent reason this lead needs attention, or null when it needs none today. */
export function assessLeadAttention(lead: AttentionLead, now = new Date()): AttentionItem | null {
  if (lead.is_test || terminalStages.has(lead.stage ?? "")) return null;
  const classification = lead.lead_classification ?? "NEEDS_REVIEW";
  if (isExcludedClassification(classification)) return null;

  const nowMs = now.getTime();
  const followUp = time(lead.follow_up_at);
  const holdReview = time(lead.hold_review_at);
  const held = Boolean(lead.hold_reason);
  const segment = leadSegment(lead);
  const intent = lead.current_intent ?? null;
  const highIntent = intent === "VERY_HIGH" || intent === "HIGH";
  const customer = segment === "EXISTING_CUSTOMER";
  const action = lead.next_action?.trim();
  const policy = lead.communication_policy?.permittedTreatment ?? null;
  const contactStep = customer
    ? "Hand over to the account owner as customer service; do not treat this as new-business outreach."
    : segment === "TRIAL"
      ? "Support the trial and record the outcome; commercial follow-up is a separate, recorded decision."
      : null;

  let reason: AttentionReason | null = null;
  let why = "";
  let nextStep = "";
  let dueAt: string | null = null;

  if (held && holdReview !== null && holdReview <= nowMs) {
    reason = "HOLD_REVIEW_DUE";
    dueAt = lead.hold_review_at ?? null;
    why = `Held because: ${lead.hold_reason}. The review date has arrived${lead.hold_review_condition ? ` (release when: ${lead.hold_review_condition})` : ""}.`;
    nextStep = "Check whether the hold condition is met, then release it with a next action or extend it with a new review date.";
  } else if (held) {
    return null;
  } else if (followUp !== null && followUp < nowMs) {
    reason = "OVERDUE";
    dueAt = lead.follow_up_at ?? null;
    why = `The follow-up was due ${days(nowMs - followUp)} ago${action ? ` for: ${action}` : ""}.`;
    nextStep = contactStep ?? (action ? `Do it now: ${action}. Record the outcome with evidence, then set the next follow-up.` : "Decide the next action, record it and set a new follow-up date.");
  } else if (!customer && classification === "NEEDS_REVIEW" && highIntent) {
    reason = "NEW_HIGH_INTENT";
    why = `${signal(lead)}, which signals buying intent. It has not been triaged yet.`;
    nextStep = "Confirm it is a genuine prospect, take ownership and set a first contact action for today.";
  } else if (followUp !== null && followUp <= endOfDay(now)) {
    reason = "DUE_TODAY";
    dueAt = lead.follow_up_at ?? null;
    why = `The follow-up is due today${action ? ` for: ${action}` : ""}.`;
    nextStep = contactStep ?? (action ? `Complete: ${action}. Record the outcome with evidence.` : "Decide the action and record the outcome.");
  } else if (!lead.owner_id) {
    reason = "UNASSIGNED";
    why = customer ? "An existing customer got in touch and nobody owns the response." : segment === "TRIAL" ? "A trial is active and nobody owns it." : `${signal(lead)} and nobody owns the lead.`;
    nextStep = customer ? "Assign the account owner so the customer gets a service response." : segment === "TRIAL" ? "Assign an owner to support the trial and decide when to review its outcome." : "Assign an owner who is accountable for the next action.";
  } else if (!action || followUp === null) {
    reason = "INCOMPLETE_PLAN";
    why = !action && followUp === null ? "It has an owner but no next action or follow-up date." : !action ? "It has a follow-up date but no recorded next action." : "It has a next action but no follow-up date.";
    nextStep = "Complete the work plan: one clear next action and the date it will be done.";
  } else if (!customer && classification === "NEEDS_REVIEW") {
    reason = "NEEDS_REVIEW";
    why = `${signal(lead)}; it is still awaiting triage.`;
    nextStep = "Classify it: genuine prospect, existing customer or a non-lead with a reason.";
  } else if (!customer && classification === "GENUINE_PROSPECT" && !lead.product_opportunity_id) {
    reason = "QUALIFY";
    why = "It is a genuine prospect but has no qualified opportunity.";
    nextStep = "Qualify it: confirm need, timing and decision-maker, then link or create the opportunity.";
  }

  if (!reason) return null;
  return {
    leadId: lead.id,
    name: lead.display_name || "Incoming contact",
    organisation: lead.organisation_name || "Organisation unresolved",
    reason,
    rank: ATTENTION_REASONS.indexOf(reason),
    segment,
    why,
    nextStep,
    permittedContact: policy,
    ownerId: lead.owner_id ?? null,
    dueAt,
    intent,
    stage: lead.stage ?? null,
  };
}

function emptyCounts<T extends string>(keys: readonly T[]) {
  return Object.fromEntries(keys.map((key) => [key, 0])) as Record<T, number>;
}

/** Ranks open leads by urgency, then intent, then due date. `ownerId` narrows to one person's work. */
export function buildAttentionBoard(leads: AttentionLead[], options: { now?: Date; ownerId?: string | null; segment?: AttentionSegment | null } = {}): AttentionBoard {
  const now = options.now ?? new Date();
  const byReason = emptyCounts(ATTENTION_REASONS);
  const bySegment = emptyCounts(ATTENTION_SEGMENTS);
  const items: AttentionItem[] = [];
  for (const lead of leads) {
    if (options.ownerId && lead.owner_id !== options.ownerId) continue;
    const item = assessLeadAttention(lead, now);
    if (!item) continue;
    bySegment[item.segment] += 1;
    if (options.segment && item.segment !== options.segment) continue;
    byReason[item.reason] += 1;
    items.push(item);
  }
  items.sort((a, b) =>
    a.rank - b.rank
    || (intentRank[b.intent ?? ""] ?? 0) - (intentRank[a.intent ?? ""] ?? 0)
    || (time(a.dueAt) ?? Number.MAX_SAFE_INTEGER) - (time(b.dueAt) ?? Number.MAX_SAFE_INTEGER)
    || a.leadId.localeCompare(b.leadId));
  return { generatedAt: now.toISOString(), items, byReason, bySegment, total: items.length };
}
