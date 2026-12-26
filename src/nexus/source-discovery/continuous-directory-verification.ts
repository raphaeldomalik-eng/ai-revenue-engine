import {deadlineStore} from './directory-claim.ts';
import {visitMark,thinPageIsFinal,PAGE_HAS_ALMOST_NO_CONTENT} from './crawl-disposition.ts';
import {isThinPage} from './crawler.ts';
import {activeDirectoryAuditConfig,prepareDirectoryAudit} from './directory-audit-capture.ts';
import {contentCoverage} from "./content-coverage.ts";
import {resultStoreTerminalUrlHistory} from './terminal-url-history.ts';
import {classifyCrawlDisposition} from './crawl-disposition.ts';
import {storedDirectoryVerifierAcquisition} from './stored-directory-verifier.ts';
import {createHash} from 'node:crypto';
import {validateResearchRequest,validateResearchResult} from '../contracts.ts';
import {boundCrawlWarnings,boundStoredCrawlWarnings,executeResearchRequest,InMemoryNexusResultStore,retryableProviderFailure,type NexusResultStore,type ProviderResult} from '../executor.ts';
import {createPublicWebProvider,withVerifiedNexusOrigin} from '../public-web.ts';
import {assessWebsiteIdentity,candidateRejection} from '../official-website-discovery.ts';
import {cleanVenueName} from '../search/discovery-ladder.ts';
import {decidingEvidence} from './deciding-evidence.ts';
import {visibleText} from './html.ts';
import {withoutVisitorText} from './extractors/address-safety.ts';
import {acceptVenueEmail} from '../venue-email.ts';
import {parseNexusEnvelope,verifyNexusSignature,NEXUS_MAX_BODY_BYTES} from '../transport.ts';
import {extractFromFetchedDocuments,type CrawlOutput,type FetchLike,type ResolveHost} from './crawler.ts';
import {incompleteness,policyHash,validateStandingPolicy,standingPolicyAllows,runContinuousDirectoryTick,type ContinuousLedger,type DirectoryWork} from './continuous-directory-policy.ts';
import {validatedVerificationRecovery,type RecoveryPolicy,type RecoveryEntry} from './continuous-directory-recovery.ts';
import type {RenderAdapter} from './render.ts';

type ContinuationEntry={queueId:string;requestId:string;identityKey:string;host:string};
type Continuation={sourcePolicyId:string;sourcePolicySha256:string;originalRequestBudget:number;priorRequestCount:number;additionalRequestBudget:number;entries:ContinuationEntry[]};
export type VerificationPolicy=RecoveryPolicy&{continuation?:Continuation};
/** renderAdapter: injected only by the private SA render service; Vercel passes none (JavaScript-only pages stay unrendered). */
export type DirectoryVerificationOptions={auditCapture?:unknown;policy:VerificationPolicy;approvedPolicyHash:string;secret:string;store:NexusResultStore;ledger:ContinuousLedger;now?:()=>number;deadlineAt?:number;fetchImpl?:FetchLike;resolveHost?:ResolveHost;renderAdapter?:RenderAdapter;continuationReady?:(entry:ContinuationEntry,now:string)=>Promise<boolean>;recoveryReady?:(entry:RecoveryEntry,now:string)=>Promise<boolean>};
export function validatedVerificationContinuation(policy:VerificationPolicy):Continuation|null{
 const c=policy.continuation;if(!c)return null;
 const window=Date.parse(policy.validUntil??'')-Date.parse(policy.validFrom);
 if(!c.sourcePolicyId||!/^[a-f0-9]{64}$/.test(c.sourcePolicySha256)||c.originalRequestBudget!==6||c.priorRequestCount!==3||c.additionalRequestBudget!==3
  ||c.entries?.length!==2||new Set(c.entries.map(e=>e.queueId)).size!==2||c.entries.some(e=>!/^[a-f0-9]{64}$/.test(e.queueId)||!e.requestId||!e.identityKey||!e.host)
  ||policy.actions?.length!==1||policy.actions[0]!=='VERIFY_WEBSITE'||policy.countries.length!==1||policy.countries[0]!=='GB'
  ||policy.maxVenuesPerDay!==2||policy.maxRequestsPerDay!==6||policy.maxRequestsPerVenue!==3||policy.maxBatchVenues!==2
  ||policy.minHostDelayMs<2000||policy.maxAttempts!==1||!Number.isFinite(window)||window<=0||window>30*60*1000
  ||policy.paidProviderBudgetUsd!==0||policy.publicationAllowed!==false||policy.outreachAllowed!==false)throw Error('DIRECTORY_CONTINUATION_SCOPE_INVALID');
 return c;
}
import {verificationKey,reconcileVerification} from './verification-history.ts';
const cacheReceipt={cacheReused:1,executed:0,actualHttpRequestsKnown:0,knownCostUsd:0};

/** What a stored verification is bound to. The read-only outcome route checks the same binding. */
export function verificationFingerprint(input:ReturnType<typeof validateResearchRequest>,context:{queueId?:unknown;requestBudget?:unknown;gaps?:unknown},policySha256:unknown){
 return policyHash({subject:input.subject,purpose:input.researchPurpose,facts:input.requestedFactTypes,context:input.researchContext,evidenceRefs:input.existingEvidenceRefs,freshness:input.freshnessRequirements,policy:policySha256,queue:context.queueId,budget:context.requestBudget,gaps:context.gaps});
}

/** Neutral research only: website authority does not establish canonical identity or venue type. */
export async function handleDirectoryVerificationRequest(request:Request,options:DirectoryVerificationOptions):Promise<Response>{
 const nowMs=options.now?.()??Date.now(),now=new Date(nowMs).toISOString();
 try{validateStandingPolicy(options.policy,options.approvedPolicyHash,now)}catch{return Response.json({code:'DIRECTORY_STANDING_POLICY_INACTIVE'},{status:404})}
 let continuation:Continuation|null;
 try{continuation=validatedVerificationContinuation(options.policy)}catch{return Response.json({code:'DIRECTORY_CONTINUATION_SCOPE_INVALID'},{status:404})}
 let recovery:ReturnType<typeof validatedVerificationRecovery>;
 try{recovery=validatedVerificationRecovery(options.policy)}catch{return Response.json({code:'DIRECTORY_RECOVERY_SCOPE_INVALID'},{status:404})}
 if(continuation&&recovery)return Response.json({code:'DIRECTORY_RECOVERY_SCOPE_INVALID'},{status:404});
 if(!standingPolicyAllows(options.policy,'VERIFY_WEBSITE'))return Response.json({code:'DIRECTORY_VERIFICATION_INACTIVE'},{status:404});
 const reader=request.body?.getReader();if(!reader)return Response.json({code:'BODY_REQUIRED'},{status:400});
 const chunks:Uint8Array[]=[];let length=0;
 while(true){const {done,value}=await reader.read();if(done)break;length+=value.length;if(length>NEXUS_MAX_BODY_BYTES){await reader.cancel();return Response.json({code:'NEXUS_PAYLOAD_TOO_LARGE'},{status:413})}chunks.push(value)}
 const body=Buffer.concat(chunks).toString('utf8');
 if(!options.secret||!verifyNexusSignature(request.headers.get('x-nexus-signature'),request.headers.get('x-nexus-timestamp'),body,options.secret,nowMs))return Response.json({code:'NEXUS_SIGNATURE_INVALID'},{status:401});
 try{
  const raw=parseNexusEnvelope(body);
  if(raw.contractVersion!=='nexus.research-request.v1'||raw.originatingProduct!=='event_suite_resources'||raw.researchPurpose!=='SOURCE_ENTITY_CLASSIFICATION'||(raw.subject as {entityType?:string})?.entityType!=='UNKNOWN'||JSON.stringify(raw.providerAllowances)!=='["PUBLIC_WEB"]'||(raw.costCeiling as {currency?:string;amount?:number})?.currency!=='USD'||(raw.costCeiling as {amount?:number})?.amount!==0)return Response.json({code:'DIRECTORY_VERIFICATION_SCOPE'},{status:403});
  const input=validateResearchRequest(raw),context=JSON.parse(body).directoryContext;
  const research=input.researchContext,seed=research?.targetWebsite;
  const entry=continuation?.entries.find(e=>e.queueId===context?.queueId);
  const recoveryEntry=recovery?.entries.find(e=>e.queueId===context?.queueId);
  const policyBound=continuation?Boolean(entry&&context?.policyId===continuation.sourcePolicyId&&context?.policySha256===continuation.sourcePolicySha256
    &&entry.requestId===input.requestId&&entry.identityKey===context.identityKey&&entry.host===new URL(seed??'https://invalid.example').hostname.toLowerCase()
    &&context.requestBudget===continuation.originalRequestBudget&&context.attempts===1)
   :recovery?Boolean(recoveryEntry&&context?.policyId===recoveryEntry.sourcePolicyId&&context?.policySha256===recoveryEntry.sourcePolicySha256
    &&recoveryEntry.requestId===input.requestId&&recoveryEntry.identityKey===context.identityKey
    &&recoveryEntry.host===new URL(seed??'https://invalid.example').hostname.toLowerCase()
    &&context.requestBudget===recovery.originalRequestBudget&&context.attempts===0)
   :context?.policyId===options.policy.policyId&&context?.policySha256===options.approvedPolicyHash;
  if(!policyBound||context?.action!=='VERIFY_WEBSITE')return Response.json({code:'DIRECTORY_POLICY_BINDING_REQUIRED'},{status:403});
  const identity=input.subject.canonicalEntityId?'canonical:'+input.subject.canonicalEntityId:input.subject.candidateReference?.sourceSystem+':'+input.subject.candidateReference?.sourceRecordId;
  if(context.identityKey!==identity||context.country!==research?.territory||!options.policy.countries.includes(context.country)||!input.existingEvidenceRefs.includes(context.evidenceRef))return Response.json({code:'DIRECTORY_SUBJECT_BINDING_REQUIRED'},{status:403});
  if(options.policy.allowedIdentityKeys&&!options.policy.allowedIdentityKeys.includes(identity))return Response.json({code:'DIRECTORY_COHORT_BINDING_REQUIRED'},{status:403});
  if(context.canonicalImportAllowed!==false||policyHash(context.sourceLineage??[])!==policyHash(research?.existingFacts?.find(f=>f.fieldName==='sourceLineage')?.value??[]))return Response.json({code:'DIRECTORY_LINEAGE_BINDING_REQUIRED'},{status:403});
  if(!seed||!research?.targetName||!research.locality||candidateRejection(seed)||!context.queueId||!Number.isSafeInteger(context.attempts)||context.attempts<0||!Number.isSafeInteger(context.requestBudget)||context.requestBudget<1||context.requestBudget>(continuation?.originalRequestBudget??recovery?.originalRequestBudget??options.policy.maxRequestsPerVenue)||!Array.isArray(context.gaps)||!context.gaps.length)return Response.json({code:'DIRECTORY_VERIFICATION_CONTEXT_REQUIRED'},{status:400});
  const fingerprint=verificationFingerprint(input,context,continuation?.sourcePolicySha256??recoveryEntry?.sourcePolicySha256??options.approvedPolicyHash);
  // Results stored before the warnings bound replay with the same bound applied.
  const key=verificationKey(input.idempotencyKey),stored=await options.store.get(key),cached=stored?boundStoredCrawlWarnings(stored):stored;
  const cacheOnly=request.headers.get('x-nexus-cache-only')==='true';
  if(cacheOnly&&!cached)return Response.json({code:'DIRECTORY_CACHED_RESULT_REQUIRED'},{status:409});
  if(cached&&cached.directoryRequestSha256!==fingerprint)return Response.json({code:'DIRECTORY_REPLAY_SUBJECT_MISMATCH'},{status:409});
  // A historical finite-budget error does not invalidate positively proven
  // retained evidence. This exact-scope cache-only view cannot retry research,
  // replace the original cache, or complete/change its historical retry guard.
  // Continuation/recovery policies retain their existing separate controls.
  if(cacheOnly&&cached&&retryableProviderFailure(cached)&&!continuation&&!recovery){
   const reservation=cached.directoryReservation as Parameters<ContinuousLedger['complete']>[0]|undefined;
   if(!reservation||reservation.policyId!==options.policy.policyId||reservation.policySha256!==options.approvedPolicyHash||reservation.identityKey!==identity||reservation.queueId!==context.queueId
    ||reservation.country!==context.country||reservation.host!==new URL(seed).hostname.toLowerCase()||reservation.action!=='VERIFY_WEBSITE'||reservation.requestBudget!==context.requestBudget)return Response.json({code:'DIRECTORY_CACHED_RESERVATION_SCOPE'},{status:409});
   const recovered=storedDirectoryVerifierAcquisition(cached,input),recoveredVerification=recovered.directoryVerification as {state?:string}|undefined;
   const positive=recovered!==cached&&recovered.status==='COMPLETED'&&recoveredVerification?.state==='VERIFIED'&&Array.isArray(recovered.evidence)&&recovered.evidence.some((e:{payload?:{storedVerifierRecovery?:{version?:number};firstPassAcquisition?:{publicContacts?:Array<{type:string;reviewRequired?:boolean}>}}})=>e.payload?.storedVerifierRecovery?.version===2&&e.payload.firstPassAcquisition?.publicContacts?.some(c=>c.type==='EMAIL'&&c.reviewRequired===false));
   if(!positive)return Response.json({code:'DIRECTORY_CACHED_RESULT_REQUIRED'},{status:409});
   return Response.json({result:validateResearchResult(recovered),verification:recoveredVerification,receipt:cacheReceipt});
  }
  if(cacheOnly&&cached&&retryableProviderFailure(cached))return Response.json({code:'DIRECTORY_CACHED_RESULT_REQUIRED'},{status:409});
  if(continuation){
   if(!entry||!cached)return Response.json({code:'DIRECTORY_CONTINUATION_ORIGINAL_REQUIRED'},{status:409});
   const prior=cached.directoryReservation as Parameters<ContinuousLedger['complete']>[0]|undefined;
   if(!retryableProviderFailure(cached)){
    if(prior?.policyId!==options.policy.policyId||prior.policySha256!==options.approvedPolicyHash||prior.queueId!==entry.queueId||prior.identityKey!==entry.identityKey)
     return Response.json({code:'DIRECTORY_CONTINUATION_ALREADY_FINAL'},{status:409});
   }else{
    if(cached.directoryRequestCount!==continuation.priorRequestCount||!prior||prior.policyId!==continuation.sourcePolicyId||prior.policySha256!==continuation.sourcePolicySha256||prior.queueId!==entry.queueId||prior.identityKey!==entry.identityKey)
     return Response.json({code:'DIRECTORY_CONTINUATION_ORIGINAL_REQUIRED'},{status:409});
    if(!options.continuationReady||!await options.continuationReady(entry,now))return Response.json({code:'DIRECTORY_CONTINUATION_NOT_READY'},{status:409});
   }
  }
  if(recoveryEntry){
   if(recoveryEntry.mode==='UNRESERVED'){
    if(cached&&retryableProviderFailure(cached))return Response.json({code:'DIRECTORY_RECOVERY_ORIGINAL_UNEXPECTED'},{status:409});
    if(!cached&&(!options.recoveryReady||!await options.recoveryReady(recoveryEntry,now)))return Response.json({code:'DIRECTORY_RECOVERY_NOT_READY'},{status:409});
   }else if(!cached)return Response.json({code:'DIRECTORY_RECOVERY_ORIGINAL_REQUIRED'},{status:409});
   else if(retryableProviderFailure(cached)){
    const prior=cached.directoryReservation as Parameters<ContinuousLedger['complete']>[0]|undefined;
    if(cached.directoryRequestCount!==recoveryEntry.priorRequestCount||!prior||prior.policyId!==recoveryEntry.sourcePolicyId
      ||prior.policySha256!==recoveryEntry.sourcePolicySha256||prior.queueId!==recoveryEntry.queueId||prior.identityKey!==recoveryEntry.identityKey
      ||!options.recoveryReady||!await options.recoveryReady(recoveryEntry,now))return Response.json({code:'DIRECTORY_RECOVERY_ORIGINAL_REQUIRED'},{status:409});
   }
  }
  if(cached&&!retryableProviderFailure(cached)){
   const reservation=cached.directoryReservation as Parameters<ContinuousLedger['complete']>[0]|undefined;
   if(!reservation||reservation.policyId!==options.policy.policyId||reservation.policySha256!==options.approvedPolicyHash||reservation.identityKey!==identity||reservation.queueId!==context.queueId)return Response.json({code:'DIRECTORY_CACHED_RESERVATION_SCOPE'},{status:409});
   const view=storedDirectoryVerifierAcquisition(cached,input);
   const decision=view.directoryVerification as {state:string};
   if(request.headers.get('x-nexus-cache-only')!=='true')await options.ledger.complete({...reservation,state:decision.state==='VERIFIED'?'COMPLETED':'QUARANTINED',requestCount:Number(cached.directoryRequestCount),costUsd:0,nextAttemptAt:null,resultRef:input.requestId,...incompleteness(visitMark(cached.directoryCrawlReceipt as Parameters<typeof visitMark>[0]))});
   return Response.json({result:validateResearchResult(view),verification:decision,receipt:cacheReceipt});
  }
  const previous=await options.store.verificationHistory?.({identityKey:identity,policyId:options.policy.policyId,
    policySha256:options.approvedPolicyHash,country:context.country,requestId:input.requestId,
    since:new Date(nowMs-options.policy.freshnessHours*3600000).toISOString()})??[];
  const executionBudget=continuation?.additionalRequestBudget??(recoveryEntry?.mode==='RETRYABLE'?recovery?.additionalRequestBudget:undefined)??context.requestBudget;
  const item={queueId:context.queueId,identityKey:identity,country:context.country,verifiedSourceUrl:seed,verifiedAt:null,evidenceRef:context.evidenceRef,entityType:'UNKNOWN',gaps:context.gaps,ownership:'INTERNAL',status:'PENDING',attempts:continuation||recoveryEntry?0:context.attempts,requestBudget:executionBudget,runId:context.runId,action:'VERIFY_WEBSITE'} as DirectoryWork;
  let result:ReturnType<typeof validateResearchResult>|null=null;
  let verification:{state:string;url:string|null;evidenceRef:string|null;signals:string[];reason:string}|null=null;
  let crawlReceipt:Record<string,unknown>|null=null;
  let underway=false;
  const receipt=await runContinuousDirectoryTick([item],options.policy,options.approvedPolicyHash,options.ledger,async(_work,reservation)=>{
   const observation:{crawl:CrawlOutput|null;identityFacts?:Parameters<typeof decidingEvidence>[0]['identityFacts']}={crawl:null};
    const auditConfig=activeDirectoryAuditConfig(options.auditCapture,input.requestId,options.now?.()??Date.now());
    const audit=auditConfig?await prepareDirectoryAudit({config:auditConfig,binding:{requestId:input.requestId,requestSha256:fingerprint,identityKey:identity,queueId:context.queueId,policySha256:options.approvedPolicyHash,runId:context.runId??null,attempt:context.attempts+1,reservationKey:reservation.reservationKey},store:options.store.privateAuditStore,now:options.now??Date.now}):null;
   let directoryAudit=cached?.directoryAudit;
   const address=research.existingFacts?.find(f=>f.fieldName==='formattedAddress')?.value;
   const assessPage=(venueName:string,documents:CrawlOutput['documents'],finalUrl:string,
     extraction=extractFromFetchedDocuments(documents,['IDENTITY','SOURCE_CLASSIFICATION','PUBLIC_CONTACT'],venueName))=>{
    return assessWebsiteIdentity({venueName,country:context.country,heldAddress:typeof address==='string'?address:null,
      context:withVerifiedNexusOrigin(input,research),finalUrl,identityFacts:extraction.identityFacts,contactObservations:extraction.publicContacts,
      requireOperatedSite:/^directory-search:/.test(String(context.evidenceRef??'')),documents});
   };
   const provider=createPublicWebProvider({
     directoryIdentity:docs=>assessPage(research.targetName!,docs,docs[0]!.url).verified,
     auditCapture:audit?.sink,emailGoal:true,venueContent:true,terminalUrlHistory:options.store.terminalUrlHistory??resultStoreTerminalUrlHistory(options.store),fetchImpl:options.fetchImpl,resolveHost:options.resolveHost,renderAdapter:options.renderAdapter,now:()=>now,budget:{maxPages:4,maxRequests:executionBudget,maxBytesPerResponse:1_000_000,maxRedirects:2,maxRetries:0,timeoutMs:8000,minRequestDelayMs:options.policy.minHostDelayMs},onCrawl:async crawl=>{observation.crawl=crawl;if(audit)directoryAudit=await audit.finish(crawl)}});
   const adapted=async(args:Parameters<typeof provider>[0]):Promise<ProviderResult>=>{
    const value=await provider(args),crawl=observation.crawl;
    if(!crawl)throw Error('VERIFICATION_REQUEST_USAGE_UNKNOWN');
    const allExtracted=extractFromFetchedDocuments(crawl.documents,['IDENTITY','PUBLIC_CONTACT','VENUE_FACTS','IMAGE_CANDIDATES','EVENTS','SOURCE_CLASSIFICATION'],research.targetName!);
    const observed=allExtracted.publicContacts;observation.identityFacts=allExtracted.identityFacts;
    const contactConflict=allExtracted.warnings.find(w=>w.startsWith("MAILTO_LABEL_CONFLICT:"));
    const warnings=boundCrawlWarnings(contactConflict?[contactConflict,...crawl.stats.warnings]:crawl.stats.warnings);
    // Inventory names often carry descriptors ("ANRÁN : Luxury Boutique Wedding Venue"). The trading name is tried
    // only when the held name fails; location, operator and conflict checks are unchanged.
    const assess=(venueName:string)=>assessPage(venueName,crawl.documents,crawl.finalUrl,
      venueName===research.targetName ? allExtracted : undefined);
    const tradingName=cleanVenueName(research.targetName!);let assessment=assess(research.targetName!);
    if(!assessment.verified&&!assessment.reason.includes('CONFLICT')&&tradingName!==research.targetName)assessment=assess(tradingName);
    const siteEvidence=value.evidence.find(e=>(e.payload as {kind?:string})?.kind==='FIRST_PARTY_WEBSITE');
    // Keep the literal retrieved URL for Nexus's exact first-pass binding.
    // The path grant stays in the signals and is recomputed for acquisition.
    const verifiedUrl = assessment.scopeUrl && assessment.scopeUrl !== crawl.finalUrl + "/"
      ? assessment.scopeUrl : crawl.finalUrl;
    const verificationHistory=reconcileVerification(previous,{
      state:assessment.verified?'VERIFIED':'UNVERIFIED',reason:assessment.reason,
      url:assessment.verified?verifiedUrl:null,evidenceRef:siteEvidence?.evidenceRef??null
    },seed);
    if(assessment.verified&&verificationHistory.disposition==='RECONCILIATION_REQUIRED'){
      assessment={verified:false,state:'UNVERIFIED',path:null,nameSignal:true,reason:'VERIFICATION_HISTORY_CONFLICT',signals:[]};
    }
    const state=crawl.stats.status==='BLOCKED'?'BLOCKED':assessment.verified?'VERIFIED':'UNVERIFIED';
    // A group-operator property page is verified as its path prefix (the signals carry "verified scope: PATH_PREFIX").
    verification={state,url:assessment.verified?verifiedUrl:null,evidenceRef:siteEvidence?.evidenceRef??null,signals:assessment.signals,reason:assessment.reason};
    // Review telemetry from this exact existing crawl, never another fetch or
    // additional contact acceptance policy. Rejected observations stay evidence.
    const accepted=(siteEvidence?.payload as {contacts?:Array<{type:string;value:string;sourceUrl:string}>})?.contacts??[];
    const thinPage=!assessment.verified&&crawl.documents.length===1&&isThinPage(crawl.documents[0]!);
    let disposition=classifyCrawlDisposition(crawl,{thinPage,identityVerified:assessment.verified,contactAccepted:accepted.some(c=>c.type==='EMAIL')});
    if(disposition.code==='THIN_PAGE'&&thinPageIsFinal((cached?.directoryCrawlReceipt as {disposition?:{code?:string}}|undefined)?.disposition?.code,context.attempts,options.policy.maxAttempts)){
      disposition={...disposition,retryable:false};
      verification={...verification,reason:PAGE_HAS_ALMOST_NO_CONTENT};
    }
    crawlReceipt={...crawl.stats,warnings,disposition,unreadByKind:crawl.observability?.unreadByKind,finalUrl:crawl.finalUrl,evidenceManifest:crawl.evidenceManifest,
      contactObservations:observed.slice(0,100).map(c=>{const verdict=c.type==='EMAIL'?acceptVenueEmail(c.value,c.sourceUrl,research.targetName!,c.label??''):null;
       const supported=assessment.verified&&accepted.some(a=>a.type===c.type&&a.value.toLowerCase()===c.value.toLowerCase()&&a.sourceUrl===c.sourceUrl);
       return {...c,accepted:supported,rejectionReason:supported?null:verdict&&!verdict.accepted?verdict.reason:!assessment.verified?'WEBSITE_IDENTITY_UNRESOLVED':'NOT_ACCEPTED_BY_EXISTING_SOURCE_SCOPE',...(c.type==='CONTACT_FORM'?{usability:'OBSERVED_NOT_USABILITY_CONFIRMED'}:{})};}),
      contactObservationsOmitted:Math.max(0,observed.length-100)};
    const retryable=!assessment.verified&&disposition.retryable;
    const observedFacts=assessment.verified?value.facts.map(f=>f.fieldName==='officialWebsite'?{...f,value:verifiedUrl,confidence:0.95}:f):[];
    if(assessment.verified&&siteEvidence)observedFacts.push({subjectEntityType:'UNKNOWN',canonicalEntityId:input.subject.canonicalEntityId,fieldName:'sourceTextExcerpt',value:crawl.documents.map(d=>visibleText(withoutVisitorText(d.body))).join('\n').slice(0,6000),evidenceRef:siteEvidence.evidenceRef,confidence:1,observedAt:now});
    // Preserve structured observations from THIS crawl for Nexus's existing
    // classified acquisition consumer. Verification does not grant publication
    // or canonical authority, and an unverified site exports no such handoff.
    crawlReceipt.contentCoverage=contentCoverage(allExtracted,{requestedExtractors:['IDENTITY','PUBLIC_CONTACT','VENUE_FACTS','IMAGE_CANDIDATES','EVENTS','SOURCE_CLASSIFICATION'],stopReason:crawl.observability?.stopReason,retrievalStatus:crawl.stats.status,documentCount:crawl.documents.length});
    const extracted=assessment.verified?allExtracted:null;
    if(extracted)for(const image of extracted.imageCandidates)extracted.evidenceRefs.push('image:'+createHash('sha256').update(image.sourceImageUrl).digest('hex').slice(0,24));
    const acquisition=extracted&&siteEvidence&&['COMPLETED','PARTIAL'].includes(crawl.stats.status)?{
      version:1,requestId:input.requestId,
      source:{verifiedUrl:seed,finalUrl:crawl.finalUrl,observedAt:now,sourceHash:createHash('sha256').update(crawl.documents.map(d=>`${d.url}:${d.sourceHash}`).join('\n')).digest('hex')},
      crawl:{...crawl.stats,warnings,retryable:false,evidenceManifest:crawl.evidenceManifest?{...crawl.evidenceManifest,pages:crawl.evidenceManifest.pages.map(p=>({...p,evidenceRefs:[...new Set([...([...extracted.identityFacts,...extracted.publicContacts,...extracted.venueFacts].filter(f=>f.sourceUrl===p.url).map(f=>f.evidenceRef)),...extracted.imageCandidates.filter(i=>i.sourcePageUrl===p.url).map(i=>'image:'+createHash('sha256').update(i.sourceImageUrl).digest('hex').slice(0,24))])]}))}:null},
      identityFacts:extracted.identityFacts.slice(0,100).map(f=>({...f,subjectEntityType:'UNKNOWN',canonicalEntityId:input.subject.canonicalEntityId,confidence:0.8,observedAt:now})),
      publicContacts:extracted.publicContacts.slice(0,100).map(c=>{const verdict=c.type==='EMAIL'?acceptVenueEmail(c.value,c.sourceUrl,research.targetName!,c.label??''):null;return {...c,observedAt:now,reviewRequired:c.reviewRequired||!accepted.some(a=>a.type===c.type&&a.value.toLowerCase()===c.value.toLowerCase()&&a.sourceUrl===c.sourceUrl),...(verdict&&!verdict.accepted?{reviewReason:verdict.reason}:{})};}),
      imageCandidates:extracted.imageCandidates.slice(0,100).map(i=>({...i,discoveredAt:now})),eventCandidates:extracted.eventCandidates.slice(0,100),
      venueFacts:extracted.venueFacts.slice(0,100).map(f=>({...f,observedAt:now})),evidenceRefs:extracted.evidenceRefs.slice(0,1000),
    }:null;
    const executionEvidence={evidenceRef:`research:${input.requestId}:public_web:directory-execution`,externalRecordId:`directory-execution:${input.requestId}`,provider:'PUBLIC_WEB' as const,sourceUrl:seed,observedAt:now,dataClassification:'PUBLIC' as const,licenceType:'PUBLIC_SOURCE',
      payload:{kind:'DIRECTORY_WEBSITE_EXECUTION',version:1,requestId:input.requestId,identityKey:context.identityKey,originalUrl:seed,verification,verificationHistory,crawl:crawlReceipt}};
    return {...value,facts:observedFacts,evidence:[...value.evidence.map(e=>({...e,payload:{...(e.payload as Record<string,unknown>),...(e===siteEvidence&&acquisition?{firstPassAcquisition:acquisition}:{}),directoryVerification:{...verification,sourceEvidenceRefs:input.existingEvidenceRefs,canonicalIdentityEstablished:false}}})),executionEvidence],unknowns:assessment.verified?value.unknowns:[...value.unknowns,'Website identity is unresolved; no candidate facts were approved.'],...(retryable?{error:{code:'DIRECTORY_VERIFICATION_INCOMPLETE',message:('Incomplete retrieval did not establish website identity; retry is required. '+(value.error?.message??crawl.stats.warnings.join(' '))).slice(0,2000),retryable:true}}:value.error?{error:{...value.error,retryable:false}}:{})};
   };
   result=validateResearchResult(await executeResearchRequest(input,research,{publicWeb:adapted,now:()=>now},new InMemoryNexusResultStore()));
   const crawl=observation.crawl as CrawlOutput|null;
   if(!crawl)throw Error('VERIFICATION_REQUEST_USAGE_UNKNOWN');
   // The independent corpus was sealed before extraction/identity acceptance in onCrawl.
    await (options.deadlineAt===undefined?options.store:deadlineStore(options.store,options.deadlineAt,()=>{underway=true;})).set(key,{...result,...(directoryAudit?{directoryAudit}:{}),directoryRequestSha256:fingerprint,directoryVerification:verification,directoryReservation:reservation,directoryRequestCount:crawl.stats.requestCount,directoryCrawlReceipt:crawlReceipt,
      directoryDecidingEvidence:decidingEvidence({venueName:research.targetName!,country:context.country,observedAt:now,documents:crawl.documents,identityFacts:observation.identityFacts??[]})});
   const retryable=retryableProviderFailure(result);
   return {requestCount:crawl.stats.requestCount,costUsd:0,status:retryable?'FAILED':verification?.state==='VERIFIED'?'COMPLETED':'BLOCKED',retryable,resultRef:input.requestId,nextAttemptAt:crawlReceipt?.disposition?((crawlReceipt.disposition as {retryNotBefore?:string}).retryNotBefore??undefined):undefined,failureCode:(crawlReceipt?.disposition as {code?:string}|undefined)?.code,...visitMark(crawlReceipt as Parameters<typeof visitMark>[0])};
  },now,options.deadlineAt,()=>underway);
  const returned=result as ReturnType<typeof validateResearchResult>|null;
  const contactOutcome=returned?.evidence.find(e=>(e.payload as Record<string,unknown>)?.kind==='FIRST_PARTY_WEBSITE')?.payload as Record<string,unknown>|undefined;
  return Response.json({result,verification,receipt,contactOutcome:contactOutcome?.contactOutcome??'CRAWL_INCOMPLETE'},{headers:receipt.nextAttemptAt?{'Retry-After':String(Math.max(1,Math.ceil((Date.parse(receipt.nextAttemptAt)-nowMs)/1000)))}:undefined,status:receipt.stopped||receipt.actualRequestsUnknown||result&&retryableProviderFailure(result)?503:receipt.denied?409:result?200:202});
 }catch(error){return Response.json({code:error instanceof Error?error.message:'DIRECTORY_VERIFICATION_FAILED'},{status:400})}
}
