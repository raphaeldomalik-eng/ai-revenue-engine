"use client";

// Music industry catalogue (Slice 5), part of the existing Entity Catalogue. One record per party,
// however many roles it plays; every relationship shows its evidence, verification and history.
// Operators review relationships and refer eligible event organisers to prospect qualification.
// Nothing on this page crawls, calls a provider, sends a message or publishes.
import { useCallback, useEffect, useState } from "react";
import "./industry.css";

type Row = Record<string, any>;

const ROLE_GROUPS: Array<[string, string[]]> = [
  ["Artists", ["ARTIST", "BAND", "PERFORMER", "DJ"]],
  ["Professionals", ["MANAGER", "BOOKING_AGENT", "PROMOTER", "PRODUCER", "PUBLICIST", "TALENT_BUYER"]],
  ["Companies", ["RECORD_LABEL", "BOOKING_AGENCY", "MANAGEMENT_COMPANY", "PUBLISHER", "DISTRIBUTOR"]],
  ["Venues and events", ["VENUE", "VENUE_OPERATOR", "FESTIVAL", "EVENT_ORGANISER"]],
  ["Suppliers", ["PRODUCTION_SUPPLIER", "SOUND_SUPPLIER", "LIGHTING_SUPPLIER", "STAGING_SUPPLIER", "MARKETING_SERVICE", "PR_AGENCY", "EVENT_SERVICES"]],
];
const ROLE_LABEL: Record<string, string> = {
  ARTIST: "Artist", BAND: "Band", PERFORMER: "Performer", DJ: "DJ", MANAGER: "Manager", BOOKING_AGENT: "Booking agent", PROMOTER: "Promoter",
  PRODUCER: "Producer", PUBLICIST: "Publicist", TALENT_BUYER: "Talent buyer", RECORD_LABEL: "Record label", BOOKING_AGENCY: "Booking agency",
  MANAGEMENT_COMPANY: "Management company", PUBLISHER: "Publisher", DISTRIBUTOR: "Distributor", VENUE: "Venue", VENUE_OPERATOR: "Venue operator",
  FESTIVAL: "Festival", EVENT_ORGANISER: "Event organiser", PRODUCTION_SUPPLIER: "Production", SOUND_SUPPLIER: "Sound", LIGHTING_SUPPLIER: "Lighting",
  STAGING_SUPPLIER: "Staging", MARKETING_SERVICE: "Marketing", PR_AGENCY: "PR agency", EVENT_SERVICES: "Event services",
};
const KIND_LABEL: Record<string, string> = { PERSON: "Person", ORGANISATION: "Organisation", CREATIVE_ENTITY: "Artist or act", VENUE: "Venue" };
const RELATION_LABEL: Record<string, string> = {
  MANAGES: "manages", BOOKS: "is booking agent for", REPRESENTS_PR: "handles PR for", SIGNED_TO: "is signed to", PUBLISHED_BY: "is published by",
  DISTRIBUTED_BY: "is distributed by", PRODUCED_BY: "is produced by", PROMOTES_AT: "promotes at", PERFORMS_AT: "performs at", OPERATES: "operates",
  ORGANISES: "organises", EMPLOYED_BY: "works at", MEMBER_OF: "is a member of", SUPPLIES: "supplies", BOOKS_TALENT_FOR: "books talent for",
};
const VERIFICATION: Record<string, string> = {
  UNVERIFIED: "Unverified", CORROBORATED: "Corroborated", OPERATOR_CONFIRMED: "Confirmed by operator", NEXUS_CONFIRMED: "Confirmed by Nexus",
  DISPUTED: "Disputed", ENDED: "Ended", REJECTED: "Rejected",
};
const STRATEGY: Record<string, string> = {
  EVENT_ORGANISER_ENGAGEMENT: "Event organiser engagement", VENUE_WELCOME: "Venue welcome", INDUSTRY_SUPPLIER_CATALOGUE: "Supplier catalogue", INTELLIGENCE_ONLY: "Intelligence only",
};
const ENTITY_HANDOFF: Record<string, string> = {
  NEXUS_CANONICAL: "Nexus canonical", READY_AS_RESEARCH_FACTS: "Ready as research facts", HELD_PERSON_CONTRACT_GAP: "Held: no Nexus person contract", HELD_CONFLICT: "Held: identity conflict",
};
const REL_HANDOFF: Record<string, string> = {
  CARRIED_AS_EVENT_EVIDENCE: "Travels as event evidence", HELD_RELATIONSHIP_CONTRACT_GAP: "Held: no Nexus relationship contract", HELD_UNVERIFIED: "Held: unverified",
  HELD_CONFLICT: "Held: sources disagree", HISTORICAL_ONLY: "History only",
};
const SOURCE_KIND: Record<string, string> = {
  FIRST_PARTY_SUBJECT: "Own site", FIRST_PARTY_COUNTERPARTY: "Counterpart's site", FIRST_PARTY_THIRD: "Third party's site", PROVIDER: "Provider", SECONDARY: "Secondary", OPERATOR: "Operator",
};
const CONFLICT: Record<string, string> = {
  COMPETING_CLAIM: "Another source names a different party", ASSERTION_CONFLICT: "A source says this ended or never existed",
  KEY_COLLISION: "Identity keys point at two records", KIND_MISMATCH: "Sources disagree on what this is", CANONICAL_MISMATCH: "Nexus IDs disagree",
};
const TABS = [["directory", "Directory"], ["review", "Relationship review"], ["cities", "Cities"], ["intelligence", "Intelligence handoff"]] as const;
type Tab = (typeof TABS)[number][0];

const text = (value: unknown) => (value === null || value === undefined || value === "" ? "—" : String(value));
const date = (value: string | null | undefined) => (value ? new Date(value).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "—");
const tone = (state: string) => (["CORROBORATED", "OPERATOR_CONFIRMED", "NEXUS_CONFIRMED"].includes(state) ? "good" : state === "DISPUTED" ? "warn" : ["ENDED", "REJECTED"].includes(state) ? "muted" : "plain");

function Roles({ roles }: { roles: Row[] }) {
  return <span className="industry-roles">{(roles ?? []).map((role) => <span key={role.role} className={`pipeline-tag industry-strength-${String(role.strength).toLowerCase()}`} title={`${role.strength.toLowerCase()} evidence`}>{ROLE_LABEL[role.role] ?? role.role}</span>)}</span>;
}

function Section({ title, count, hint, children }: { title: string; count?: number; hint?: string; children: React.ReactNode }) {
  return <section className="pipeline-section" aria-label={title}><header><h2>{title}{typeof count === "number" ? <span className="pipeline-count">{count}</span> : null}</h2>{hint ? <p>{hint}</p> : null}</header>{children}</section>;
}

export function IndustryView() {
  const [overview, setOverview] = useState<Row | null>(null);
  const [directory, setDirectory] = useState<Row | null>(null);
  const [dossier, setDossier] = useState<Row | null>(null);
  const [preview, setPreview] = useState(false);
  const [tab, setTab] = useState<Tab>("directory");
  const [filters, setFilters] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState("");
  const [openEvidence, setOpenEvidence] = useState<string | null>(null);

  const get = useCallback(async (params: Record<string, string>) => {
    const response = await fetch(`/api/industry?${new URLSearchParams(params).toString()}`, { cache: "no-store" });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.message ?? "The industry catalogue is unavailable.");
    if (body.preview) setPreview(true);
    return body;
  }, []);

  const loadOverview = useCallback(async () => {
    try { setOverview((await get({ view: "overview" })).overview); setError(null); } catch (failure) { setError((failure as Error).message); }
  }, [get]);
  const loadDirectory = useCallback(async (next: Record<string, string>) => {
    const params: Record<string, string> = { view: "directory", limit: "100" };
    for (const [key, value] of Object.entries(next)) if (value) params[key] = value;
    try { setDirectory((await get(params)).directory); } catch (failure) { setToast((failure as Error).message); }
  }, [get]);
  const openDossier = useCallback(async (id: string) => {
    try { setDossier((await get({ view: "dossier", id })).dossier); setOpenEvidence(null); } catch (failure) { setToast((failure as Error).message); }
  }, [get]);

  useEffect(() => { void loadOverview(); void loadDirectory({}); }, [loadOverview, loadDirectory]);

  async function post(payload: Record<string, unknown>, success: (body: Row) => string) {
    setBusy(true);
    try {
      const response = await fetch("/api/industry", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) { setToast(body.message ?? "The action was refused."); return; }
      setToast(success(body));
      await Promise.all([loadOverview(), loadDirectory(filters), dossier ? openDossier(dossier.entity.id) : Promise.resolve()]);
    } finally { setBusy(false); }
  }

  const header = <header className="operator-page-header">
    <div><span className="operator-kicker">ENTITY CATALOGUE · MUSIC INDUSTRY</span><h1>Music industry</h1>
      <p>Artists, managers, agents, promoters, labels, venues, festivals and suppliers found on official sites. One record per person or organisation, whatever roles they play. Relationships are AIRE proposals with evidence: Prestige Nexus decides canonical identity, and nothing here contacts anyone.</p>
      <p className="industry-crumbs">{preview ? null : <a href="/operator/catalogue">← Entity Catalogue</a>}<a href="/operator/discovery">Events and artists in Discovery →</a></p></div>
  </header>;
  if (error) return <div className="pipeline industry">{header}<p className="pipeline-empty">{error}</p></div>;
  if (!overview || !directory) return <div className="pipeline industry"><p className="pipeline-empty">Loading the music industry catalogue…</p></div>;

  const canOperate = overview.viewerRole === "operator" || overview.viewerRole === "admin";
  const reasonOk = reason.trim().length >= 5;
  const m = overview.metrics ?? {};
  const intelligence = overview.intelligence;
  const setFilter = (key: string, value: string) => { const next = { ...filters, [key]: value }; setFilters(next); void loadDirectory(next); };

  const review = (relationship: Row, decision: string, label: string) =>
    <button className="operator-button secondary" disabled={busy || !reasonOk} onClick={() => post({ action: "REVIEW_RELATIONSHIP", relationshipId: relationship.id, decision, reason },
      (body) => `${label}: now ${VERIFICATION[body.result?.verificationState] ?? body.result?.verificationState}.`)}>{label}</button>;

  const reasonBox = canOperate ? <div className="industry-reason">
    <label>Reason for your decision<input value={reason} onChange={(event) => setReason(event.target.value)} placeholder="At least five characters, kept in the history" maxLength={400} /></label>
    {!reasonOk ? <small>Enter a reason to enable review and referral.</small> : null}
  </div> : <p className="pipeline-readonly">Read-only access: you can explore the catalogue but not review or refer.</p>;

  return <div className="pipeline industry">
    {header}
    {toast ? <p className="pipeline-toast" role="status" onClick={() => setToast(null)}>{toast}</p> : null}

    <div className="operator-stats pipeline-metrics industry-metrics">
      {[["Records", m.entities], ["Multi-role", m.multiRoleEntities], ["People", m.people], ["Relationships", m.relationships], ["Corroborated or confirmed", m.verifiedRelationships ?? (overview.byVerification?.CORROBORATED ?? 0) + (overview.byVerification?.OPERATOR_CONFIRMED ?? 0)],
        ["Conflicts", m.conflicts], ["Duplicates prevented", m.duplicatesPrevented], ["Cycles stopped", m.cyclesPrevented], ["Root limits hit", m.rootLimitsReached]].map(([label, value]) =>
        <div className="operator-stat" key={label as string}><span>{label}</span><strong>{value ?? 0}</strong></div>)}
    </div>

    <nav className="industry-tabs" aria-label="Industry catalogue views">{TABS.map(([key, label]) =>
      <button key={key} type="button" className={tab === key ? "active" : ""} aria-pressed={tab === key} onClick={() => setTab(key)}>{label}{key === "review" && overview.reviewQueue?.length ? <span className="pipeline-count">{overview.reviewQueue.length}</span> : null}</button>)}
    </nav>

    <div className={dossier ? "industry-layout with-dossier" : "industry-layout"}>
      <div className="industry-primary">
        {tab === "directory" ? <Section title="Directory" count={directory.total} hint="Search and filter by role, genre (only where a source states it), place and relationship.">
          <form className="industry-filters" onSubmit={(event) => { event.preventDefault(); void loadDirectory(filters); }}>
            <label>Search<input value={filters.q ?? ""} onChange={(event) => setFilters({ ...filters, q: event.target.value })} onBlur={() => loadDirectory(filters)} placeholder="Name or alias" /></label>
            <label>Role<select value={filters.role ?? ""} onChange={(event) => setFilter("role", event.target.value)}><option value="">Any role</option>
              {ROLE_GROUPS.map(([group, roles]) => <optgroup key={group} label={group}>{roles.map((role) => <option key={role} value={role}>{ROLE_LABEL[role]}</option>)}</optgroup>)}</select></label>
            <label>Kind<select value={filters.kind ?? ""} onChange={(event) => setFilter("kind", event.target.value)}><option value="">Any</option>{Object.entries(KIND_LABEL).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
            <label>Genre<select value={filters.genre ?? ""} onChange={(event) => setFilter("genre", event.target.value)}><option value="">Any</option>{Object.keys(overview.genres ?? {}).sort().map((genre) => <option key={genre} value={genre}>{genre}</option>)}</select></label>
            <label>City<select value={filters.locality ?? ""} onChange={(event) => setFilter("locality", event.target.value)}><option value="">Anywhere</option>{(overview.cities ?? []).filter((city: Row) => city.locality !== "Unplaced").map((city: Row) => <option key={`${city.market}-${city.locality}`} value={city.locality}>{city.locality}</option>)}</select></label>
            <label>Has relationship<select value={filters.relation ?? ""} onChange={(event) => setFilter("relation", event.target.value)}><option value="">Any</option>{Object.entries(RELATION_LABEL).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
            <label>Strategy<select value={filters.strategy ?? ""} onChange={(event) => setFilter("strategy", event.target.value)}><option value="">Any</option>{Object.entries(STRATEGY).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
          </form>
          {directory.items.length ? <table className="pipeline-table industry-table"><thead><tr><th>Name</th><th>Roles</th><th>Place</th><th>Relationships</th><th>Strategy</th><th>Nexus</th></tr></thead><tbody>
            {directory.items.map((item: Row) => <tr key={item.id} className={dossier?.entity?.id === item.id ? "selected" : ""}>
              <td><button type="button" className="discovery-link" onClick={() => openDossier(item.id)}>{item.label}</button><small>{KIND_LABEL[item.kind] ?? item.kind}{item.reviewState === "CONFLICT" ? " · identity conflict" : ""}</small></td>
              <td><Roles roles={item.roles} />{item.genres?.length ? <small>{item.genres.join(", ")}</small> : null}</td>
              <td>{text(item.locality)}<small>{item.market}</small></td>
              <td>{item.relationshipCount}<small>{item.verifiedRelationshipCount} verified</small></td>
              <td>{(item.strategies ?? []).map((s: string) => STRATEGY[s] ?? s).join(", ")}{item.referral ? <small>Referred to qualification</small> : null}</td>
              <td><small>{ENTITY_HANDOFF[item.handoff?.state] ?? "—"}</small></td>
            </tr>)}
          </tbody></table> : <p className="pipeline-empty">Nothing matches these filters.</p>}
        </Section> : null}

        {tab === "review" ? <Section title="Relationship review" count={overview.reviewQueue?.length ?? 0} hint="Conflicts first, then single-source claims. Weak evidence (such as a mailbox domain) can never be confirmed; corroboration by two independent sites is automatic, confirmation is yours.">
          {reasonBox}
          {overview.reviewQueue?.length ? <ul className="industry-queue">{overview.reviewQueue.map((item: Row) => <li key={item.id} className={item.reviewState === "CONFLICT" ? "conflict" : ""}>
            <p><button type="button" className="discovery-link" onClick={() => openDossier(item.fromId)}>{item.fromLabel}</button> {RELATION_LABEL[item.relation] ?? item.relation} <button type="button" className="discovery-link" onClick={() => openDossier(item.toId)}>{item.toLabel}</button></p>
            <small><span className={`industry-state ${tone(item.verificationState)}`}>{VERIFICATION[item.verificationState] ?? item.verificationState}</span> {item.strength.toLowerCase()} evidence · confidence {Number(item.confidence).toFixed(2)} · {item.sourceDomains} {item.sourceDomains === 1 ? "site" : "sites"}</small>
            {(item.conflicts ?? []).map((conflict: Row, index: number) => <small key={index} className="discovery-warn">{CONFLICT[conflict.code] ?? conflict.code}</small>)}
            {canOperate ? <div className="pipeline-buttons">{review(item, "CONFIRM", "Confirm")}{review(item, "REJECT", "Reject")}{review(item, "MARK_ENDED", "Mark ended")}</div> : null}
          </li>)}</ul> : <p className="pipeline-empty">Nothing waiting for review.</p>}
        </Section> : null}

        {tab === "cities" ? <Section title="Cities" count={overview.cities?.length ?? 0} hint="Who is where, by role group. A record with several roles counts in each group it belongs to.">
          <table className="pipeline-table"><thead><tr><th>City</th><th>Records</th><th>Artists</th><th>Professionals</th><th>Companies</th><th>Venues and festivals</th><th>Suppliers</th></tr></thead><tbody>
            {(overview.cities ?? []).map((city: Row) => <tr key={`${city.market}-${city.locality}`}>
              <td>{city.locality === "Unplaced" ? <span>Place not stated</span> : <button type="button" className="discovery-link" onClick={() => { setTab("directory"); setFilter("locality", city.locality); }}>{city.locality}</button>}<small>{city.market}</small></td>
              <td>{city.entities}</td><td>{city.artists}</td><td>{city.professionals}</td><td>{city.organisations}</td><td>{city.venuesAndFestivals}</td><td>{city.suppliers}</td>
            </tr>)}
          </tbody></table>
          <div className="industry-genres"><h3>Genres stated by sources</h3>{Object.entries(overview.genres ?? {}).map(([genre, count]) => <span key={genre} className="pipeline-tag">{genre} · {String(count)}</span>)}</div>
        </Section> : null}

        {tab === "intelligence" && intelligence ? <Section title="Prestige Intelligence: Music section" hint={intelligence.route}>
          <p className="industry-banner"><b>Not sent.</b> Receiving-product acceptance: <b>not started</b>. Publication: <b>not authorised</b>. These read models are prepared locally; Intelligence reads only through governed Nexus contracts.</p>
          <table className="pipeline-table"><thead><tr><th>Projection</th><th>Here</th><th>Path to Intelligence</th></tr></thead><tbody>
            {intelligence.projections.map((projection: Row) => <tr key={projection.name}>
              <td><strong>{projection.name}</strong><small>{projection.detail}</small></td>
              <td>{projection.localState === "READY_LOCAL" ? "Ready (local)" : "Empty"}</td>
              <td>{projection.handoff === "BLOCKED_CONTRACT_GAP" ? "Blocked: contract gap" : "Partly, via existing contracts"}</td>
            </tr>)}
          </tbody></table>
          <div className="discovery-grid">
            <div><h3>Records</h3><ul className="discovery-consumers">{Object.entries(intelligence.entityCounts).map(([state, count]) => <li key={state}><b>{ENTITY_HANDOFF[state] ?? state}</b><span className="pipeline-count">{String(count)}</span></li>)}</ul></div>
            <div><h3>Relationships</h3><ul className="discovery-consumers">{Object.entries(intelligence.relationshipCounts).map(([state, count]) => <li key={state}><b>{REL_HANDOFF[state] ?? state}</b><span className="pipeline-count">{String(count)}</span></li>)}</ul></div>
          </div>
          <h3>Contract dependencies (escalated through Atlas)</h3>
          <ul className="industry-dependencies">{intelligence.contractDependencies.map((dependency: Row) => <li key={dependency.need}><b>{dependency.owner}</b> {dependency.need}<small>Unblocks: {dependency.blocks.join(", ")}</small></li>)}</ul>
          <h3>Referred to prospect qualification</h3>
          {overview.referrals?.length ? <ul className="industry-dependencies">{overview.referrals.map((referral: Row) => <li key={referral.entityId}><b>{referral.label}</b> {referral.state === "REFERRED" ? "waiting in the qualification queue" : "already a prospect candidate"}<small>{date(referral.createdAt)} · no outreach</small></li>)}</ul> : <p className="pipeline-empty">No referrals yet.</p>}
        </Section> : null}
      </div>

      {dossier ? <aside className="industry-dossier" aria-label={`Dossier: ${dossier.entity.label}`}>
        <header><div><span className="operator-kicker">{KIND_LABEL[dossier.entity.kind] ?? dossier.entity.kind}</span><h2>{dossier.entity.label}</h2></div>
          <button type="button" className="operator-button secondary" onClick={() => setDossier(null)} aria-label="Close dossier">Close</button></header>
        <Roles roles={dossier.roles} />
        <dl className="industry-facts">
          <dt>Place</dt><dd>{text(dossier.entity.locality)}, {dossier.entity.market}</dd>
          {dossier.entity.officialUrl ? <><dt>Official site</dt><dd>{dossier.entity.officialUrl}</dd></> : null}
          {dossier.entity.contactPolicy === "PERSON_NAME_AND_ROLE_ONLY" ? <><dt>Privacy</dt><dd>Name and published role only; no contact details are kept.</dd></> : null}
          {dossier.entity.genres?.length ? <><dt>Genres</dt><dd>{dossier.entity.genres.join(", ")}</dd></> : null}
          {dossier.entity.aliases?.length ? <><dt>Also known as</dt><dd>{dossier.entity.aliases.join(", ")}</dd></> : null}
          <dt>Identity</dt><dd>{dossier.entity.canonicalEntityId ? "Nexus canonical" : "AIRE proposal"} · {ENTITY_HANDOFF[dossier.handoff?.state] ?? "—"}</dd>
          <dt>Strategy</dt><dd>{(dossier.strategies ?? []).map((s: string) => STRATEGY[s] ?? s).join(", ")}</dd>
          {dossier.referral ? <><dt>Qualification</dt><dd>Referred {date(dossier.referral.createdAt)} · {dossier.referral.state === "REFERRED" ? "in the queue" : "matched an existing candidate"}</dd></> : null}
        </dl>
        {(dossier.entity.conflicts ?? []).map((conflict: Row, index: number) => <p key={index} className="discovery-warn">{CONFLICT[conflict.code] ?? conflict.code}</p>)}
        {canOperate && !dossier.referral && (dossier.strategies ?? []).includes("EVENT_ORGANISER_ENGAGEMENT") && dossier.entity.kind !== "PERSON" ? <div className="industry-refer">
          {tab !== "review" ? reasonBox : null}
          <button className="operator-button" disabled={busy || !reasonOk} onClick={() => post({ action: "REFER_FOR_QUALIFICATION", entityId: dossier.entity.id, reason },
            (body) => body.result?.outcome === "ALREADY_REFERRED" ? "Already referred." : body.result?.outcome === "MATCHED_EXISTING" ? "Matched an existing prospect candidate; nothing changed." : "Referred to prospect qualification. No message is sent.")}>Refer to prospect qualification</button>
          <small>Adds a review-required candidate to the existing qualification queue. It is not an opportunity and sends nothing.</small>
        </div> : null}

        <h3>Relationships <span className="pipeline-count">{dossier.relationships?.length ?? 0}</span></h3>
        {canOperate && tab !== "review" && !(dossier.strategies ?? []).includes("EVENT_ORGANISER_ENGAGEMENT") ? reasonBox : null}
        <ul className="industry-relations">{(dossier.relationships ?? []).map((relationship: Row) => {
          const open = openEvidence === relationship.id;
          const outgoing = relationship.direction === "OUTGOING";
          return <li key={relationship.id} className={relationship.reviewState === "CONFLICT" ? "conflict" : ""}>
            <p>{outgoing ? <b>{dossier.entity.label}</b> : <button type="button" className="discovery-link" onClick={() => openDossier(relationship.counterpart.id)}>{relationship.counterpart.label}</button>}
              {" "}{RELATION_LABEL[relationship.relation] ?? relationship.relation}{" "}
              {outgoing ? <button type="button" className="discovery-link" onClick={() => openDossier(relationship.counterpart.id)}>{relationship.counterpart.label}</button> : <b>{dossier.entity.label}</b>}</p>
            <small><span className={`industry-state ${tone(relationship.verificationState)}`}>{VERIFICATION[relationship.verificationState] ?? relationship.verificationState}</span>
              {relationship.strength.toLowerCase()} · {Number(relationship.confidence).toFixed(2)} · {relationship.isCurrent ? "current" : `ended ${relationship.validTo ? date(relationship.validTo) : ""}`} · {REL_HANDOFF[relationship.handoff?.state] ?? ""}</small>
            {(relationship.conflicts ?? []).map((conflict: Row, index: number) => <small key={index} className="discovery-warn">{CONFLICT[conflict.code] ?? conflict.code}</small>)}
            <button type="button" className="industry-toggle" aria-expanded={open} onClick={() => setOpenEvidence(open ? null : relationship.id)}>{open ? "Hide" : "Show"} evidence and history ({relationship.evidence?.length ?? 0})</button>
            {open ? <div className="industry-evidence">
              <ol>{(relationship.evidence ?? []).map((item: Row, index: number) => <li key={index}>
                <b>{SOURCE_KIND[item.sourceKind] ?? item.sourceKind}</b> · {item.assertion === "CURRENT" ? "states" : item.assertion === "ENDED" ? "says it ended" : "denies"} · {item.strength.toLowerCase()} · {date(item.observedAt)}
                {item.excerpt ? <q>{item.excerpt}</q> : null}{item.sourceUrl ? <small>{item.sourceUrl}</small> : null}</li>)}</ol>
              {relationship.history?.length ? <ol className="industry-history">{relationship.history.map((entry: Row, index: number) => <li key={index}>{date(entry.at)}: {VERIFICATION[entry.fromState] ?? "new"} → {VERIFICATION[entry.toState] ?? entry.toState} by {entry.actor}{entry.reason ? <small>{entry.reason}</small> : null}</li>)}</ol> : null}
              {canOperate && relationship.relation !== "PERFORMS_AT" ? <div className="pipeline-buttons">
                {relationship.verificationState !== "OPERATOR_CONFIRMED" && relationship.isCurrent ? review(relationship, "CONFIRM", "Confirm") : null}
                {relationship.verificationState !== "REJECTED" ? review(relationship, "REJECT", "Reject") : null}
                {relationship.isCurrent ? review(relationship, "MARK_ENDED", "Mark ended") : null}
                {["OPERATOR_CONFIRMED", "REJECTED"].includes(relationship.verificationState) ? review(relationship, "REOPEN", "Reopen") : null}
              </div> : null}
            </div> : null}
          </li>;
        })}</ul>

        {dossier.events?.length || dossier.venueEvents?.length ? <><h3>Events</h3><ul className="industry-relations">
          {[...(dossier.events ?? []), ...(dossier.venueEvents ?? [])].map((event: Row) => <li key={event.eventId}><p><b>{event.title}</b></p><small>{date(event.localDate)}{event.venueLabel ? ` · ${event.venueLabel}` : ""}{event.performers?.length ? ` · ${event.performers.join(", ")}` : ""}</small></li>)}
        </ul></> : null}
      </aside> : null}
    </div>
  </div>;
}
