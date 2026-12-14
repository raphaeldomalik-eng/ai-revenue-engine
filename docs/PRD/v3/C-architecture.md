# C · Who decides, who acts, who knows

[Adoption and precedence](ADOPTION.md) · [Operator Workspace reconciliation](G-workspace.md) · [Atlas workstreams](F-roadmap.md)

[Audit](README.md) · [V3](D-master.md) · [Contract amendments](E-amendments.md)

Adopted authority remains [Nexus 2026-09-28-v1](https://github.com/raphaeldomalik-eng/Prestige-Nexus/blob/6b6740eea531255b3f95efe25040a67db52d25c1/docs/architecture/cross-product-architecture-contract.md). No departure proposed. The policy below extends the required receipts and preserves independent releases. New shared identifiers need Nexus registration and coordinated compatibility review before use.

~~~mermaid
flowchart TD
  P[PI detects a decision gap] --> G{Existing verified fact?}
  G -->|Yes, missing display| C[Product owner reviews change]
  G -->|Unknown or disputed| N[Nexus resolves identity and scope]
  N -->|Reuse sufficient| C
  N -->|Permitted gap| A[AIRE executes bounded work]
  A -->|Observations| V[Nexus reviews evidence]
  V -->|Eligible projection| C
  V -->|Conflict or refusal| H[Owner resolves or records hold]
  H --> M[PI measures disposition and impact]
  C -->|Product receipt| M
  A -->|Permitted commercial workflow| S[Don reviews in AIRE]
  S -->|Restricted aggregates| M
  M -->|Reviewed priorities| P
~~~

Arrows describe responsibility. Product intake may start directly at AIRE. A PI read may consume an already permitted private broker result. Neither flow promotes a fact. “Verified” is scoped to a statement, time, subject and use.

## Data authority and reconciliation

| Object | Creator and updater | Verification or decision | Consumer and disclosure | On failure |
|---|---|---|---|---|
| Request, execution attempt, charge | Requestor owns intent, AIRE owns attempts and usage | AIRE checks authority, provider allowance and applicable envelope | Requestor receives status, Finance sees scoped amounts | Deny stale grants. Reconcile unknown debit before another attempt |
| URL, observation, extracted assertion | AIRE appends dated evidence under approved source rights | Nexus assesses provenance and conflicts | Authorised researchers get minimum evidence. Raw licensed content remains restricted | Preserve contrary versions where permitted. Expire payload independently of audit metadata |
| Candidate, role, advertised edge | AIRE proposes, Nexus maintains private review state | Nexus alone accepts, splits, merges or rejects shared identity | PI sees private labelled candidates under grant. No general directory crossover | Freeze ambiguous aliases and invalidate dependent matches |
| Canonical ID, provider mapping, typed fact | Nexus writes and versions | Nexus adjudicates source, scope and validity | Eligible products receive purpose-specific projection | Revoke superseded versions, retain lineage and require acknowledgement |
| Guide listing, claim, enquiry, image | EventSuite Resources controls product state | Resources applies eligibility, claims and rights | Public only after product decision | Keep last safe version or withdraw unsafe content and report reason |
| Editorial story, ranking, regional presentation | LTH, Ticket Report and Global Live Discovery each own presentation | Own editors and product rules | Public projection within licence | Preserve incumbent path until parity and rollback verified |
| Artist workspace or campaign | Artist OS owns tenant edits. EGS owns campaign execution | Tenant authorisation and campaign owner | PI receives permitted measures. No implicit artist edits | Reject cross-tenant read, report unavailable measurement |
| Registration, order, refund, subscription | Originating product controls lifecycle and corrections | Product confirms real paid state and reversal | AIRE sees allowed commercial events. PI receives scoped outcomes | Deliver correction referencing original. Unknown remains unknown |
| Lead, buyer, prospect, opportunity | AIRE owns local commercial links and review | Don accountable. Authorised operator records disposition | Restricted team sees route. PI receives approved aggregates only | Preserve history, prevent duplicate progression and conflicting owners |
| Consent, suppression and messages | Authoritative preference owner supplies scope. AIRE records decision and dispatch | Recheck most restrictive applicable policy at execution | Purpose owner sees appropriate receipt, no raw message in PI | Stop pending sends, reconcile conflict before any restart |
| Analytical score, recommendation, experiment | PI computes and versions | Accountable owner accepts, declines or defers | Scoped workspace, distinguish inference from observed fact | Mark stale or insufficient. Recompute only affected periods |

## Interface register

| Existing boundary | Producer → receiver and proof | Remaining obligation |
|---|---|---|
| nexus.research-request.v1 / research-result.v1, research-refresh.v1 | Nexus → AIRE → Nexus. PI can prepare a brief, A11 | Demonstrate accepted request and terminal decision keyed to original PI gap |
| nexus.source-discovery-request.v1 and results v1/v2 | Nexus → AIRE → governed store, R3 | Preserve old reader compatibility, freshness and source-specific limits |
| nexus.source-entity-classification.v1, entity-change.v1, profile-event.v1 | Nexus decisions → authorised readers | Confirm each reader applies correction and invalidates old projection. Business-category assessment stays offline |
| nexus.venue-fact-projection.v1 and event-suite.resource-venue-consume-request.v1 | Resources requests stored generation, Nexus governs, Resources consumes A04 | No acquisition or publication authority inside a consume request. Return render and quality receipt |
| event-suite.claim-verified.v1, supplier-enquiry.v1 and nexus.editorial-link.v1 | Product-owned events under catalogue | Verify actual consumer and purpose separately. No automatic sale |
| nexus.content-interpretation-request.v1 / result.v1 | AIRE proposes, LTH accepts editorial result | Inactive until coordinated activation. No editorial cutover |
| Signed industry read and restricted Nexus candidates | AIRE ← Nexus pull → PI read R3/R4 | Reject mixed snapshots, require correction acknowledgement. Extend only for proven media need |
| Chartmetric broker and nexus.provider-sync.v1 | AIRE provider execution and PI private consumption R5/R6 | Keep provider sync distinct from direct licensed analytics. Audit allowed transformations before each route |
| event-suite.incoming-lead.v1 and scoped intake aggregate | Public Next → Root → AIRE → PI R9/R10 | Each hop authenticates independently. Preserve event identity and reconcile source corrections |
| intelligence.recommendation.v1 and product remediation | PI → owning product, A19 | Add declined, applied, verified and measured states. No automatic deployment |
| nexus.research-job.v1 candidate | Nexus music planner → AIRE #166 R8 | Check catalogue adoption, receiver status and default-off behaviour before any claim of operation |

## Required transaction semantics

1. Send a version, issuer, intended recipient, tenant, purpose, stable subject reference, generation, correlation and causation IDs, authority reference, rights class, observed/expiry times and permitted fields. Reject incompatible versions, stale signatures, replays with changed content and scope widening. Return a minimal refusal code.
2. Deduplicate delivery by producer, tenant, event and version. Deduplicate work separately by subject, purpose, evidence version, allowed scope and missing fields. Identical permitted work can satisfy multiple requests with separate receipts. One consumer cannot borrow another's grant.
3. Distinguish received, accepted, denied, waiting, claimed, external outcome unknown, completed, reviewed, consumed, measured and withdrawn. Each owner writes its transition only. Retry transient delivery with a cap and backoff. Reconcile missing receipts against the receiver before another charge. Never retry a policy refusal as a network error.
4. Compare issued and accepted IDs at a common watermark. Report missing, late, duplicate, corrected and out-of-order generations. Retire a generation only when every entitled receiver has acknowledged, declined or been escalated. Prevent stale retries from resurrecting withdrawn facts.
5. Coordinate schema changes additively. Test old reader/new producer, new reader/old producer, rollback and wrong-purpose denial. No shared implementation imports. An internal store or shared host grants no extra access.

## Overlap decisions

Keep PI's analytical reservation as a planning ceiling. AIRE reconciles actual provider consumption against the same authorised envelope. Do not count both as spend. Reuse AIRE's retained extraction for new edges, Nexus's candidate store for review, PI's projection for analysis and Today for follow-up. Preserve the existing donor crawlers under transition controls. Compare LTH source by source, including cancellations and editorial corrections. Ticket Report contributes neutral ingestion mechanics. Global Discovery owns area presentation. No generic second graph or replacement CRM is needed.
