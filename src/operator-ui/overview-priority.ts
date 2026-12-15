import type { OperatorOverview, OperatorOverviewItem } from "./logic.ts";

export type QueueRow = {
  id:string; total_count:number|string; display_name?:string|null; organisation_name?:string|null;
  stage?:string; owner_id?:string|null; follow_up_at?:string|null;
};

export function queueTotal(rows:QueueRow[]){
  if(!Array.isArray(rows)) throw Error("Queue unavailable");
  if(!rows.length) return 0;
  const total=Number(rows[0].total_count);
  if(!Number.isSafeInteger(total) || total<rows.length ||
    rows.some(row=>!row.id || Number(row.total_count)!==total)) throw Error("Inconsistent queue count");
  return total;
}

// The queue RPC computes count(*) over the complete filtered set before limiting.
// The returned sample supplies links, never the workload denominator.
export function prioritiseOverview(base:OperatorOverview,due:QueueRow[],review:QueueRow[],intent:QueueRow[],urgent:QueueRow[]):OperatorOverview{
  const inbound={...base.inbound,followUpDue:queueTotal(due),needsReview:queueTotal(review),highIntent:queueTotal(intent)};
  const highReview=queueTotal(urgent);
  if(highReview>Math.min(inbound.needsReview,inbound.highIntent)) throw Error("Queue changed during refresh");
  const {prospects,research}=base;
  const attention:OperatorOverviewItem[]=[];
  const seen=new Set<string>();
  const add=(rows:QueueRow[],kind:string,detail:string)=>{
    for(const row of rows){
      if(seen.has(row.id)) continue;
      seen.add(row.id);
      attention.push({id:row.id,kind,title:row.organisation_name||row.display_name||"Inbound lead",
        detail:detail+(row.owner_id?"":" · Unassigned"),href:"/operator/incoming-leads/"+encodeURIComponent(row.id)});
    }
  };
  add(due,"INBOUND_FOLLOW_UP","Follow-up or hold review due");
  add(urgent,"INBOUND_HIGH_INTENT","High intent · review the evidence");
  add(review,"INBOUND_REVIEW","Classification review");
  const identity="/operator/prospects?saved=NEEDS_REVIEW";
  for(const item of base.attention){
    if(item.kind==="PROSPECT_IDENTITY" && prospects.identityDecisions>0) attention.push({...item,href:identity});
    if(item.kind==="RESEARCH_OPERATIONS") attention.push(item);
  }
  const action=(kind:string,count:number,title:string,detail:string,href:string)=>({kind,count,title,detail,href});
  const run=attention.find(i=>i.kind==="RESEARCH_OPERATIONS");
  let highestValueAction;
  if(inbound.followUpDue) highestValueAction=action("INBOUND_FOLLOW_UP",inbound.followUpDue,
    "Review overdue work","Follow-ups and hold reviews due · "+inbound.followUpDue+". Check restrictions before deciding the next step.",
    "/operator/incoming-leads?view=follow-up-due");
  else if(highReview) highestValueAction=action("INBOUND_HIGH_INTENT",highReview,
    "Review high-intent enquiries","High-intent leads awaiting classification · "+highReview+". Verify the evidence and agree ownership.",
    "/operator/incoming-leads/"+encodeURIComponent(urgent[0].id));
  else if(inbound.needsReview) highestValueAction=action("INBOUND_REVIEW",inbound.needsReview,
    "Review incoming leads","Awaiting classification · "+inbound.needsReview+". Confirm fit, responsibility and a dated action.",
    "/operator/incoming-leads?view=needs-review");
  else if(prospects.identityDecisions) highestValueAction=action("PROSPECT_IDENTITY",prospects.identityDecisions,
    "Resolve prospect identities","Awaiting identity decisions · "+prospects.identityDecisions,identity);
  else if(run || research.failedToday>0 || research.activeOrPartialRuns>0) highestValueAction=action("RESEARCH_OPERATIONS",
    research.failedToday+research.activeOrPartialRuns,"Check research progress","Review the run history before taking any further action.","/operator/runs");
  else highestValueAction=action("CLEAR",0,"No overdue or pending reviews","Check planned work and recent changes below.","/operator/incoming-leads");
  return {...base,inbound,highestValueAction,attention};
}
