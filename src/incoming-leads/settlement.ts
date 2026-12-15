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

// Product-local inputs after the Root and Finance receivers verify authority and scope.
// Never populate these from conversion notes, analytics consent, or browser input.
type OrderAttribution = Match & {
  version: 1;
  bindingReference: string;
  state: "GRANTED" | "WITHDRAWN";
};

type ProcessedReversal = {
  tenantId: string;
  beneficiaryId: string;
  orderId: string;
  orderItemId: string;
  currencyCode: string;
  reference: string;
  kind: "REFUND" | "CHARGEBACK";
  state: "PROCESSED" | "PENDING";
  amountMinor: number;
};

type SettlementEvidence = {
  orders: readonly OrderAttribution[] | null;
  reversals: readonly ProcessedReversal[] | null;
  recognised: Receipt[] | null;
  billedCosts: Receipt[] | null;
};

export function reconcileConsentedSettlement(
  statement: Statement,
  scope: Scope,
  opportunity: { id: string; period: string },
  evidence: SettlementEvidence,
) {
  const confirmed = new Map<string, ProcessedReversal>();
  const unresolvedOrders = new Set<string>();
  for (const reversal of evidence.reversals ?? []) {
    if (reversal.tenantId !== scope.tenantId || reversal.beneficiaryId !== scope.beneficiaryId ||
        reversal.currencyCode !== scope.currencyCode || reversal.state !== "PROCESSED") continue;
    if (!reversal.reference.trim() || !Number.isSafeInteger(reversal.amountMinor) || reversal.amountMinor <= 0 ||
        !["REFUND", "CHARGEBACK"].includes(reversal.kind)) {
      unresolvedOrders.add(reversal.orderId);
      continue;
    }
    const reference = reversal.reference.trim();
    const prior = confirmed.get(reference);
    if (prior && (prior.orderId !== reversal.orderId || prior.orderItemId !== reversal.orderItemId ||
        prior.kind !== reversal.kind || prior.amountMinor !== reversal.amountMinor)) {
      unresolvedOrders.add(prior.orderId);
      unresolvedOrders.add(reversal.orderId);
    }
    confirmed.set(reference, reversal);
  }

  const itemKey = (row: { orderId: string; orderItemId: string }) => JSON.stringify([row.orderId, row.orderItemId]);
  const scopedLines = statement.lines.filter(line => line.currencyCode === scope.currencyCode);
  const scopedItems = new Set(scopedLines.map(itemKey));
  const reversalsByItem = new Map<string, { refund: number; chargeback: number }>();
  for (const reversal of confirmed.values()) {
    const key = itemKey(reversal);
    if (!scopedItems.has(key)) {
      unresolvedOrders.add(reversal.orderId);
      continue;
    }
    const total = reversalsByItem.get(key) ?? { refund: 0, chargeback: 0 };
    if (reversal.kind === "REFUND") total.refund += reversal.amountMinor;
    else total.chargeback += reversal.amountMinor;
    reversalsByItem.set(key, total);
  }

  const links: Match[] = [];
  for (const line of scopedLines) {
    const confirmedAmounts = reversalsByItem.get(itemKey(line)) ?? { refund: 0, chargeback: 0 };
    if (minor(line.processedRefundAmount) !== confirmedAmounts.refund || minor(line.chargebackAmount) !== confirmedAmounts.chargeback) {
      unresolvedOrders.add(line.orderId);
    }
  }

  const ordersWithUnusableConsent = new Set((evidence.orders ?? [])
    .filter(link => link.tenantId === scope.tenantId &&
      (link.version !== 1 || link.state !== "GRANTED" || !link.bindingReference.trim() || !link.consentReference.trim()))
    .map(link => link.orderId));
  for (const link of evidence.orders ?? []) {
    if (link.tenantId === scope.tenantId && !unresolvedOrders.has(link.orderId) && !ordersWithUnusableConsent.has(link.orderId)) {
      links.push(link);
    }
  }

  const sales = reconcilePaidSales(statement, scope, links);
  if (!sales) return null;
  const hasMatchedOpportunity = sales.matched.some(row => row.opportunityId === opportunity.id);
  const finance = commercialReturn(
    { tenantId: scope.tenantId, opportunityId: opportunity.id, currencyCode: scope.currencyCode, period: opportunity.period },
    hasMatchedOpportunity ? evidence.recognised : null,
    hasMatchedOpportunity ? evidence.billedCosts : null,
  );
  return { sales, finance };
}

// Exact read subset of the existing EventSuite Root receipt. Ingress must verify
// producer provenance before passing any receipt to this consumer.
type RootSettlementReceipt = {
  contractVersion: "eventsuite.aire-settlement-receipt.v1";
  disposition: "matched";
  scope: Pick<Scope, "tenantId" | "beneficiaryId" | "currencyCode"> & { eventId: string; orderId: string };
  statement: Pick<Scope, "statementId" | "version" | "sourceRevision">;
  orders: readonly OrderAttribution[];
  reversals: readonly ProcessedReversal[];
  items: readonly Pick<SettlementLine, "orderItemId" | "sourceId" | "grossPaidAmount" | "processedRefundAmount" | "chargebackAmount">[];
};

export function reconcileRootSettlementReceipts(
  statement: Statement,
  scope: Scope,
  opportunity: { id: string; period: string },
  receipts: readonly RootSettlementReceipt[],
  finance: Pick<SettlementEvidence, "recognised" | "billedCosts">,
) {
  const orders: OrderAttribution[] = [];
  const reversals: ProcessedReversal[] = [];
  const covered = new Map<string, Set<string>>();
  const blocked = new Set<string>();
  for (const receipt of receipts) {
    const orderScope = receipt.scope;
    const identity = receipt.statement;
    if (receipt.contractVersion !== "eventsuite.aire-settlement-receipt.v1" || receipt.disposition !== "matched" ||
        orderScope.tenantId !== scope.tenantId || orderScope.beneficiaryId !== scope.beneficiaryId ||
        orderScope.currencyCode !== scope.currencyCode || identity.statementId !== scope.statementId ||
        identity.version !== scope.version || identity.sourceRevision !== scope.sourceRevision) continue;

    const lines = statement.lines.filter(line => line.eventId === orderScope.eventId &&
      line.orderId === orderScope.orderId && line.currencyCode === scope.currencyCode);
    const itemIds = new Set(lines.map(line => line.orderItemId));
    const expected = [...itemIds];
    const actual = new Set(receipt.items.map(item => item.orderItemId));
    if (!expected.length || actual.size !== receipt.items.length || actual.size !== expected.length ||
        receipt.items.some(item => !lines.some(line => line.orderItemId === item.orderItemId &&
          line.sourceId === item.sourceId && line.grossPaidAmount === item.grossPaidAmount &&
          line.processedRefundAmount === item.processedRefundAmount && line.chargebackAmount === item.chargebackAmount)) ||
        receipt.orders.length !== 1 || receipt.orders.some(order => order.orderId !== orderScope.orderId ||
          order.tenantId !== scope.tenantId) ||
        receipt.reversals.some(row => row.orderId !== orderScope.orderId || row.tenantId !== scope.tenantId ||
          row.beneficiaryId !== scope.beneficiaryId || row.currencyCode !== scope.currencyCode ||
          row.state !== "PROCESSED" || !itemIds.has(row.orderItemId))) {
      blocked.add(orderScope.orderId);
      continue;
    }
    const events = covered.get(orderScope.orderId) ?? new Set<string>();
    events.add(orderScope.eventId);
    covered.set(orderScope.orderId, events);
    orders.push(...receipt.orders);
    reversals.push(...receipt.reversals);
  }

  const attachments = new Map<string, string>();
  for (const order of orders) {
    const identity = JSON.stringify([order.version, order.opportunityId, order.route,
      order.state, order.bindingReference, order.consentReference]);
    const previous = attachments.get(order.orderId);
    if (previous && previous !== identity) blocked.add(order.orderId);
    attachments.set(order.orderId, identity);
  }

  for (const line of statement.lines) {
    if (line.currencyCode === scope.currencyCode && !covered.get(line.orderId)?.has(line.eventId)) {
      blocked.add(line.orderId);
    }
  }
  return reconcileConsentedSettlement(statement, scope, opportunity, {
    ...finance, orders: orders.filter(order => !blocked.has(order.orderId)), reversals,
  });
}
