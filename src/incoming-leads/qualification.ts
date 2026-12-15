import { commercialReview, type Change } from "./commercial-review.ts";
import { leadSegment, type AttentionLead } from "./attention.ts";

export type QualificationLead = AttentionLead & {
  account_id?:string|null; contact_id?:string|null; identity_review_state?:string;
  originating_source_category?:string; updated_at?:string;
};

export function qualification(lead:QualificationLead, changes:Change[], user?:string, linked=false) {
  const review=commercialReview(lead,changes);
  const plan=review.planId;
  let reason="";
  if(!linked && lead.product_opportunity_id) reason="Progress the linked opportunity.";
  else if(!linked && lead.stage==="QUALIFIED") reason="Qualification recorded. Review the opportunity decision below.";
  else if(lead.is_test || !(linked && lead.stage==="QUALIFIED") && !["NEW","REVIEWING","CONTACTED","NURTURE"].includes(lead.stage??"") ||
    !["NEEDS_REVIEW","GENUINE_PROSPECT"].includes(lead.lead_classification??"") ||
    leadSegment(lead)!=="NEW_PROSPECT" || lead.originating_source_category==="TRIAL_STARTED")
    reason="This record is outside new prospect qualification.";
  else if(lead.hold_reason) reason="Review the hold before qualifying.";
  else if(lead.identity_review_state!=="RESOLVED" || !lead.account_id || !lead.contact_id)
    reason="Resolve the organisation and contact before qualifying.";
  else if(!user || user!==lead.owner_id) reason="The assigned owner must review this decision.";
  else if(!plan || review.status!=="Accepted") reason="Save and accept a current work plan before qualifying.";
  return {reason,plan};
}

export function qualificationEvidence(lead:QualificationLead, changes:Change[], user:string,
  input:Record<string,unknown>, source:{id:string;incoming_lead_id:string;is_test?:boolean}|null, linked=false) {
  const {reason,plan}=qualification(lead,changes,user,linked);
  if(reason || !plan || plan!==input.plan || !lead.updated_at || input.version!==lead.updated_at ||
    !source || source.is_test || source.incoming_lead_id!==lead.id || source.id!==input.source ||
    typeof input.fit!=="string" || !input.fit.trim() || input.fit.length>700) return null;
  return {fit:input.fit.trim(),source:source.id,plan,version:lead.updated_at,...(linked?{stage:"qualified"}:{})};
}
