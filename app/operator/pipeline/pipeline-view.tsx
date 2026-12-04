"use client";

import { useCallback, useEffect, useState } from "react";

type Row = Record<string, any>;
type Overview = {
  viewerRole: string;
  control: { paused: boolean; killSwitch: boolean; maxActiveLeases: number; perOriginActiveLeases: number; paidProvidersEnabled: boolean; reason: string | null; updatedAt: string };
  states: Record<string, number>;
  oldestQueuedAt: string | null;
  held: Row[]; failures: Row[]; active: Row[]; queued: Row[]; completed: Row[]; budgets: Row[]; observations: Row[]; events: Row[];
  nextActions: Record<string, number>;
};

const HOLD_REASONS: Record<string, string> = {
  PAID_PROVIDER_DISABLED: "Needs a paid provider (Google Places, Apollo or OpenAI). Paid providers are off until separately authorised.",
  PROVIDER_NOT_ACTIVATED: "Needs a structured event or registry provider that is not activated. Activation is a separately authorised database and deployment change.",
  EXECUTION_NOT_ACTIVATED: "Recorded for later: this kind of work is not executable in phase 2.",
  HUMAN_REVIEW_REQUIRED: "Conflicting Nexus identities. Nexus identity review is needed before any work.",
  VERIFIED_SOURCE_REQUIRED: "No verified first-party source to crawl yet.",
};
const STOP_REASONS: Record<string, string> = {
  EXPANSION_DEPTH_LIMIT: "Depth limit reached",
  EXPANSION_SPAWN_LIMIT: "Follow-up limit reached",
  EXPANSION_ENTITY_TYPE_NOT_ALLOWED: "Entity type outside the expansion scope",
  EXPANSION_PROVIDER_NOT_ALLOWED: "Would need a provider the budget does not allow",
  EXPANSION_REQUEST_BUDGET_EXHAUSTED: "Request budget used up",
  EXPANSION_BUDGET_EXHAUSTED: "Budget exhausted",
  EXPANSION_BUDGET_STOPPED: "Budget stopped",
};
const PURPOSES: Record<string, string> = {
  SOURCE_DISCOVERY: "Verified-source crawl", EVENT_PROVIDER_DISCOVERY: "Provider event discovery", WEBSITE_RESOLUTION: "Website resolution", ENTITY_CLASSIFICATION: "Entity classification",
  IDENTITY_REVIEW: "Identity review", LEGAL_IDENTITY_RESEARCH: "Legal identity", COMMERCIAL_RESEARCH: "Commercial research", BUYER_RESEARCH: "Buyer research",
};
const NEXT_ACTIONS: Record<string, string> = {
  STOP: "Stop", NO_ACTION: "No action", IDENTITY_REVIEW: "Identity review", ENTITY_CLASSIFICATION: "Classify entity", SOURCE_DISCOVERY: "Crawl source",
  WEBSITE_RESOLUTION: "Resolve website", EVENT_DISCOVERY: "Discover events", RESOURCES_REVIEW: "Resources review", RESOURCES_CREATE_LISTING: "Create listing",
  COMMERCIAL_CLASSIFICATION: "Commercial classification", COMMERCIAL_RESEARCH: "Commercial research", BUYER_RESEARCH: "Buyer research",
  HUMAN_REVIEW: "Human review", COMMUNICATION_READY: "Communication ready", DEFER: "Defer",
};
const PRODUCTS: Record<string, string> = { event_suite_resources: "Resources", last_train_home: "LTH", ticket_report: "Ticket Report", prestige_global: "Global" };
const IDENTITY: Record<string, string> = { CANONICAL_MATCH: "Nexus identity", CANDIDATE_MATCH: "Candidate", AMBIGUOUS: "Ambiguous", UNRESOLVED: "Unresolved", DUPLICATE_OBSERVATION: "Duplicate" };

function when(value: string | null | undefined) {
  if (!value) return "—";
  const date = new Date(value);
  return date.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}
function subject(row: Row) {
  return <span className="pipeline-subject"><strong>{row.subjectLabel || row.subjectKey}</strong>{row.subjectLabel ? <small>{row.subjectKey}</small> : null}</span>;
}
function Meter({ used, max, label }: { used: number; max: number; label: string }) {
  const pct = max > 0 ? Math.min(100, Math.round((used / max) * 100)) : 0;
  return <div className="pipeline-meter"><span>{label}</span><div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={max} aria-valuenow={used}><i style={{ width: `${pct}%` }} className={pct >= 100 ? "full" : pct >= 80 ? "warn" : ""} /></div><small>{used.toLocaleString("en-GB")} / {max.toLocaleString("en-GB")}</small></div>;
}
function Section({ title, count, hint, children }: { title: string; count?: number; hint?: string; children: React.ReactNode }) {
  return <section className="pipeline-section" aria-label={title}><header><h2>{title}{typeof count === "number" ? <span className="pipeline-count">{count}</span> : null}</h2>{hint ? <p>{hint}</p> : null}</header>{children}</section>;
}
function Empty({ text }: { text: string }) { return <p className="pipeline-empty">{text}</p>; }

export function PipelineView() {
  const [data, setData] = useState<Overview | null>(null);
  const [preview, setPreview] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState("");
  const [intake, setIntake] = useState({ subjectLabel: "", sourceUrl: "", subjectEntityType: "VENUE", businessType: "", roles: "", locality: "", marketScope: "GB" });
  const [routed, setRouted] = useState<Row | null>(null);

  const load = useCallback(async () => {
    const response = await fetch("/api/pipeline", { cache: "no-store" });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) { setError(body.message ?? "The pipeline is unavailable."); return; }
    setError(null); setData(body.overview); setPreview(Boolean(body.preview));
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function post(payload: Record<string, unknown>, success: string) {
    setBusy(true);
    try {
      const response = await fetch("/api/pipeline", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) { setToast(body.message ?? "The action was refused."); return null; }
      setToast(success);
      await load();
      return body;
    } finally { setBusy(false); }
  }

  if (error) return <div className="pipeline"><header className="operator-page-header"><div><span className="operator-kicker">ACQUISITION AND ENRICHMENT</span><h1>Pipeline</h1><p>{error}</p></div></header></div>;
  if (!data) return <div className="pipeline"><p className="pipeline-empty">Loading pipeline status…</p></div>;

  const role = data.viewerRole;
  const canOperate = role === "operator" || role === "admin";
  const isAdmin = role === "admin";
  const c = data.control;
  const status = c.killSwitch ? { label: "Stopped by kill switch", tone: "killed" } : c.paused ? { label: "Paused", tone: "paused" } : { label: "Running", tone: "running" };
  const retrying = data.failures.filter((row) => row.state === "QUEUED");
  const dead = data.failures.filter((row) => row.state === "DEAD");
  const reasonOk = reason.trim().length >= 5;
  const control = (action: string, label: string) => post({ action, reason }, label).then((result) => { if (result) setReason(""); });

  return <div className="pipeline">
    <header className="operator-page-header">
      <div><span className="operator-kicker">ACQUISITION AND ENRICHMENT</span><h1>Pipeline</h1>
        <p>Every incoming subject is classified, routed and queued as bounded work. AIRE runs the work; Prestige Nexus stays the identity and evidence authority. Nothing here sends a message, calls a paid provider or publishes.</p></div>
      <span className={`pipeline-status ${status.tone}`} role="status">{status.label}</span>
    </header>

    {toast ? <p className="pipeline-toast" role="status" onClick={() => setToast(null)}>{toast}</p> : null}

    <section className="pipeline-control" aria-label="Pipeline controls">
      <div className="pipeline-control-facts">
        <p><b>Execution:</b> {status.label}. {c.reason ? <>Last change: “{c.reason}” ({when(c.updatedAt)}).</> : null}</p>
        <p><b>Executable work:</b> verified-source crawling only, at most {c.maxActiveLeases} at once and {c.perOriginActiveLeases} per website.</p>
        <p><b>Paid providers:</b> Off. Enabling them needs a separately reviewed authorisation; this page cannot turn them on.</p>
      </div>
      {canOperate ? <div className="pipeline-control-actions">
        <label>Reason for the change<input value={reason} onChange={(event) => setReason(event.target.value)} placeholder="At least five characters" maxLength={500} /></label>
        <div className="pipeline-buttons">
          {!c.paused ? <button className="operator-button secondary" disabled={busy || !reasonOk} onClick={() => control("PAUSE", "Pipeline paused.")}>Pause</button> : null}
          {!c.killSwitch ? <button className="operator-button danger" disabled={busy || !reasonOk} onClick={() => control("KILL", "Kill switch on. No work will be claimed.")}>Kill switch</button> : null}
          {isAdmin && c.killSwitch ? <button className="operator-button secondary" disabled={busy || !reasonOk} onClick={() => control("CLEAR_KILL", "Kill switch cleared. The pipeline stays paused.")}>Clear kill switch</button> : null}
          {isAdmin && c.paused && !c.killSwitch ? <button className="operator-button" disabled={busy || !reasonOk} onClick={() => control("RESUME", "Pipeline resumed.")}>Resume</button> : null}
          {preview ? <button className="operator-button secondary" disabled={busy} onClick={() => post({ action: "PREVIEW_RUN_WORKER" }, "Fixture worker ran once.")}>Run worker once (fixture)</button> : null}
        </div>
        {!isAdmin ? <small>Any operator can pause or stop. Only an admin can resume or requeue.</small> : null}
      </div> : <p className="pipeline-readonly">Read-only access: you can follow progress but not change it.</p>}
    </section>

    <div className="operator-stats pipeline-metrics">
      {[["Queued", data.states.QUEUED ?? 0], ["In progress", data.states.LEASED ?? 0], ["Held", data.states.HELD ?? 0], ["Retrying", retrying.length], ["Failed", data.states.DEAD ?? 0], ["Completed", (data.states.SUCCEEDED ?? 0) + (data.states.NO_FURTHER_ACTION ?? 0)], ["Stopped by limits", data.states.STOPPED ?? 0]].map(([label, value]) =>
        <div className="operator-stat" key={label as string}><span>{label}</span><strong>{value}</strong></div>)}
    </div>
    {data.oldestQueuedAt ? <p className="pipeline-note">Oldest queued work has been waiting since {when(data.oldestQueuedAt)}.</p> : null}

    {canOperate ? <Section title="Route a subject" hint="Classify and route one venue, organisation or source. A verified website becomes a deterministic crawl; anything else is recorded with its next action.">
      <form className="pipeline-intake" onSubmit={async (event) => { event.preventDefault(); const body = await post({ action: "INTAKE", ...intake }, "Subject routed."); if (body) setRouted(body.result); }}>
        <label>Name<input required value={intake.subjectLabel} onChange={(event) => setIntake({ ...intake, subjectLabel: event.target.value })} maxLength={300} /></label>
        <label>Verified website (https)<input type="url" pattern="https://.*" value={intake.sourceUrl} onChange={(event) => setIntake({ ...intake, sourceUrl: event.target.value })} placeholder="https://" /></label>
        <label>Type<select value={intake.subjectEntityType} onChange={(event) => setIntake({ ...intake, subjectEntityType: event.target.value })}>{["VENUE", "ORGANISATION", "PLACE", "EVENT", "CREATIVE_ENTITY", "UNKNOWN"].map((type) => <option key={type} value={type}>{type.replace("_", " ").toLowerCase()}</option>)}</select></label>
        <label>Business type<input value={intake.businessType} onChange={(event) => setIntake({ ...intake, businessType: event.target.value })} placeholder="e.g. hotel, event agency" /></label>
        <label>Roles<input value={intake.roles} onChange={(event) => setIntake({ ...intake, roles: event.target.value })} placeholder="e.g. event venue, conference host" /></label>
        <label>Town<input value={intake.locality} onChange={(event) => setIntake({ ...intake, locality: event.target.value })} /></label>
        <label>Market<select value={intake.marketScope} onChange={(event) => setIntake({ ...intake, marketScope: event.target.value })}><option value="GB">United Kingdom</option><option value="ZA">South Africa</option><option value="IE">Ireland</option></select></label>
        <button className="operator-button" disabled={busy || !intake.subjectLabel.trim()}>Route subject</button>
      </form>
      {routed ? <div className="pipeline-routed" role="status"><b>{NEXT_ACTIONS[routed.nextAction] ?? routed.nextAction}</b> — {routed.nextActionReason}{routed.work ? <> Work: {routed.work.outcome === "CREATED" ? (routed.work.state === "HELD" ? `held (${HOLD_REASONS[routed.work.holdReason] ?? routed.work.holdReason})` : "queued") : routed.work.outcome.toLowerCase().replace(/_/g, " ")}.</> : null}</div> : null}
    </Section> : null}

    <Section title="Held records" count={data.held.length} hint="Recorded and waiting. Nothing held is executed until its reason is resolved.">
      {data.held.length ? <table className="pipeline-table"><thead><tr><th>Subject</th><th>Work</th><th>Why it is held</th><th>Since</th>{canOperate ? <th><span className="sr-only">Actions</span></th> : null}</tr></thead><tbody>
        {data.held.map((row) => <tr key={row.id}><td>{subject(row)}</td><td>{PURPOSES[row.purpose] ?? row.purpose}</td><td>{HOLD_REASONS[row.holdReason] ?? row.holdReason}</td><td>{when(row.createdAt)}</td>
          {canOperate ? <td className="pipeline-row-actions">{isAdmin && row.holdReason === "HUMAN_REVIEW_REQUIRED" ? <button className="operator-button secondary" disabled={busy || !reasonOk} onClick={() => post({ action: "REQUEUE", workId: row.id, reason }, "Work requeued.")}>Requeue</button> : null}<button className="operator-button secondary" disabled={busy || !reasonOk} onClick={() => post({ action: "CANCEL", workId: row.id, reason }, "Work cancelled.")}>Cancel</button></td> : null}</tr>)}
      </tbody></table> : <Empty text="No held work." />}
    </Section>

    <Section title="Failures and retries" count={dead.length + retrying.length} hint="Retries back off from 30 seconds, doubling each time. Work that fails permanently or runs out of attempts is dead-lettered here.">
      {data.failures.length ? <table className="pipeline-table"><thead><tr><th>Subject</th><th>State</th><th>Problem</th><th>Attempts</th><th>Next attempt</th>{canOperate ? <th><span className="sr-only">Actions</span></th> : null}</tr></thead><tbody>
        {data.failures.map((row) => <tr key={row.id} className={row.state === "DEAD" ? "pipeline-dead" : ""}><td>{subject(row)}</td><td>{row.state === "DEAD" ? "Failed" : "Retrying"}</td><td><code>{row.lastErrorCode}</code><small>{row.lastError}</small></td><td>{row.attemptCount} of {row.maxAttempts}</td><td>{row.state === "DEAD" ? "—" : when(row.availableAt)}</td>
          {canOperate ? <td className="pipeline-row-actions">{isAdmin && row.state === "DEAD" ? <button className="operator-button secondary" disabled={busy || !reasonOk} onClick={() => post({ action: "REQUEUE", workId: row.id, reason }, "Work requeued with fresh attempts.")}>Requeue</button> : null}{row.state !== "LEASED" ? <button className="operator-button secondary" disabled={busy || !reasonOk} onClick={() => post({ action: "CANCEL", workId: row.id, reason }, "Work cancelled.")}>Cancel</button> : null}</td> : null}</tr>)}
      </tbody></table> : <Empty text="No failures or retries." />}
      {canOperate && !reasonOk && (data.failures.length || data.held.length) ? <small className="pipeline-note">Enter a reason in the controls above to enable requeue and cancel.</small> : null}
    </Section>

    <Section title="In progress and queued" count={data.active.length + data.queued.length}>
      {data.active.length + data.queued.length ? <table className="pipeline-table"><thead><tr><th>Subject</th><th>Work</th><th>Status</th><th>Website</th><th>Depth</th></tr></thead><tbody>
        {data.active.map((row) => <tr key={row.id}><td>{subject(row)}</td><td>{PURPOSES[row.purpose] ?? row.purpose}</td><td>Running · lease until {when(row.leaseExpiresAt)}{row.checkpointAt ? ` · checkpoint ${when(row.checkpointAt)}` : ""}</td><td>{row.originKey ?? "—"}</td><td>—</td></tr>)}
        {data.queued.map((row) => <tr key={row.id}><td>{subject(row)}</td><td>{PURPOSES[row.purpose] ?? row.purpose}</td><td>Queued · priority {row.priority} · from {when(row.availableAt)}</td><td>{row.originKey ?? "—"}</td><td>{row.depth}</td></tr>)}
      </tbody></table> : <Empty text="Nothing queued or running." />}
    </Section>

    <Section title="Routed observations" count={data.observations.length} hint="Four separate decisions per subject: what it is, which products care, whether there is a commercial angle, and the next action. Commercial fit never authorises contact.">
      {data.observations.length ? <table className="pipeline-table pipeline-observations"><thead><tr><th>Subject</th><th>Identity</th><th>What it is</th><th>Products</th><th>Commercial</th><th>Next action</th></tr></thead><tbody>
        {data.observations.map((row) => <tr key={row.id}><td>{subject(row)}</td>
          <td><span className={`pipeline-tag identity-${String(row.identityState).toLowerCase()}`}>{IDENTITY[row.identityState] ?? row.identityState}</span></td>
          <td>{[row.entityDisposition?.kind, row.entityDisposition?.businessType].filter(Boolean).join(" · ").toLowerCase().replace(/_/g, " ")}<small>{row.entityDisposition?.authority === "NEXUS_CANONICAL" ? "Nexus canonical" : row.entityDisposition?.authority === "AIRE_PROPOSED" ? "AIRE proposal for Nexus" : "Unresolved"}</small></td>
          <td className="pipeline-products">{Object.entries(row.productDispositions ?? {}).filter(([, value]: [string, any]) => value?.disposition === "RELEVANT_CANDIDATE").map(([key]) => <span className="pipeline-tag product" key={key}>{PRODUCTS[key] ?? key}</span>)}{!Object.values(row.productDispositions ?? {}).some((value: any) => value?.disposition === "RELEVANT_CANDIDATE") ? <small>None</small> : null}</td>
          <td>{String(row.commercialDisposition?.fit ?? "").toLowerCase().replace(/_/g, " ")}<small>{(row.commercialDisposition?.productLenses ?? []).join(", ").toLowerCase().replace(/_/g, " ")}</small></td>
          <td><b className={`pipeline-next next-${String(row.nextAction).toLowerCase()}`}>{NEXT_ACTIONS[row.nextAction] ?? row.nextAction}</b><small>{row.nextActionReason}</small></td></tr>)}
      </tbody></table> : <Empty text="No observations routed yet." />}
    </Section>

    <Section title="Expansion budgets" count={data.budgets.length} hint="Graph expansion from each root is bounded by depth, follow-up count, requests, pages and bytes. Reaching a limit stops expansion; it is not a failure.">
      {data.budgets.length ? <div className="pipeline-budgets">{data.budgets.map((row) => <article key={row.id} className={`pipeline-budget ${String(row.state).toLowerCase()}`}>
        <header><strong>{row.rootSubjectKey}</strong><span>{row.state === "OPEN" ? "Open" : row.state === "EXHAUSTED" ? "Limit reached" : "Stopped"} · depth ≤ {row.maxDepth} · {row.marketScope}</span></header>
        <Meter label="Follow-ups" used={row.spawned} max={row.maxSpawned} />
        <Meter label="Requests" used={row.requestsUsed + row.requestsReserved} max={row.maxRequests} />
        <Meter label="Pages" used={row.pagesUsed} max={row.maxPages} />
        <small>Cost: ${(row.costUsedMicroUsd / 1_000_000).toFixed(2)} of ${(row.costCeilingMicroUsd / 1_000_000).toFixed(2)} ceiling{row.stopReason ? ` · ${row.stopReason.toLowerCase().replace(/_/g, " ")}` : ""}</small>
      </article>)}</div> : <Empty text="No expansion has started." />}
    </Section>

    <Section title="Completed and stopped" count={data.completed.length}>
      {data.completed.length ? <table className="pipeline-table"><thead><tr><th>Subject</th><th>Outcome</th><th>Evidence</th><th>Usage</th><th>When</th></tr></thead><tbody>
        {data.completed.map((row) => <tr key={row.id}><td>{subject(row)}</td>
          <td>{row.state === "SUCCEEDED" ? "Evidence gathered" : row.state === "NO_FURTHER_ACTION" ? "Nothing further" : row.state === "STOPPED" ? (STOP_REASONS[row.stopReason] ?? "Stopped") : "Cancelled"}{row.depth ? <small>Follow-up at depth {row.depth}</small> : null}</td>
          <td>{row.resultSummary ? <small>{row.resultSummary.replayed ? "Reused stored evidence · " : ""}{row.resultSummary.identityFacts ?? 0} facts · {row.resultSummary.eventCandidates ?? 0} events{row.resultSummary.expansion ? ` · ${row.resultSummary.expansion.spawned} follow-ups queued, ${row.resultSummary.expansion.evaluated - row.resultSummary.expansion.routed} links rejected` : ""}</small> : "—"}</td>
          <td><small>{row.usage?.requests ?? 0} requests · {row.usage?.pages ?? 0} pages · $0.00</small></td><td>{when(row.completedAt)}</td></tr>)}
      </tbody></table> : <Empty text="Nothing completed yet." />}
    </Section>

    <Section title="Recent activity" count={data.events.length}>
      {data.events.length ? <ol className="pipeline-events">{data.events.map((row) => <li key={row.id}><time>{when(row.createdAt)}</time><span>{String(row.event).toLowerCase().replace(/_/g, " ")}</span>{row.toState ? <small>{row.fromState ? `${row.fromState} → ` : ""}{row.toState}</small> : null}<small>{row.actor === "member" ? "team member" : row.actor}</small>{row.detail?.reason ? <small>“{row.detail.reason}”</small> : null}</li>)}</ol> : <Empty text="No activity yet." />}
    </Section>
  </div>;
}
