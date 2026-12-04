"use client";

import { useCallback, useEffect, useState } from "react";

type Row = Record<string, any>;
type Overview = {
  viewerRole: string;
  control: { paused: boolean; killSwitch: boolean; paidProvidersEnabled: boolean; structuredProvidersEnabled: boolean };
  metrics: Record<string, number>;
  scopes: Row[]; events: Row[]; relationships: Row[]; artists: Row[];
  handoff: { counts: Record<string, number>; contractGap: { provider: string; missingFrom: string; heldEvents: number } | null; events: Array<{ eventId: string; state: string; reason: string }> };
  consumers: Row[];
};

const PRODUCTS: Record<string, string> = { last_train_home: "Last Train Home", ticket_report: "Ticket Report", prestige_global: "Prestige Global", event_suite_resources: "Resources" };
const RELATIONS: Record<string, string> = { OCCURS_AT: "takes place at", PERFORMS_AT: "performs at", PROMOTES: "promotes", IS_OFFICIAL_SOURCE_FOR: "is the official site of", REFERENCES: "lists" };
const HANDOFF: Record<string, string> = {
  CARRIED_BY_SOURCE_DISCOVERY_RESULT: "In Nexus evidence",
  HELD_CONTRACT_GAP: "Held: no Nexus contract",
  HELD_CONFLICT: "Held: sources disagree",
  NEXUS_CANONICAL: "Nexus canonical",
};
const CONSUMER: Record<string, string> = { SHADOW_ONLY: "Shadow only", AWAITING_NEXUS: "Waiting for Nexus", NEEDS_LOCATION: "Needs venue location", NO_SCOPE: "No scope" };
const CONFLICT: Record<string, string> = { START_TIME_MISMATCH: "start times differ", DATE_MISMATCH: "dates differ", STATUS_MISMATCH: "status differs", KEY_COLLISION: "matches two events" };

function day(value: string | null | undefined) {
  if (!value) return "—";
  return new Date(`${value.slice(0, 10)}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
}
function time(value: string | null | undefined, timezone: string | null | undefined) {
  if (!value) return "Time not confirmed";
  try { return new Date(value).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: timezone ?? "UTC" }); } catch { return "—"; }
}
function when(value: string | null | undefined) {
  return value ? new Date(value).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "Never";
}
function Section({ title, count, hint, children }: { title: string; count?: number; hint?: string; children: React.ReactNode }) {
  return <section className="pipeline-section" aria-label={title}><header><h2>{title}{typeof count === "number" ? <span className="pipeline-count">{count}</span> : null}</h2>{hint ? <p>{hint}</p> : null}</header>{children}</section>;
}
function Empty({ text }: { text: string }) { return <p className="pipeline-empty">{text}</p>; }
function providerWork(value: string | null) {
  if (!value) return "Not planned";
  const [state, reason] = value.split(":");
  if (state === "HELD" && reason === "PROVIDER_NOT_ACTIVATED") return "Held: provider not activated";
  return ({ QUEUED: "Queued", LEASED: "Running", SUCCEEDED: "Completed", NO_FURTHER_ACTION: "Nothing new", HELD: "Held", DEAD: "Failed", STOPPED: "Stopped", CANCELLED: "Cancelled" } as Record<string, string>)[state!] ?? state;
}

export function DiscoveryView() {
  const [data, setData] = useState<Overview | null>(null);
  const [preview, setPreview] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState("");
  const [openEvent, setOpenEvent] = useState<string | null>(null);

  const load = useCallback(async () => {
    const response = await fetch("/api/discovery", { cache: "no-store" });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) { setError(body.message ?? "Discovery is unavailable."); return; }
    setError(null); setData(body.overview); setPreview(Boolean(body.preview));
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function post(payload: Record<string, unknown>, success: (body: Row) => string) {
    setBusy(true);
    try {
      const response = await fetch("/api/discovery", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) { setToast(body.message ?? "The action was refused."); return null; }
      setToast(success(body));
      await load();
      return body;
    } finally { setBusy(false); }
  }

  const header = <header className="operator-page-header">
    <div><span className="operator-kicker">SHARED EVENT AND ARTIST DISCOVERY</span><h1>Discovery</h1>
      <p>One shared register of events, venues and emerging artists for every Prestige product. Provider and first-party listings for the same night become one event. Everything here is an AIRE proposal: Prestige Nexus decides canonical events and artists, and each product decides what to publish.</p></div>
  </header>;
  if (error) return <div className="pipeline discovery">{header}<p className="pipeline-empty">{error}</p></div>;
  if (!data) return <div className="pipeline discovery"><p className="pipeline-empty">Loading discovery…</p></div>;

  const role = data.viewerRole;
  const canOperate = role === "operator" || role === "admin";
  const isAdmin = role === "admin";
  const m = data.metrics;
  const providersOn = data.control.structuredProvidersEnabled;
  const reasonOk = reason.trim().length >= 5;
  const handoffById = new Map(data.handoff.events.map((item) => [item.eventId, item]));

  return <div className="pipeline discovery">
    {header}
    {toast ? <p className="pipeline-toast" role="status" onClick={() => setToast(null)}>{toast}</p> : null}

    <section className="pipeline-control" aria-label="Discovery controls">
      <div className="pipeline-control-facts">
        <p><b>Structured providers:</b> {providersOn ? "Activated in this database." : "Off. Ticketmaster work is planned and held; no provider request is made."} Turning them on needs a separately authorised database change and deployment credential; this page cannot do it.</p>
        <p><b>Paid providers:</b> Off. Venues that would need a paid lookup stop at their budget.</p>
        <p><b>Publication and messages:</b> Never from here. Products keep their own editorial review.</p>
      </div>
      {canOperate ? <div className="pipeline-control-actions">
        <label>Reason<input value={reason} onChange={(event) => setReason(event.target.value)} placeholder="At least five characters" maxLength={500} /></label>
        {preview ? <div className="pipeline-buttons">
          {isAdmin ? <button className="operator-button secondary" disabled={busy} onClick={() => post({ action: "PREVIEW_SET_FIXTURE_PROVIDER", enabled: !providersOn }, () => providersOn ? "Local fixture provider switched off." : "Local fixture provider switched on (this preview database only).")}>{providersOn ? "Switch off local fixture provider" : "Switch on local fixture provider"}</button> : null}
          <button className="operator-button secondary" disabled={busy} onClick={() => post({ action: "PREVIEW_RUN_WORKER" }, (body) => `Fixture worker ran: ${body.report?.claimed ?? 0} items.`)}>Run worker once (fixture)</button>
        </div> : null}
        {preview ? <small>Preview only: the fixture provider answers from local fictional data and makes no network request.</small> : null}
      </div> : <p className="pipeline-readonly">Read-only access: you can follow discovery but not plan it.</p>}
    </section>

    <div className="operator-stats pipeline-metrics discovery-metrics">
      {[["Events", m.events], ["Seen in 2+ sources", m.crossSourceEvents], ["Duplicates prevented", m.duplicatesPrevented], ["Needs review", m.conflicts], ["Artists", m.artists], ["Relationships", m.relationships], ["Provider requests", m.providerRequests]].map(([label, value]) =>
        <div className="operator-stat" key={label as string}><span>{label}</span><strong>{value ?? 0}</strong></div>)}
    </div>

    <Section title="Discovery areas" count={data.scopes.length} hint="Each area is a market and a place (town or map radius) with its own provider page limit and expansion budget. Planning queues bounded work; it is safe to repeat the same day.">
      {data.scopes.length ? <table className="pipeline-table"><thead><tr><th>Area</th><th>Where</th><th>Products</th><th>Limits</th><th>Provider work</th><th>Events</th>{canOperate ? <th><span className="sr-only">Actions</span></th> : null}</tr></thead><tbody>
        {data.scopes.map((scope) => <tr key={scope.scopeKey}>
          <td><span className="pipeline-subject"><strong>{scope.label}</strong><small>{scope.scopeKey}{scope.enabled ? "" : " · disabled"}</small></span></td>
          <td>{scope.locality ?? "—"}, {scope.market}{scope.latitude != null ? <small>{scope.radiusKm} km around {Number(scope.latitude).toFixed(3)}, {Number(scope.longitude).toFixed(3)}</small> : null}</td>
          <td className="pipeline-products">{(scope.products ?? []).map((product: string) => <span key={product} className="pipeline-tag product">{PRODUCTS[product] ?? product}</span>)}</td>
          <td><small>{(scope.providers ?? []).join(", ").toLowerCase() || "first-party only"} · ≤ {scope.maxProviderPages} pages · {scope.windowDays} days · {scope.seedCount} official {scope.seedCount === 1 ? "site" : "sites"}</small></td>
          <td>{providerWork(scope.providerWork)}<small>Planned {when(scope.lastPlannedAt)}</small></td>
          <td>{scope.eventCount}</td>
          {canOperate ? <td className="pipeline-row-actions"><button className="operator-button secondary" disabled={busy || !reasonOk || !scope.enabled} onClick={() => post({ action: "PLAN_SCOPE", scopeKey: scope.scopeKey, reason }, (body) => {
            const work = body.result?.providerWork?.[0];
            return `Planned ${scope.label}: provider work ${work ? (work.state === "HELD" ? "held (provider not activated)" : work.outcome === "RELEASED" ? "released from hold and queued" : work.outcome === "REPLAYED" || work.outcome === "DUPLICATE_ACTIVE" ? "already planned" : work.outcome === "FRESH_RESULT_EXISTS" ? "fresh result reused" : "queued") : "none"}, ${body.result?.seeds?.length ?? 0} official ${body.result?.seeds?.length === 1 ? "site" : "sites"} routed.`;
          })}>Plan</button></td> : null}
        </tr>)}
      </tbody></table> : <Empty text="No discovery areas yet. An admin adds them." />}
      {canOperate && !reasonOk && data.scopes.length ? <small className="pipeline-note">Enter a reason above to plan an area.</small> : null}
    </Section>

    <Section title="Events" count={data.events.length} hint="One row per real-world occurrence. Ticketmaster and the venue's or artist's own site are matched by provider ID, or by venue, local date and headliner.">
      {data.events.length ? <table className="pipeline-table discovery-events"><thead><tr><th>Date</th><th>Event</th><th>Venue</th><th>Sources</th><th>Status</th><th>Nexus</th></tr></thead><tbody>
        {data.events.map((event) => {
          const handoff = handoffById.get(event.id);
          const open = openEvent === event.id;
          return [<tr key={event.id} className={event.reviewState === "CONFLICT" ? "discovery-conflict" : ""}>
            <td>{day(event.localDate)}<small>{time(event.startAt, event.timezone)}</small></td>
            <td><button type="button" className="discovery-link" aria-expanded={open} onClick={() => setOpenEvent(open ? null : event.id)}>{event.title}</button><small>{(event.performers ?? []).join(", ")}</small></td>
            <td>{event.venueLabel ?? "—"}<small>{event.locality ?? ""}{event.latitude != null ? " · located" : ""}</small></td>
            <td><span className="pipeline-products">{(event.providers ?? []).map((provider: string) => <span key={provider} className="pipeline-tag">{provider === "PUBLIC_WEB" ? "Official site" : provider.charAt(0) + provider.slice(1).toLowerCase()}</span>)}</span><small>{event.evidenceCount} {event.evidenceCount === 1 ? "listing" : "listings"}</small></td>
            <td>{event.status === "SCHEDULED" ? "Scheduled" : String(event.status).charAt(0) + String(event.status).slice(1).toLowerCase()}{event.reviewState === "CONFLICT" ? <small className="discovery-warn">Review: {(event.conflicts ?? []).map((c: Row) => CONFLICT[c.code] ?? c.code).join(", ")}</small> : null}</td>
            <td>{handoff ? HANDOFF[handoff.state] : "—"}</td>
          </tr>, open ? <tr key={`${event.id}-evidence`} className="discovery-evidence"><td colSpan={6}>
            <ol>{(event.evidence ?? []).map((item: Row, index: number) => <li key={index}><b>{item.provider === "PUBLIC_WEB" ? "Official site" : item.provider}</b> · {item.status?.toLowerCase()} · {item.startAt ? new Date(item.startAt).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "date only"} · <code>{item.evidenceRef}</code></li>)}</ol>
            {handoff ? <small>{handoff.reason}</small> : null}
          </td></tr> : null];
        })}
      </tbody></table> : <Empty text="No events discovered yet. Plan an area or crawl a venue's official site." />}
    </Section>

    <Section title="Emerging artists" count={data.artists.length} hint="Performers found on listings. An artist's own website becomes a bounded crawl; nothing here is a commercial prospect or a contact.">
      {data.artists.length ? <table className="pipeline-table"><thead><tr><th>Artist</th><th>Official site</th><th>Performances</th><th>Identity</th><th>Next step</th></tr></thead><tbody>
        {data.artists.map((artist) => <tr key={artist.subjectKey}>
          <td><span className="pipeline-subject"><strong>{artist.subjectLabel ?? artist.subjectKey}</strong><small>{artist.subjectKey}</small></span></td>
          <td>{artist.sourceUrl && artist.sourceClass === "OFFICIAL_FIRST_PARTY_PAGE" ? <small>{artist.sourceUrl}</small> : <small>Not known</small>}</td>
          <td>{artist.performances}</td>
          <td>{artist.canonicalEntityId ? "Nexus canonical" : "AIRE proposal"}{artist.sameNameSubjects ? <small className="discovery-warn">Same name as {artist.sameNameSubjects} other {artist.sameNameSubjects === 1 ? "subject" : "subjects"}: Nexus to resolve</small> : null}</td>
          <td>{artist.workState === "QUEUED" ? "Site crawl queued" : artist.workState === "SUCCEEDED" ? "Site crawled" : artist.workState === "STOPPED" ? "Stopped at budget" : artist.workState === "HELD" ? "Held" : String(artist.nextAction ?? "—").toLowerCase().replace(/_/g, " ")}</td>
        </tr>)}
      </tbody></table> : <Empty text="No artists yet." />}
    </Section>

    <Section title="Relationships" count={data.relationships.length} hint="Proposed edges for Nexus: who performs where, where an event happens, who promotes it, and which site is official.">
      {data.relationships.length ? <ul className="discovery-relations">{data.relationships.slice(0, 60).map((rel) => <li key={rel.id}><b>{rel.fromLabel ?? rel.fromKey}</b> {RELATIONS[rel.relation] ?? rel.relation} <b>{rel.toLabel ?? rel.toKey}</b><small>{rel.evidenceCount} evidence · {(rel.sourceKinds ?? []).join(", ").toLowerCase().replace(/_/g, "-")}</small></li>)}</ul> : <Empty text="No relationships yet." />}
    </Section>

    <div className="discovery-grid">
      <Section title="Product readiness" hint="What each product can do with these proposals today. AIRE writes nothing to any product.">
        <ul className="discovery-consumers">{data.consumers.map((consumer) => <li key={consumer.product}><b>{consumer.label}</b><span className={`pipeline-tag consumer-${String(consumer.state).toLowerCase()}`}>{CONSUMER[consumer.state] ?? consumer.state}</span><small>{consumer.reason}</small></li>)}</ul>
      </Section>
      <Section title="Nexus handoff" hint="Nothing is sent from this page. First-party evidence already travels in the existing source-discovery result.">
        <ul className="discovery-consumers">{Object.entries(data.handoff.counts).map(([state, count]) => <li key={state}><b>{HANDOFF[state] ?? state}</b><span className="pipeline-count">{count}</span></li>)}</ul>
        {data.handoff.contractGap ? <p className="pipeline-note">{data.handoff.contractGap.heldEvents} provider-only events are held: {data.handoff.contractGap.missingFrom} has no provider class for {data.handoff.contractGap.provider.toLowerCase()}. Nexus must version that contract first.</p> : null}
      </Section>
    </div>
  </div>;
}
