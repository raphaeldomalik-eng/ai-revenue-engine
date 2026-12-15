// S8: read-only subset of Event-project src/analytics/ticketing-settlement/contracts.ts.
// One paid statement per evaluation. Never accumulate overlapping snapshots.
// Inputs must come from verified producers, never an operator form or URL.
type Measures={currencyCode:string;netEligibleSales:number};
type SettlementLine=Measures & {sourceId:string;tenantId:string;beneficiaryId:string;eventId:string;
  orderId:string;orderItemId:string;grossPaidAmount:number;processedRefundAmount:number;
  chargebackAmount:number;sourceAuthorities:{commercial:string}};
type Statement={
  metadata:{sourceRevision:string;status:string;warnings:unknown[]};
  identity:{statementId:string;version:number;tenantId:string;beneficiaryId:string;eventIds:string[]};
  lines:SettlementLine[];adjustments:unknown[];reconciliation:{warnings:unknown[]};
  totalsByCurrency:Record<string,Measures & {grossPaidSales:number;processedRefunds:number;
    chargebacks:number;outstandingAmount:number;previousSettlements:number;approvedAdjustments:number}>;
};
type Scope={tenantId:string;beneficiaryId:string;statementId:string;version:number;sourceRevision:string;currencyCode:string};
type Match={tenantId:string;orderId:string;opportunityId:string;consentReference:string;route:"assisted"|"self-service"};

function minor(n:number){
  const x=Math.round(n*100);
  if(!Number.isFinite(n)||!Number.isSafeInteger(x)||Math.abs(n*100-x)>0.000001)throw Error("Invalid monetary precision");
  return x;
}

export function reconcilePaidSales(s:Statement,scope:Scope,links:Match[]){
  const i=s.identity,c=scope.currencyCode,t=s.totalsByCurrency[c];
  if(!["GBP","ZAR"].includes(c)||!t||t.currencyCode!==c||!scope.tenantId||!scope.beneficiaryId||
    !scope.statementId||!scope.sourceRevision||!Number.isSafeInteger(scope.version)||
    i.tenantId!==scope.tenantId||i.beneficiaryId!==scope.beneficiaryId||i.statementId!==scope.statementId||
    i.version!==scope.version||s.metadata.sourceRevision!==scope.sourceRevision||s.metadata.status!=="paid"||
    s.metadata.warnings.length||s.reconciliation.warnings.length||s.adjustments.length||
    t.outstandingAmount!==0||t.previousSettlements!==0||t.approvedAdjustments!==0)return null;
  const seen=new Map<string,string>(),orders=new Map<string,number>();
  let gross=0,refunds=0,chargebacks=0,net=0;
  for(const l of s.lines){
    if(l.tenantId!==i.tenantId||l.beneficiaryId!==i.beneficiaryId||!i.eventIds.includes(l.eventId)||
      !l.sourceId||!l.orderId||!l.orderItemId||!s.totalsByCurrency[l.currencyCode])return null;
    const key=JSON.stringify([l.orderId,l.orderItemId]);
    const fingerprint=JSON.stringify([l.sourceId,l.eventId,l.currencyCode,l.grossPaidAmount,l.processedRefundAmount,
      l.chargebackAmount,l.netEligibleSales,l.sourceAuthorities.commercial]);
    if(seen.has(key)){if(seen.get(key)!==fingerprint)return null;continue;}
    seen.set(key,fingerprint);
    if(l.currencyCode!==c)continue;
    if(!["authoritative","transaction_snapshotted"].includes(l.sourceAuthorities.commercial))return null;
    const paid=minor(l.grossPaidAmount),returned=minor(l.processedRefundAmount),reversed=minor(l.chargebackAmount);
    const eligible=minor(l.netEligibleSales);
    if(Math.min(paid,returned,reversed)<0||paid-returned-reversed!==eligible)return null;
    gross+=paid;refunds+=returned;chargebacks+=reversed;net+=eligible;
    orders.set(l.orderId,(orders.get(l.orderId)??0)+eligible);
  }
  if(gross!==minor(t.grossPaidSales)||refunds!==minor(t.processedRefunds)||
    chargebacks!==minor(t.chargebacks)||net!==minor(t.netEligibleSales))return null;
  const matched:{orderId:string;opportunityId:string;route:Match["route"];eligibleMinor:number}[]=[];
  let unmatchedMinor=0;
  for(const [orderId,eligibleMinor] of orders){
    const candidates=links.filter(x=>x.tenantId===i.tenantId&&x.orderId===orderId);
    const link=candidates[0];
    if(!link?.opportunityId?.trim()||!["assisted","self-service"].includes(link.route)||
      candidates.some(x=>!x.consentReference?.trim()||x.opportunityId!==link.opportunityId||x.route!==link.route)){
      unmatchedMinor+=eligibleMinor;continue;
    }
    matched.push({orderId,opportunityId:link.opportunityId,route:link.route,eligibleMinor});
  }
  return {scope,grossMinor:gross,refundMinor:refunds,chargebackMinor:chargebacks,eligibleMinor:net,
    matched,unmatchedOrders:orders.size-matched.length,unmatchedMinor};
}

// Only Finance-recognised net amounts and billed, explicitly allocated costs can enter ROI.
// A ticket sale or a beneficiary payout alone cannot establish AIRE revenue.
type Receipt={tenantId:string;opportunityId:string;currencyCode:string;period:string;reference:string;minor:number};
export function commercialReturn(scope:Omit<Receipt,"reference"|"minor">,recognised:Receipt[]|null,costs:Receipt[]|null){
  function total(rows:Receipt[]|null,expense:boolean){
    if(!rows?.length||!scope.tenantId||!scope.opportunityId||!scope.period||!["GBP","ZAR"].includes(scope.currencyCode))return null;
    const seen=new Map<string,number>();
    let sum=0;
    for(const r of rows){
      if(r.tenantId!==scope.tenantId||r.opportunityId!==scope.opportunityId||r.currencyCode!==scope.currencyCode||
        r.period!==scope.period||!r.reference?.trim()||!Number.isSafeInteger(r.minor)||(expense&&r.minor<0))return null;
      const key=r.reference.trim();
      if(seen.has(key)){if(seen.get(key)!==r.minor)return null;continue;}
      seen.set(key,r.minor);sum+=r.minor;
      if(!Number.isSafeInteger(sum))return null;
    }
    return sum;
  }
  const netMinor=total(recognised,false),costMinor=total(costs,true);
  return {netMinor,costMinor,roi:netMinor!==null&&costMinor!==null&&costMinor>0?(netMinor-costMinor)/costMinor:null};
}
