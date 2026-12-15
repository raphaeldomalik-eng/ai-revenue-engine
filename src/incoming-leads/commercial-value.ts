// V3 S8. Only consume an already authorised single tenant/period snapshot.
// Never add overlapping revisions or spread currency totals over order ids.
type Totals={currencyCode?:string;grossRevenue?:number|null;processedRefundAmount?:number|null;
  netRevenue?:number|null;completedOrders?:number|null;voidedOrders?:number|null;cancelledOrders?:number|null};
type Feed={ok?:boolean;contractVersion?:string;tenantId?:string;sourceRevision?:string;
  attributionSnapshots?:{order_id?:string;attribution_snapshot?:Record<string,unknown>}[];
  snapshot?:{commercial?:{byCurrency?:Record<string,Totals>};byCurrency?:Record<string,Totals>;
    metadata?:{dateRange?:{startDate?:string;endDate?:string}};reconciliationWarnings?:unknown[]}};
const numeric=(v:unknown)=>typeof v==="number"&&Number.isFinite(v)?v:null;
const count=(v:unknown)=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=0?v:null;
export function ticketingStatement(feed:Feed|undefined,tenant:string,start:string,end:string){
  const range=feed?.snapshot?.metadata?.dateRange;
  if(!tenant||!start||!end||!(Date.parse(start)<=Date.parse(end))||feed?.ok!==true||
    feed.contractVersion!=="ticketing-intelligence/v1"||feed.tenantId!==tenant||
    !feed.sourceRevision||range?.startDate!==start||range.endDate!==end)return null;
  const snapshot=feed.snapshot!;
  const orders=new Set<string>();
  let unidentified=0;
  for(const row of feed.attributionSnapshots??[]){
    if(row.order_id?.trim())orders.add(row.order_id.trim());else unidentified++;
  }
  const amounts=Object.entries(snapshot.commercial?.byCurrency??snapshot.byCurrency??{}).map(([currency,t])=>{
    if(!/^[A-Z]{3}$/.test(currency)||(t.currencyCode&&t.currencyCode!==currency))return null;
    const refunds=numeric(t.processedRefundAmount);
    return {currency,gross:numeric(t.grossRevenue),refunds,voids:count(t.voidedOrders),
      cancellations:count(t.cancelledOrders),orders:count(t.completedOrders),
      // Authoritative net already includes processed refunds. A void count is not a reversal amount.
      net:refunds===null||refunds<0||snapshot.reconciliationWarnings?.length?null:numeric(t.netRevenue)};
  });
  return {revision:feed.sourceRevision,amounts,uniqueSnapshotOrders:feed.attributionSnapshots?orders.size:null,
    unidentified:feed.attributionSnapshots?unidentified:null,attributedNet:null,reversedAmount:null};
}

export type Forecast={id:string;estimated_value:number|null;currency:string|null;stage:string};
export function forecastSummary(rows:{opportunityId?:string|null;result:{won:boolean}}[],records:Forecast[]=[]){
  const ids=new Set(rows.map(r=>r.opportunityId).filter((id):id is string=>!!id));
  const values=new Map<string,number[]>();
  let unknown=0,closed=0;
  for(const id of ids){
    const matches=records.filter(x=>x.id===id);
    if(matches.length!==1){unknown++;continue;}
    const r=matches[0];
    if(["lost","converted","disqualified"].includes(r.stage)||rows.some(x=>x.opportunityId===id&&x.result.won)){closed++;continue;}
    const value=numeric(r.estimated_value);
    if(value===null||value<0||!r.currency||!/^[A-Z]{3}$/.test(r.currency)){unknown++;continue;}
    const amounts=values.get(r.currency)??[];
    amounts.push(value);values.set(r.currency,amounts);
  }
  return {total:ids.size,unknown,closed,groups:Array.from(values,([currency,v])=>({currency,count:v.length,
    amount:v.reduce((a,b)=>a+b,0)}))};
}
