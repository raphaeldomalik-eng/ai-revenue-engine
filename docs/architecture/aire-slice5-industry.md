# AIRE Slice 5: Music Industry Catalogue

Status: implemented and accepted locally on fictional data. **Default-off in Production**:
- the migration is not applied;
- no cron is scheduled;
- no provider is activated;
- nothing is published, sent or handed to another product.

Builds on:
- Slice 3, the pipeline: intake, identity, routing, the durable worker and expansion budgets (`docs/architecture/aire-slice3-pipeline.md`).
- Slice 4, discovery: events, venues, emerging artists and the Ticketmaster contract gap (`docs/architecture/aire-slice4-discovery.md`).

## Ownership boundary

| Concern | Owner | Slice 5 behaviour |
|---|---|---|
| Canonical people, organisations, creative entities, venues and their relationships | **Prestige Nexus** | AIRE records evidenced *proposals*. `canonical_entity_id` is only ever a Nexus reference. Relationships are never marked `NEXUS_CONFIRMED` by AIRE (that state has no writer). |
| Music section screens (directories, dossiers, explorer, city intelligence, Live Circuit) | **Prestige Intelligence** | AIRE prepares read models and reports handoff readiness. Intelligence reads only through governed Nexus contracts. Receiving-product acceptance is reported as `NOT_STARTED`. |
| Execution, crawling, evidence, product-local commercial workflow | **AIRE** | Records the catalogue, bounds the research and routes eligible organisers to the existing qualification queue. |

There are no new cross-product contract IDs. `scripts/check-architecture-boundary.mjs` and `tests/aire-industry.test.ts` enforce this. The four contracts this slice needs are listed under "Contract dependencies" below and are escalated through Atlas.

## What it adds

| Capability | Where |
|---|---|
| One record per party, any number of roles | `aire_industry_entity`, `_entity_key`, `_role` (migration `20261206090000`). |
| Party kinds | `PERSON`, `ORGANISATION`, `CREATIVE_ENTITY` (artist or act) and `VENUE`. A festival is an organisation with role `FESTIVAL`. |
| Roles, 26 in total | Artists: artist, band, performer, DJ. |
| | Professionals: manager, booking agent, promoter, producer, publicist, talent buyer. |
| | Companies: label, booking agency, management company, publisher, distributor. |
| | Venues and events: venue, venue operator, festival, event organiser. |
| | Suppliers: production, sound, lighting, staging, marketing, PR agency, event services. |
| Evidenced relationships | `aire_industry_relationship`, `_relationship_evidence`, `_relationship_history`. Relations: `MANAGES`, `BOOKS`, `REPRESENTS_PR`, `SIGNED_TO`, `PUBLISHED_BY`, `DISTRIBUTED_BY`, `PRODUCED_BY`, `PROMOTES_AT`, `PERFORMS_AT`, `OPERATES`, `ORGANISES`, `EMPLOYED_BY`, `MEMBER_OF`, `SUPPLIES`, `BOOKS_TALENT_FOR`. |
| Deterministic extraction (no AI) | `src/industry/extract.ts`. It reads labelled statements, prose, staff lines, roster pages, supplier lists, the Slice 4 event performers and organisers, and bookings mailbox domains, from pages the existing crawler already fetched. |
| Relationship processing | `src/industry/process.ts`. Every non-person party goes through the Slice 3 `intakeObservation`, which reuses identity, dispositions and bounded follow-up work. |
| Worker integration | `src/pipeline/worker.ts`. After each `SOURCE_DISCOVERY` crawl, using the executor's new `onDocuments` hook in `src/nexus/executor.ts`. |
| Read projections and handoff readiness | `src/industry/projections.ts` and the SQL read functions `aire_industry_directory`, `_dossier` and `_overview`. |
| Operator workflows | `/operator/catalogue/industry`, inside the existing Entity Catalogue and linked from it and from Discovery. API: `/api/industry`. |

### Reused, not rebuilt

- **Slice 3**:
  - identity keys (`domain:`, `name:<type>:<slug>:<locality>`);
  - intake and routing;
  - expansion budgets;
  - the durable worker;
  - audit (`aire_pipeline_work_event`);
  - membership roles (`private.aire_pipeline_writer`).
- **Slice 4**: event performers and organisers, and `aire_discovery_relationship` and `aire_discovery_event`, which provide the dossier events and venue events.
- **The existing crawler**:
  - fetched documents are reused;
  - no second fetcher;
  - its 404/410 terminal-URL history decides which sites are dead.
- **The existing prospect queue** (`ai_prospect_discovery_runs` and `ai_prospect_candidates`) is reused for qualification.

## Duplicate prevention

- **Entity keys.** A party gets its pipeline identity key plus `domain:` (from an official site named in the evidence). People get `person:<name>:<organisation>`. `aire_industry_record_entity` locks the sorted keys, then:
  - **matches** on any shared key and adds roles (at their strongest evidence) and aliases;
  - **refuses to merge** two records that both match (`KEY_COLLISION`), disagree on kind (`KIND_MISMATCH`) or carry different Nexus IDs (`CANONICAL_MISMATCH`). The conflict is recorded for review.
- **Multi-role.** In the fixtures, Harbour Promotions is both promoter and event organiser, and Brightwave Audio is both production and sound supplier. Each is one record, reached from two different sites.
- **Evidence fingerprints.** The fingerprint covers relation, both parties, assertion, page and excerpt. The same statement seen again returns `EVIDENCE_REUSED`, and nothing is re-counted.
- **Retained extraction.** Each crawl result's extraction is stored (`aire_industry_retained_extraction`). A replay processes the stored extraction and never re-fetches. This is tested: zero new entities, relationships or evidence rows.

## Relationship verification

| State | Meaning |
|---|---|
| `UNVERIFIED` | A single source. |
| `CORROBORATED` | Two or more distinct source domains, with at least one non-weak statement. Automatic. |
| `OPERATOR_CONFIRMED` | An operator confirmed it with a reason. Refused when the only support is weak evidence (`AIRE_INDUSTRY_WEAK_EVIDENCE`). |
| `NEXUS_CONFIRMED` | Reserved for Nexus. AIRE has no writer for it. |
| `DISPUTED` | One source denies what another states. |
| `ENDED` | A newer source (or an operator) says it ended. `is_current = false` and `valid_to` is set; the record is kept as history. |
| `REJECTED` | An operator rejected it. Kept as history. |

### Evidence strength

| Strength | What counts |
|---|---|
| Strong | A labelled statement on the subject's own site, such as "Management: …". |
| Moderate | Prose, a staff line, or an event listing. |
| Weak | An off-site mention, or a bookings mailbox domain. Weak-only confidence is capped at 0.4. A weak mention never starts a crawl and never qualifies a prospect. |

### Competing claims

A competing claim (`COMPETING_CLAIM`) is raised when, for `MANAGES` or `BOOKS`, two different organisations are named for the same act, unless one of the following applies:
- one organisation employs the other, such as a manager at their company;
- they share a current source domain, as when an artist's own site names a UK agent and a European agent.

Both claims are surfaced. Neither is picked.

Every state change writes a history row with its reason. Dossiers show member actors only as "operator".

## Circular discovery and cost bounds

1. **The Slice 3 expansion budget of the root crawl.** It limits depth (≤ 2), follow-ups, requests, pages and bytes, and allows only `PUBLIC_WEB`. Without a budget, parties are recorded and nothing is spawned.
2. **A per-root visit ledger** (`aire_industry_visit`, root `budget:<expansion_budget_id>`):
   - the root registers itself;
   - each subject is visited at most once per root, so agency → artist → agency is logged `INDUSTRY_VISIT_CYCLE`;
   - a root may start at most 12 follow-ups (`INDUSTRY_VISIT_ROOT_LIMIT`).
3. **Dead sources and weak evidence never start a crawl.** Dead sources are known 404/410s in the crawler's terminal-URL history.
4. **Per-result caps.** At most 60 mentions and 40 roster entries; truncation is reported.
5. **No provider or AI calls.** Executed work is first-party only and has zero cost (tested). Paid providers stay held by Slice 3.

## Commercial boundary

Each record gets a strategy from its roles (`private.aire_industry_strategies`). The strategies stay separate:

| Strategy | Roles | Commercial path |
|---|---|---|
| Event organiser engagement | Promoter, event organiser, festival, talent buyer | **Only this strategy can be referred** to the existing prospect qualification queue, by an operator, with a reason. |
| Venue welcome | Venue, venue operator | The existing venue welcome programme. Not a prospect. |
| Industry supplier catalogue | Supplier roles | Supplier catalogue listing. Not a prospect. |
| Intelligence only | Everyone else (artists, labels, agents, managers…) | Never commercial. |

### What a referral creates

- Exactly one `REVIEW_REQUIRED` candidate, with `relationship = UNKNOWN` and key `aire-industry:<subject>`.
- The run summary records `outreach: false`.
- An existing candidate (same key or website host) is matched and left unchanged.

### What is refused

- people;
- markets other than GB or ZA;
- records with unresolved identity conflicts;
- records whose qualifying role rests only on weak evidence.

Intelligence, qualification and opportunities stay distinct. Nothing is sent.

## Privacy, access and rights

- **Data access.** All tables have RLS enabled, with access revoked from `anon` and `authenticated` and only `service_role` able to select. Writes go only through service-role functions.
- **Reads and decisions.** Members read through `SECURITY DEFINER` functions that check membership. Review and referral need operator or admin access. Every one of these is tested, including denial for an outsider and for `anon`.
- **People.** A person is held as name and role only, with no contact values (`contactPolicy = PERSON_NAME_AND_ROLE_ONLY`), and is never crawled. Person dossiers drop the official URL.
- **Excerpts** are at most 280 characters from public first-party pages. Mailbox addresses are reduced to their domain.

## Intelligence handoff readiness (not sent; acceptance not started)

| Projection | Local | Path to Intelligence |
|---|---|---|
| Industry directory (role, kind, evidenced genre, market, city, relationship filters) | Ready | Partly: organisations, acts and venues can travel as `nexus.research-result.v1` proposed facts. Roles cannot. |
| Artist and professional dossiers | Ready | Blocked: Nexus has no person entity. |
| Organisation profiles | Ready | Partly: identity facts can travel. Roster, staff and suppliers wait for the relationship contract. |
| Relationship explorer | Ready | Blocked: Nexus has no relationship contract. |
| City intelligence | Ready | Partly: venues and events carry location through existing contracts. |
| Artist discovery and Live Circuit | Ready | Partly: first-party performances travel in `nexus.source-discovery-result.v2`. Provider-only events wait for the Ticketmaster evidence class. |

## Contract dependencies (escalated through Atlas; IDs assigned by the owners)

1. **Prestige Nexus:** person entities, covering manager, agent, publicist and talent buyer, with privacy rules.
2. **Prestige Nexus:** industry roles, and evidenced, dated relationships with a verification state.
3. **Prestige Nexus:** a structured event-provider evidence class for Ticketmaster in the research-result provider vocabulary. This resolves the Slice 4 gap; AIRE does not bypass the boundary.
4. **Prestige Intelligence:** a Music section consumer for the Nexus projections above.

## Known limitation

- **The problem.** Suppose a Slice 4 event names a performer with no site, and later a roster links the same act with a site. The name-only key and the domain key then belong to two different pipeline subjects. Slice 3 holds the second as a possible duplicate instead of crawling it.
- **Why it is left.** This is Slice 3's conservative identity rule. It prevents unbounded or duplicate crawling at the cost of one missed follow-up.
- **The fix.** Nexus identity review resolves it.

## Activation steps (each separately authorised; none done)

1. The custodian applies the Slice 2, 3 and 4 migrations, then `20261206090000` (Slice 5), to Production.
2. Slice 3 worker activation (worker env, cron, resume) makes industry extraction run with first-party crawls. No separate switch exists, and none is needed: it adds no provider and no outbound action.
3. Nexus and Intelligence version the contracts above before any industry projection leaves AIRE.

## Evidence (local, fictional `.example` data only)

`tests/aire-industry.test.ts` has 8 tests:
- **Extraction:** labelled, prose, ended and denied statements, roster, staff, suppliers, weak mailbox.
- **Fixture journeys:**
  - an artist, a manager (person at a company), an agency, a venue, a promoter, a festival and a supplier;
  - multi-role records; corroboration; competing claims; history;
  - weak evidence; the root limit; dead-source skipping;
  - zero cost; replay duplicate prevention.
- **Circular discovery** (cycle logged).
- **Access:** viewer, operator, outsider and anon; direct table access denied.
- **Operator review:** weak confirmation refused; confirm, reject and end, with history.
- **Qualification:** strategy refusals, a single referral, no outreach, strategies kept separate.
- **Projections:** filters, privacy and honest readiness.
- **Boundary scan.**

Browser acceptance at `/operator/catalogue/industry` on the loopback preview is recorded in the PR and in register #123.

## Retained research replay and promoter listings (operational, December 2026)

Retained first-party results (`nexus.source-discovery-result.v2`) are replayed into the catalogue by the admin `REPLAY_RETAINED` control on `/api/pipeline`. It is cache-only: no request is made and no crawl is spawned. It runs at most 10 results per call and is refused while the pipeline is paused or killed.

- **Market.** The market comes only from the stored evidence: domain, published address or postcode, international phone prefix, or stated timezone. A result with no market evidence, or with conflicting evidence, is skipped as `MARKET_UNRESOLVED`.
- **Promoter listings.** An organisation that lists shows at third-party venues produces, for each listing:
  - `PROMOTES_AT` from the promoter to the venue (its own first-party claim);
  - `PERFORMS_AT` from the act to the venue (a first-party claim about a third party).
- **Advertised, not performed.** These relationships are advertised appearances. The excerpt says "Advertised", and the evidence keeps the crawl's observation date, not the show date. Cancelled and postponed listings are not evidence.
- **Separate identities.** Promoter, act and venue are separate records. A venue named with its city is keyed by name and city only, so same-named venues in different cities never merge.
- **Reprocessing.** Listing extraction is versioned (`LISTING_EXTRACTION_VERSION`), and each version's extraction is retained under its own ref. A result cached by an earlier extractor is re-extracted once and then reused. Statements are fingerprinted by content, so a repeated statement reuses its evidence, and an operator confirmation or rejection is kept.

## Signed Nexus read of the industry catalogue (December 2026)

Prestige Nexus pulls AIRE's eligible industry proposals; AIRE never pushes and never writes Nexus.

**Route:** `POST /api/integrations/nexus/industry-catalogue`.
- Off unless `AIRE_NEXUS_CATALOGUE_READ_ENABLED=true`.
- Independent of `/api/integrations/nexus/execute`, so the general Production executor stays disabled.

**Authentication:** the existing Nexus HMAC envelope.
- Headers: `x-nexus-timestamp` and `x-nexus-signature`, with the same `NEXUS_HMAC_SECRET` and 300-second window.
- Body: `{"payload":{…}}`.

**Payload:**
```json
{"contractVersion":"aire-local/industry-catalogue-read@1","requestId":"…","originatingProduct":"prestige_nexus","dataScope":"SHARED_RESEARCH","section":"ENTITIES|RELATIONSHIPS","after":null,"limit":100}
```
- Any other product or scope gets 403. The catalogue is shared research and holds no tenant or private CRM data.

**Response:** `aire-local/music-industry-read-model@1` with `section`, `snapshot`, `total`, `items` and `nextAfter`.
- Keyset pages of at most 100 rows.
- Pass `nextAfter` back as `after` until it is null.
- If `snapshot` changes between pages, the catalogue changed during the pull, so restart from the beginning.
- The same pull returns the same rows.

**Entities offered:** organisations, creative entities and venues that are not in identity conflict.
- People are held until Nexus has a person contract.
- `identity.state` is `UNVERIFIED_CANDIDATE` unless Nexus has supplied a canonical id, in which case it is `NEXUS_CANONICAL`.
- `nexusSubjectType` uses the source-entity-classification subject vocabulary: VENUE, ARTIST, PROMOTER or ORGANISATION.

**Relationships offered:** current links between offered entities.
- Excluded: anything rejected by an operator, disputed, ended or in conflict.
- Each link carries:
  - `verificationState`, plus a `verified` flag;
  - observation dates;
  - up to 20 evidence rows (source URL, domain, evidence ref, excerpt, `observedAt`), with `evidenceTotal`.
- `PERFORMS_AT` and `PROMOTES_AT` come only from event listings, so their `occurrence` is `ADVERTISED`, never a completed performance. Other relations are `NOT_APPLICABLE`.

**Data path:** the service-role-only function `aire_industry_nexus_catalogue` (STABLE, read only).
- It reads only `aire_industry_*` tables: no leads, prospect candidates, referrals, members, work items or contact values.

## Continuous acquisition (December 2026)

The worker cron (`/api/cron/pipeline-worker`, every 10 minutes in `vercel.json`) runs, with a time budget, `replayHostedPending` (one bounded batch of retained research, `AIRE_INDUSTRY_ACQUISITION_BATCH`, default 50). Its crawl batch runs only when `AIRE_PIPELINE_SCHEDULED_CRAWL_ENABLED=true` (default off), so scheduled runs stay bounded research batches until full acquisition is separately activated:

- **Sources.** Every first-party site the existing crawler reached: the latest `COMPLETED` or `PARTIAL` result per host across `nexus.source-discovery-result.v1` and `v2`, with or without event listings.
- **Pending.** A source is pending until its extraction is retained under the current `LISTING_EXTRACTION_VERSION` (now 3). New crawl results join automatically; a version bump reprocesses everything once, and evidence fingerprints prevent duplicates.
- **Own party.** A source with no statements is still recorded when its own verified site establishes its role: a venue's site makes it a `VENUE` (strong evidence, market from stored evidence, named from `explicitVenueName`, `placeName`, `tradingName` or `siteName`). An organisation with no role signal is not recorded.
- **Reviewed once.** `MARKET_UNRESOLVED` and `NO_INDUSTRY_STATEMENTS` results are retained as reviewed under the version, so they are not revisited every run. A result that fails part-way is not retained and is retried on the next run without stalling the others.
- **Bounds.** Cache-only: no request, no crawl, no provider. The same pause and kill switch stop it. `AIRE_INDUSTRY_ACQUISITION_BATCH` (default 200) (default 50) caps results per run.
