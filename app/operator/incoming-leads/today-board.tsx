"use client";

import { ResponseWork } from "./response-work";
import { formatDate } from "../../../src/operator-ui/logic";
import {
  ATTENTION_SEGMENTS,
  assessLeadAttention,
  attentionReasonLabels,
  attentionSegmentLabels,
  type AttentionBoard,
  type AttentionItem,
  type AttentionLead,
  type AttentionReason,
  type AttentionSegment,
} from "../../../src/incoming-leads/attention";

type Member = { user_id: string; member_role: string; display_name?: string };
export type TodayData = { access: "VIEWER" | "OPERATOR" | "ADMIN"; userId: string; members: Member[]; board: AttentionBoard; truncated?: boolean };

const reasonTone: Record<AttentionReason, string> = {
  OVERDUE: "attention-urgent",
  HOLD_REVIEW_DUE: "attention-urgent",
  NEW_HIGH_INTENT: "attention-hot",
  DUE_TODAY: "attention-due",
  UNASSIGNED: "attention-gap",
  INCOMPLETE_PLAN: "attention-gap",
  NEEDS_REVIEW: "attention-review",
  QUALIFY: "attention-review",
};
const headline: AttentionReason[] = ["OVERDUE", "NEW_HIGH_INTENT", "DUE_TODAY", "UNASSIGNED"];

export function ownerLabel(ownerId: string | null, members: Member[], userId?: string) {
  if (!ownerId) return "Unassigned";
  if (ownerId === userId) return "You";
  return members.find((member) => member.user_id === ownerId)?.display_name ?? `Teammate ${ownerId.slice(0, 8)}`;
}

/** Shows why a single lead needs attention and the recommended next step, above any controls. */
export function NextStepPanel({ lead }: { lead: AttentionLead }) {
  const item = assessLeadAttention(lead);
  if (!item) return <section className="attention-next-step attention-clear" aria-label="Next step"><span className="operator-kicker">NEXT STEP</span><strong>Nothing is due on this lead today.</strong><p>{lead.hold_reason ? `On hold: ${lead.hold_reason}. Review ${formatDate(lead.hold_review_at)}.` : lead.next_action ? `Planned: ${lead.next_action}${lead.follow_up_at ? ` · ${formatDate(lead.follow_up_at)}` : ""}.` : "It is closed, excluded or fully planned."}</p></section>;
  return <section className={`attention-next-step ${reasonTone[item.reason]}`} aria-label="Next step"><span className="operator-kicker">WHY THIS NEEDS ATTENTION · {attentionReasonLabels[item.reason].toUpperCase()}</span><p className="attention-why">{item.why}</p><strong>Next step: {item.nextStep}</strong>{item.permittedContact ? <small>Permitted contact: {item.permittedContact} Record any contact you make with evidence; AIRE does not send messages.</small> : null}</section>;
}

function AttentionCard({ item, index, members, userId, onOpen }: { item: AttentionItem; index: number; members: Member[]; userId: string; onOpen: () => void }) {
  return <li className={`attention-card ${reasonTone[item.reason]}`}>
    <span className="attention-rank" aria-hidden="true">{index + 1}</span>
    <div className="attention-body">
      <div className="attention-title"><strong>{item.name}</strong><span>{item.organisation}</span><span className="attention-reason">{attentionReasonLabels[item.reason]}</span><span className="attention-segment">{attentionSegmentLabels[item.segment]}</span></div>
      <p className="attention-why">{item.why}</p>
      <p className="attention-step"><b>Next step</b> {item.nextStep}</p>
      <small>Owner: {ownerLabel(item.ownerId, members, userId)}{item.dueAt ? ` · Due ${formatDate(item.dueAt)}` : ""}</small>
    </div>
    <button className="operator-button" type="button" onClick={onOpen} aria-label={`Open ${item.name}`}>Open</button>
  </li>;
}

export function TodayBoard({ data, mine, segment, onMine, onSegment, onOpen }: { data: TodayData; mine: boolean; segment: AttentionSegment | null; onMine: (mine: boolean) => void; onSegment: (segment: AttentionSegment | null) => void; onOpen: (leadId: string) => void }) {
  const { board } = data;
  const segmentTotal = ATTENTION_SEGMENTS.reduce((sum, key) => sum + board.bySegment[key], 0);
  return <section className="attention-board" aria-label="Today's sales priorities">
    <div className="attention-toolbar">
      <div className="attention-toggle" role="group" aria-label="Whose work">
        <button type="button" className={!mine ? "active" : undefined} aria-pressed={!mine} onClick={() => onMine(false)}>Whole team</button>
        <button type="button" className={mine ? "active" : undefined} aria-pressed={mine} onClick={() => onMine(true)}>My work</button>
      </div>
      <div className="attention-toggle" role="group" aria-label="Customer segment">
        <button type="button" className={!segment ? "active" : undefined} aria-pressed={!segment} onClick={() => onSegment(null)}>All {segmentTotal}</button>
        {ATTENTION_SEGMENTS.map((key) => <button key={key} type="button" className={segment === key ? "active" : undefined} aria-pressed={segment === key} onClick={() => onSegment(key)}>{attentionSegmentLabels[key]} {board.bySegment[key]}</button>)}
      </div>
    </div>
    <div className="incoming-metrics attention-metrics" aria-label="Attention summary">
      {headline.map((reason) => <div key={reason}><span>{attentionReasonLabels[reason]}</span><strong>{board.byReason[reason]}</strong><small>{reason === "OVERDUE" ? "promised follow-ups missed" : reason === "NEW_HIGH_INTENT" ? "demo / sales requests to triage" : reason === "DUE_TODAY" ? "follow-ups to complete today" : "leads nobody owns"}</small></div>)}
    </div>
    {!segment && data.access !== "VIEWER" && <ResponseWork key={String(mine)} data={data} mine={mine}
      label={id=>ownerLabel(id,data.members,data.userId)} />}
    {board.items.length ? <ol className="attention-list">{board.items.map((item, index) => <AttentionCard key={item.leadId} item={item} index={index} members={data.members} userId={data.userId} onOpen={() => onOpen(item.leadId)} />)}</ol>
      : <div className="operator-empty"><span className="operator-kicker">LEAD REVIEW</span><h2>{mine ? "No lead assigned to you needs attention right now." : "No lead needs attention right now."}</h2><p>Every open lead has an owner, a next action and a follow-up date that is not yet due.</p></div>}
    {data.truncated ? <p className="muted">Showing priorities from the 2,000 most recently active open leads.</p> : null}
  </section>;
}
