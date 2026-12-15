"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { asArray, dispositionReason, formatDate, identityResolution, operatorNextAction, operatorSourceUrl, organisationName, prospectType, resolutionLabel, resultDataQualityWarnings, statusLabel, territoryLabel, type OperatorCandidate, type OperatorPayload } from "../../src/operator-ui/logic";
import { isLikelyTicketingOrganisation } from "../../src/incoming-leads/workspace";
import { OrganisationContactResearchPanel } from "../organisation-contact-research-panel";

type InventoryPayload = OperatorPayload & { inventoryCounts?: Record<string, number>; total?: number; page?: number; pageCount?: number };
type IdentityStatus = "UNRESOLVED" | "RESOLVED" | "CONFLICTING_EVIDENCE" | "NOT_APPLICABLE";
type IdentityMode = "SUGGESTED" | "EXISTING" | "NEW" | "UNRESOLVED" | "NOT_APPLICABLE";
type ReviewOutcome = "" | "QUALIFY" | "REJECT" | "BLOCK" | "DUPLICATE";
type OrganisationOption = { id: string; name: string; website?: string | null; territory_code?: string | null; source_refs?: unknown };
type ReviewDraft = { identityMode: IdentityMode; resolutionStatus: IdentityStatus; canonicalOrganisationId: string; relationshipType: string; evidenceRefs: string[]; operatorNote: string; newOrganisationName: string; newOrganisationWebsite: string; nextAction: string; outcome: ReviewOutcome; reasonCode: string; otherExplanation: string; reviewNote: string };

const VIEWS = [["NEEDS_REVIEW", "Needs review"], ["ACTIVE","Active"], ["QUALIFIED", "Qualified"], ["CONTACTABLE", "Contactable"], ["REJECTED", "Rejected"], ["BLOCKED", "Blocked"], ["DUPLICATES", "Duplicates"], ["HISTORICAL", "Historical / calibration"], ["ALL", "All prospects"]] as const;
const STATUS_OPTIONS = [["ALL", "All statuses"], ["REVIEW_REQUIRED", "Needs review"], ["QUALIFIED", "Qualified"], ["REJECTED", "Rejected"], ["BLOCKED", "Blocked"], ["DUPLICATE", "Duplicate"]] as const;
const QUALITY_OPTIONS = [["ALL", "All quality"], ["READY", "Ready"], ["NEEDS_EVIDENCE", "Needs evidence"], ["MISSING_SOURCE", "Missing source"], ["UNRESOLVED", "Unresolved"]] as const;
const REASON_OPTIONS = [["NOT_RELEVANT", "Not relevant"], ["WRONG_IDENTITY", "Wrong identity"], ["DUPLICATE", "Duplicate"], ["COMPETITOR_PROVIDER", "Competitor or provider"], ["NO_EVENT_ACTIVITY", "No event activity"], ["CONTACT_NOT_USEFUL", "Contact is not useful"], ["TOO_LARGE", "Too large"], ["OTHER", "Other"]] as const;
const RELATIONSHIP_OPTIONS = [["ORGANISES", "Organises"], ["OPERATES", "Operates"], ["PROMOTES", "Promotes"], ["OWNS", "Owns"], ["NOT_APPLICABLE", "Not applicable"]] as const;
const TICKETING_BLOCK_REASON = 'Organisation name contains "ticket"; treated as likely ticketing company.';

function Badge({ children, tone = "neutral" }: { children: ReactNode; tone?: string }) { return <span className={`operator-badge ${tone}`}>{children}</span>; }
function cleanText(value: string) { return value.replace(/\s+/g, " ").trim(); }
function identity(item: OperatorCandidate) { const primary = cleanText(organisationName(item)); const candidate = cleanText(item.candidate_name || ""); return { primary, secondary: candidate && candidate.toLocaleLowerCase() !== primary.toLocaleLowerCase() ? candidate : null }; }
function qualityLabel(item: OperatorCandidate) { const warnings = resultDataQualityWarnings(item); return warnings.length ? `${warnings.length} issue${warnings.length === 1 ? "" : "s"}` : "Ready"; }
function isFiltered(search: string, status: string, lane: string, run: string, quality: string) { return Boolean(search || status !== "ALL" || lane !== "ALL" || run !== "ALL" || quality !== "ALL"); }
function sourceReferences(item: OperatorCandidate) { return [...new Set([...asArray<string>(item.source_urls), ...asArray<Record<string, unknown>>(item.facts).map((fact) => fact.sourceUrl)].map(operatorSourceUrl).filter((value): value is string => Boolean(value)))].slice(0, 12); }
function recordedNext(item:OperatorCandidate){
  const action=(item.prospect_intelligence as {recommendedNextAction?:unknown}|null)?.recommendedNextAction;
  return typeof action==="string" && action.trim()?action:operatorNextAction(item);
}
function initialDraft(item: OperatorCandidate): ReviewDraft {
  const resolution = identityResolution(item);
  const refs = asArray<string>(resolution?.evidence_refs).map(operatorSourceUrl).filter((value): value is string => Boolean(value));
  const suggested = item.canonical_prospect_organisation?.name || item.organiser_name || "";
  const mode: IdentityMode = resolution?.canonical_organisation_id ? "EXISTING" : resolution?.resolution_status === "NOT_APPLICABLE" ? "NOT_APPLICABLE" : resolution?.resolution_status === "RESOLVED" ? "NEW" : "UNRESOLVED";
  const likelyTicketing = [item.candidate_name, item.organiser_name, item.account?.name, item.canonical_prospect_organisation?.name].some((value) => isLikelyTicketingOrganisation(value));
  return { identityMode: mode, resolutionStatus: resolution?.resolution_status ?? "UNRESOLVED", canonicalOrganisationId: resolution?.canonical_organisation_id ?? "", relationshipType: resolution?.relationship_type || (item.origin === "EVENT_FIRST" ? "ORGANISES" : "NOT_APPLICABLE"), evidenceRefs: refs.length ? refs : sourceReferences(item), operatorNote: resolution?.operator_note ?? "", newOrganisationName: suggested, newOrganisationWebsite: operatorSourceUrl(item.website) ?? "", nextAction: recordedNext(item), outcome: "", reasonCode: likelyTicketing ? "COMPETITOR_PROVIDER" : "NOT_RELEVANT", otherExplanation: "", reviewNote: likelyTicketing ? TICKETING_BLOCK_REASON : "" };
}

type ReviewHistoryData={
  partial:boolean;
  history:{id:string;decision:string;previous_status:string;reason_code:string;note:string;reviewer_id:string;created_at:string}[];
  identity:{id:string;resolution_status:string;relationship_type:string;actor_id:string;created_at:string;evidence_refs:string[];idempotency_key:string}[];
};
function ReviewHistory({item}:{item:OperatorCandidate}){
  const [result,setResult]=useState<ReviewHistoryData|null>(null);
  const [error,setError]=useState("");
  useEffect(()=>{
    const controller=new AbortController();
    fetch("/api/operator?view=review-history&candidateId="+encodeURIComponent(item.id),{signal:controller.signal,cache:"no-store"})
      .then(async response=>{
        if(!response.ok)throw Error(response.status===403?"Access denied.":"History unavailable.");
        setResult(await response.json());
      }).catch(e=>{if(!controller.signal.aborted)setError(e.message);});
    return ()=>controller.abort();
  },[item.id]);
  return <section className="drawer-section" style={{overflowWrap:"anywhere"}}>
    <h3>Current disposition · {statusLabel(item.status)}</h3>
    <p>First seen {item.first_seen_at?formatDate(item.first_seen_at):"Not recorded"}</p>
    <h3>Unresolved evidence</h3>
    {asArray<unknown>(item.unknowns).map((u,i)=><p key={i}>{typeof u==="string"?u: "Evidence needs review"}</p>)}
    {!asArray(item.unknowns).length && <p>None recorded</p>}
    <h3>Decision history</h3>
    {!result?<p role="status">{error||"Loading decisions…"}</p>:<>
      {result.partial && <p role="status">Partial history · latest 50 entries per category</p>}
      {!result.history.length && <p>No decisions recorded</p>}
      {result.history.map(row=><p key={row.id}>{formatDate(row.created_at)} · {row.reviewer_id} · {row.previous_status} → {row.decision} · {row.reason_code} {row.note}</p>)}
      <details><summary>Identity decisions ({result.identity.length})</summary>
        {result.identity.map(row=><article key={row.id}><p>{formatDate(row.created_at)} · {row.actor_id} · {row.relationship_type} · {row.resolution_status}</p>
          {row.evidence_refs.map(operatorSourceUrl).map((url,i)=>url?<a key={i} href={url} target="_blank" rel="noreferrer">Source {i+1} ↗ </a>:null)}
          <small>Review reference · {row.idempotency_key}</small></article>)}
      </details>
    </>}
  </section>;
}

function Drawer({ item, access, busy, onClose, onSave, onBlock }: { item: OperatorCandidate; access: InventoryPayload["access"]; busy: boolean; onClose: () => void; onSave: (draft: ReviewDraft) => Promise<void>; onBlock: (candidateId: string, reasonCode: string, otherExplanation: string, note: string) => Promise<void> }) {
  const [draft, setDraft] = useState<ReviewDraft>(() => initialDraft(item));
  const [initial] = useState<ReviewDraft>(() => initialDraft(item));
  const [confirming, setConfirming] = useState<ReviewOutcome>("");
  const [fastBlockActive, setFastBlockActive] = useState(false);
  const [fastBlockReason, setFastBlockReason] = useState(() => initialDraft(item).reasonCode);
  const [fastBlockOtherExplanation, setFastBlockOtherExplanation] = useState("");
  const [fastBlockNote, setFastBlockNote] = useState(() => initialDraft(item).reviewNote);
  const [error, setError] = useState<string | null>(null);
  const [organisationSearch, setOrganisationSearch] = useState(item.organiser_name ?? "");
  const [organisationOptions, setOrganisationOptions] = useState<OrganisationOption[]>([]);
  const [organisationLoading, setOrganisationLoading] = useState(false);
  const itemIdentity = identity(item);
  const sourceUrls = sourceReferences(item);
  const facts = asArray<Record<string, unknown>>(item.facts).slice(0, 6);
  const websiteUrl = operatorSourceUrl(item.website);
  const canAct = access !== "VIEWER";
  const likelyTicketing = [item.candidate_name, item.organiser_name, item.account?.name, item.canonical_prospect_organisation?.name].some((value) => isLikelyTicketingOrganisation(value));
  const dirty = fastBlockActive || JSON.stringify(draft) !== JSON.stringify(initial);
  useEffect(()=>{
    if(!dirty && !busy)return;
    const warn=(e:BeforeUnloadEvent)=>{e.preventDefault();e.returnValue=true;};
    window.addEventListener("beforeunload",warn);
    return ()=>window.removeEventListener("beforeunload",warn);
  },[dirty,busy]);
  const update = <K extends keyof ReviewDraft>(key: K, value: ReviewDraft[K]) => {setConfirming("");setDraft((current) => ({ ...current, [key]: value }));};
  const attemptClose = () => { if (!busy && (!dirty || window.confirm("Discard the unsaved review for this prospect?"))) onClose(); };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") attemptClose(); };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });
  useEffect(() => {
    if (draft.identityMode !== "EXISTING") return;
    const controller = new AbortController();
    setOrganisationLoading(true);
    const query = new URLSearchParams({ view: "prospect-organisations", search: organisationSearch }).toString();
    fetch(`/api/operator?${query}`, { signal: controller.signal }).then((response) => response.ok ? response.json() as Promise<{ organisations?: OrganisationOption[] }> : Promise.reject(new Error("Organisation search failed"))).then((payload) => setOrganisationOptions(payload.organisations ?? [])).catch((reason: unknown) => { if (!(reason instanceof DOMException && reason.name === "AbortError")) setOrganisationOptions([]); }).finally(() => setOrganisationLoading(false));
    return () => controller.abort();
  }, [draft.identityMode, organisationSearch]);

  const selectMode = (mode: IdentityMode) => {
    setConfirming("");
    if (mode === "SUGGESTED") setDraft((current) => ({ ...current, identityMode: mode, resolutionStatus: "RESOLVED", canonicalOrganisationId: "", relationshipType: item.origin === "EVENT_FIRST" ? "ORGANISES" : "NOT_APPLICABLE", newOrganisationName: item.organiser_name || item.candidate_name, newOrganisationWebsite: operatorSourceUrl(item.website) || "" }));
    else if (mode === "NEW") setDraft((current) => ({ ...current, identityMode: mode, resolutionStatus: "RESOLVED", canonicalOrganisationId: "", relationshipType: item.origin === "EVENT_FIRST" ? "ORGANISES" : "NOT_APPLICABLE" }));
    else if (mode === "EXISTING") setDraft((current) => ({ ...current, identityMode: mode, resolutionStatus: "RESOLVED", relationshipType: item.origin === "EVENT_FIRST" ? "ORGANISES" : "NOT_APPLICABLE", canonicalOrganisationId: current.canonicalOrganisationId }));
    else if (mode === "NOT_APPLICABLE") setDraft((current) => ({ ...current, identityMode: mode, resolutionStatus: "NOT_APPLICABLE", canonicalOrganisationId: "", relationshipType: "NOT_APPLICABLE", newOrganisationName: "", newOrganisationWebsite: "" }));
    else setDraft((current) => ({ ...current, identityMode: mode, resolutionStatus: mode === "UNRESOLVED" ? "UNRESOLVED" : "CONFLICTING_EVIDENCE", canonicalOrganisationId: "", newOrganisationName: "", newOrganisationWebsite: "" }));
    setError(null);
  };
  const submit = async () => {
    setError(null);
    if(draft.outcome==="QUALIFY" && ["CONFLICTING_EVIDENCE","UNRESOLVED"].includes(draft.resolutionStatus))
      return setError("Resolve the required identity and check the supporting source before qualifying.");
    if (!draft.evidenceRefs.length && draft.outcome === "QUALIFY") return setError("Select at least one supporting source before qualifying this prospect.");
    if (draft.resolutionStatus === "RESOLVED" && !draft.canonicalOrganisationId && (draft.identityMode==="EXISTING" || !draft.newOrganisationName.trim())) return setError("Select an existing organisation or provide a name for the new canonical organisation.");
    if (["REJECT", "BLOCK", "DUPLICATE"].includes(draft.outcome) && draft.reasonCode === "OTHER" && draft.otherExplanation.trim().length < 3) return setError("Add a short explanation for Other before saving.");
    if (["REJECT", "BLOCK", "DUPLICATE"].includes(draft.outcome) && !confirming) return setConfirming(draft.outcome);
    setConfirming("");
    try { await onSave(draft); } catch (reason) { setError(reason instanceof Error ? reason.message : "The review could not be saved."); }
  };
  const submitFastBlock = async () => {
    setError(null);
    if (fastBlockReason === "OTHER" && fastBlockOtherExplanation.trim().length < 3) return setError("Add a short explanation for Other before saving.");
    if(JSON.stringify(draft)!==JSON.stringify(initial))return setError("Save or discard the other review changes before blocking.");
    if(!window.confirm("Block "+itemIdentity.primary+" from further review? Reason: "+fastBlockReason+" · "+fastBlockNote+" Only the block will be saved."))return;
    try { await onBlock(item.id, fastBlockReason, fastBlockOtherExplanation, fastBlockNote); } catch (reason) { setError(reason instanceof Error ? reason.message : "The block could not be saved."); }
  };
  const outcomeLabel = draft.outcome === "QUALIFY" ? "qualify" : draft.outcome === "REJECT" ? "reject" : draft.outcome === "BLOCK" ? "block" : "mark as a duplicate";
  return <div className="prospect-drawer-backdrop" role="presentation" onMouseDown={attemptClose}>
    <aside className="prospect-drawer inventory-drawer" role="dialog" aria-modal="true" aria-label={`Review ${itemIdentity.primary}`} onMouseDown={(event) => event.stopPropagation()}>
      <header className="prospect-drawer-header"><div><span className="operator-kicker">PROSPECT REVIEW · {prospectType(item).toUpperCase()}</span><h2>{itemIdentity.primary}</h2>{itemIdentity.secondary ? <p>{itemIdentity.secondary}</p> : null}<div className="inventory-badge-row"><Badge tone={item.status.toLowerCase()}>{statusLabel(item.status)}</Badge><Badge>{resolutionLabel(item)}</Badge></div></div><button type="button" className="inspector-close" aria-label="Close review" onClick={attemptClose}>×</button></header>
      <div className="drawer-progress"><span className="active">1 · Identity</span><span>2 · Relationships</span><span>3 · Evidence</span><span>4 · Decision</span></div>
      <OrganisationContactResearchPanel candidateId={item.id} canAct={canAct} />
      {canAct ? <section className="drawer-section drawer-review-section drawer-action-card"><span className="operator-kicker">FAST BLOCK</span><h3>{likelyTicketing ? "Likely ticketing company" : "Block this prospect"}</h3><p>{likelyTicketing ? "The organisation name contains ‘ticket’. Block it from active prospect review unless evidence says otherwise." : "Block a non-prospect without completing the identity review."}</p>{!fastBlockActive ? <button type="button" className="operator-button danger-button" onClick={() => { setFastBlockActive(true); setError(null); }}>{likelyTicketing ? "Block as ticketing company" : "Block prospect"}</button> : <><label className="inventory-note-label">Reason<select value={fastBlockReason} onChange={(event) => setFastBlockReason(event.target.value)}>{REASON_OPTIONS.map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label>{fastBlockReason === "OTHER" ? <label className="inventory-note-label">Other explanation<input value={fastBlockOtherExplanation} maxLength={500} onChange={(event) => setFastBlockOtherExplanation(event.target.value)} /></label> : null}<label className="inventory-note-label">Reason note<textarea value={fastBlockNote} maxLength={1000} onChange={(event) => setFastBlockNote(event.target.value)} placeholder="Why this prospect should be blocked." /></label><div className="drawer-actions"><button type="button" className="danger-button" disabled={busy || !fastBlockReason || (fastBlockReason === "OTHER" && fastBlockOtherExplanation.trim().length < 3) || !fastBlockNote.trim()} onClick={() => void submitFastBlock()}>{busy ? "Saving block…" : "Save block"}</button><button type="button" className="secondary-outcome" disabled={busy} onClick={() => setFastBlockActive(false)}>Cancel</button></div></>}</section> : null}
      <div className="drawer-section"><span className="operator-kicker">IDENTITY</span><p className="drawer-reason">{item.candidate_name || "Discovery signal not recorded"}</p><dl className="drawer-definition-list"><div><dt>Territory</dt><dd>{territoryLabel(item.territory_code)}</dd></div><div><dt>Website</dt><dd>{websiteUrl ? <a href={websiteUrl} target="_blank" rel="noreferrer">Open source ↗</a> : "Not recorded"}</dd></div><div><dt>Suggested organiser</dt><dd>{item.organiser_name || "Not recorded"}</dd></div><div><dt>Current resolution</dt><dd>{resolutionLabel(item)}</dd></div></dl>
        <div className="identity-choice-list"><label><input type="radio" name={`identity-${item.id}`} checked={draft.identityMode === "SUGGESTED"} onChange={() => selectMode("SUGGESTED")} /> Confirm suggested organiser <small>{item.organiser_name || "Use the discovered organisation signal"}</small></label><label><input type="radio" name={`identity-${item.id}`} checked={draft.identityMode === "EXISTING"} onChange={() => selectMode("EXISTING")} /> Search another canonical organisation</label><label><input type="radio" name={`identity-${item.id}`} checked={draft.identityMode === "NEW"} onChange={() => selectMode("NEW")} /> Create a canonical organisation from sourced evidence</label><label><input type="radio" name={`identity-${item.id}`} checked={draft.identityMode === "UNRESOLVED"} onChange={() => selectMode("UNRESOLVED")} /> Mark identity unresolved</label>{item.origin !== "EVENT_FIRST" ? <label><input type="radio" name={`identity-${item.id}`} checked={draft.identityMode === "NOT_APPLICABLE"} onChange={() => selectMode("NOT_APPLICABLE")} /> Mark relationship not applicable</label> : null}</div>
        {draft.identityMode === "EXISTING" ? <div className="identity-search"><label>Search canonical organisations<input value={organisationSearch} onChange={(event) => setOrganisationSearch(event.target.value)} placeholder="Organisation name" /></label>{organisationLoading ? <p className="drawer-muted">Searching saved prospect organisations…</p> : null}{organisationOptions.length ? <select aria-label="Canonical organisation" value={draft.canonicalOrganisationId} onChange={(event) => update("canonicalOrganisationId", event.target.value)}><option value="">Choose an organisation</option>{organisationOptions.map((option) => <option key={option.id} value={option.id}>{option.name}{option.website ? ` · ${option.website}` : ""}</option>)}</select> : <p className="drawer-muted">No saved canonical organisation matches yet. Choose Create new if the source supports one.</p>}</div> : null}
        {draft.identityMode === "SUGGESTED" || draft.identityMode === "NEW" ? <div className="identity-new-fields"><label>Canonical organisation name<input value={draft.newOrganisationName} maxLength={300} onChange={(event) => update("newOrganisationName", event.target.value)} /></label><label>Official website<input value={draft.newOrganisationWebsite} maxLength={500} onChange={(event) => update("newOrganisationWebsite", event.target.value)} placeholder="https://" /></label></div> : null}
        {draft.identityMode === "UNRESOLVED" ? <label className="inventory-note-label">Identity state<select value={draft.resolutionStatus} onChange={(event) => update("resolutionStatus", event.target.value as IdentityStatus)}><option value="UNRESOLVED">Unresolved</option><option value="CONFLICTING_EVIDENCE">Conflicting evidence</option></select></label> : null}
        <label className="inventory-note-label">Relationship<select value={draft.relationshipType} onChange={(event) => update("relationshipType", event.target.value)} disabled={draft.identityMode === "NOT_APPLICABLE"}>{RELATIONSHIP_OPTIONS.map(([value, label]) => <option value={value} key={value} disabled={value === "NOT_APPLICABLE" && item.origin === "EVENT_FIRST"}>{label}</option>)}</select></label><label className="inventory-note-label">Identity note<textarea value={draft.operatorNote} maxLength={1000} onChange={(event) => update("operatorNote", event.target.value)} placeholder="Explain the identity decision if useful." /></label>
      </div>
      <section className="drawer-section"><span className="operator-kicker">EVIDENCE</span>{facts.length ? facts.map((fact, index) => <article className="drawer-fact" key={`${String(fact.claim ?? "fact")}-${index}`}><p>{String(fact.claim ?? "Evidence recorded without a summary.")}</p>{operatorSourceUrl(fact.sourceUrl) ? <a href={operatorSourceUrl(fact.sourceUrl) ?? undefined} target="_blank" rel="noreferrer">View source ↗</a> : null}</article>) : <p className="drawer-muted">No structured evidence was recorded for this prospect.</p>}{sourceUrls.length ? <div className="identity-evidence-list"><strong>Sources supporting this review</strong>{sourceUrls.map((url) => <label key={url}><input type="checkbox" checked={draft.evidenceRefs.includes(url)} onChange={(event) => update("evidenceRefs", event.target.checked ? [...new Set([...draft.evidenceRefs, url])] : draft.evidenceRefs.filter((value) => value !== url))} /> <span>{url}</span></label>)}</div> : null}</section>
      <ReviewHistory item={item}/>
      <section className="drawer-section"><span className="operator-kicker">CONTEXT</span><dl className="drawer-definition-list"><div><dt>Reason / current signal</dt><dd>{cleanText(dispositionReason(item))}</dd></div><div><dt>Run appearances</dt><dd>{item.appearance_count ?? 1}</dd></div><div><dt>Last researched</dt><dd>{formatDate(item.last_seen_at ?? item.created_at)}</dd></div><div><dt>Next action</dt><dd><input className="drawer-inline-input" aria-label="Next accountable action" disabled={!canAct} value={draft.nextAction} maxLength={500} onChange={(event) => update("nextAction", event.target.value)} /></dd></div></dl><ul className="history-timeline">{(item.run_appearances ?? []).map((appearance) => <li key={appearance.id}><div><strong><a href={"/operator/runs/"+appearance.discovery_run_id}>Run evidence ↗</a></strong><p>{appearance.reason || "Not recorded"}</p></div><span>{formatDate(appearance.created_at)}</span></li>)}</ul></section>
      {canAct ? <section className="drawer-section drawer-review-section"><span className="operator-kicker">DECISION DRAFT</span><p className="drawer-muted">Qualification, rejection and duplicate decisions remain local until Save review. Blocking is available above as a one-step action.</p><div className="outcome-options" role="group" aria-label="Intended review outcome">{(["QUALIFY", "REJECT", "DUPLICATE"] as ReviewOutcome[]).map((outcome) => <button type="button" key={outcome} className={`${draft.outcome === outcome ? "selected " : ""}${outcome === "QUALIFY" ? "primary-outcome" : "secondary-outcome"}`} onClick={() => { update("outcome", outcome); setConfirming(""); }}>{outcome === "DUPLICATE" ? "Duplicate" : outcome[0] + outcome.slice(1).toLowerCase()}</button>)}</div>{draft.outcome && draft.outcome !== "QUALIFY" ? <label className="inventory-note-label">Reason<select value={draft.reasonCode} onChange={(event) => update("reasonCode", event.target.value)}>{REASON_OPTIONS.map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label> : null}{draft.outcome && draft.reasonCode === "OTHER" ? <label className="inventory-note-label">Other explanation<input value={draft.otherExplanation} maxLength={500} onChange={(event) => update("otherExplanation", event.target.value)} /></label> : null}<label className="inventory-note-label">Review note<textarea value={draft.reviewNote} maxLength={1000} onChange={(event) => update("reviewNote", event.target.value)} placeholder="Optional context for the next operator." /></label>{confirming ? <div className="review-confirmation" role="alert"><strong>Confirm {outcomeLabel}</strong><p>{itemIdentity.primary} will be {outcomeLabel}. Reason {draft.reasonCode} {draft.otherExplanation}. This updates its lifecycle and keeps the decision in the audit history.</p><button type="button" className="secondary-outcome" onClick={() => setConfirming("")}>Cancel</button><button type="button" className="danger-button" disabled={busy} onClick={() => void submit()}>Confirm and save</button></div> : null}{error ? <p className="inventory-notice" role="alert">{error}</p> : null}</section> : <p className="drawer-status">You can inspect this prospect, but an operator role is required to save a review.</p>}
      <footer className="inventory-drawer-footer"><span role="status">{busy?"Saving review…":dirty ? "Unsaved review changes" : "No unsaved changes"}</span>{canAct ? <button type="button" className="operator-button" disabled={busy || fastBlockActive || !dirty || Boolean(confirming)} onClick={() => void submit()}>{busy ? "Saving review…" : "Save review"}</button> : null}</footer>
    </aside>
  </div>;
}

export function ProspectInventoryView() {
  const params=typeof window==="undefined"?new URLSearchParams():new URLSearchParams(window.location.search);
  const initial=VIEWS.some(([key])=>key===params.get("saved"))?params.get("saved")!:"NEEDS_REVIEW";
  const [saved, setSaved] = useState(initial), [search, setSearch] = useState(params.get("search")??""), [status, setStatus] = useState(params.get("status")??"ALL"), [lane, setLane] = useState(params.get("lane")??"ALL"), [run, setRun] = useState(params.get("run")??"ALL"), [quality, setQuality] = useState(params.get("quality")??"ALL"), [page, setPage] = useState(Math.max(1,parseInt(params.get("page")??"1",10)||1)), [reloadKey, setReloadKey] = useState(0), [data, setData] = useState<InventoryPayload>({ access: "VIEWER", runs: [], candidates: [], latestRunId: null }), [selected, setSelected] = useState<OperatorCandidate | null>(null), [loading, setLoading] = useState(true), [busyAction, setBusyAction] = useState(false), [notice, setNotice] = useState<string | null>(null);
  const requestId = useRef(0), scrollY = useRef(0);
  const query = useMemo(() => new URLSearchParams({ view: "inventory", saved, search, status, lane, run, quality, page: String(page), pageSize: "25" }).toString(), [saved, search, status, lane, run, quality, page]);
  useEffect(() => { const url = new URL(window.location.href); saved === "NEEDS_REVIEW" ? url.searchParams.delete("saved") : url.searchParams.set("saved", saved); for(const [key,value] of new URLSearchParams(query)) {
    if(!["view","pageSize"].includes(key))url.searchParams.set(key,value);
  }
  window.history.replaceState(window.history.state, "", url); const controller = new AbortController(); const request = ++requestId.current; setLoading(true); fetch(`/api/operator?${query}`, { signal: controller.signal }).then(async (response) => { if (!response.ok) throw new Error("The prospect inventory could not be loaded."); return response.json() as Promise<InventoryPayload>; }).then((payload) => { if (request === requestId.current) {setData(payload);if(payload.page && payload.page!==page)setPage(payload.page);} }).catch((error: unknown) => { if (error instanceof DOMException && error.name === "AbortError") return; if (request === requestId.current) { setData({ access: "VIEWER", runs: [], candidates: [], latestRunId: null }); setNotice("The inventory could not be refreshed. Try again."); } }).finally(() => { if (request === requestId.current) { setLoading(false); requestAnimationFrame(() => window.scrollTo({ top: scrollY.current })); } }); return () => controller.abort(); }, [query, reloadKey, saved,page]);
  useEffect(() => {
    const prospectId = new URL(window.location.href).searchParams.get("prospect");
    if (!prospectId) return;
    const candidate = data.candidates.find((item) => item.id === prospectId);
    if (candidate) { setSelected(candidate); return; }
    // A qualified target can be outside the current saved view or page. Resolve
    // its existing detail endpoint instead of changing filters or creating data.
    const controller = new AbortController();
    fetch(`/api/operator?view=prospect-detail&candidateId=${encodeURIComponent(prospectId)}`, { signal: controller.signal })
      .then(async response => { if (!response.ok) throw Error("Prospect detail could not be loaded."); return response.json() as Promise<InventoryPayload>; })
      .then(payload => { const detail = payload.candidates.find(item => item.id === prospectId); if (detail) setSelected(detail); else setNotice("The requested prospect was not found."); })
      .catch(error => { if (error.name !== "AbortError") setNotice(error.message); });
    return () => controller.abort();
  }, [data.candidates]);
  const counts = data.inventoryCounts ?? {};
  const choose = (value: string) => { scrollY.current = window.scrollY; setSaved(value); setPage(1); };
  const clearFilters = () => { scrollY.current = window.scrollY; setSearch(""); setStatus("ALL"); setLane("ALL"); setRun("ALL"); setQuality("ALL"); setPage(1); };
  const pending=useRef<{key:string;body:string}|null>(null);
  const lock=useRef(false);
  const close=()=>{
    if(lock.current)return;
    const url=new URL(location.href);
    url.searchParams.delete("prospect");
    history.replaceState(history.state,"",url);
    setSelected(null);
  };
  const persist=async (input:Record<string,unknown>)=>{
    if(!selected || lock.current)return;
    if(!selected.updated_at)throw Error("Review version unavailable. Refresh this record.");
    lock.current=true;
    setBusyAction(true);
    setNotice(null);
    const receiptKey="aire-review:"+selected.id;
    const body=JSON.stringify(input);
    const finish=()=>{
      pending.current=null;
      sessionStorage.removeItem(receiptKey);
      scrollY.current=window.scrollY;
      lock.current=false;
      close();
      setNotice("Review saved. Decision history is available on reopening.");
      setReloadKey(current=>current+1);
    };
    try{
      const previous=sessionStorage.getItem(receiptKey);
      if(previous){
        const check=await fetch("/api/operator?"+new URLSearchParams({view:"review-history",candidateId:selected.id,key:previous}),{cache:"no-store"}).catch(()=>null);
        if(!check?.ok)throw Error("Previous result unknown. Check the connection before trying again.");
        const result=await check.json();
        if(result.saved){
          if(pending.current?.body===body)return finish();
          sessionStorage.removeItem(receiptKey);
          pending.current=null;
          throw Error("Earlier review saved. These changes were not submitted. Refresh before continuing.");
        }
        if(pending.current?.body!==body || pending.current?.key!==previous){
          if(previous.split("|")[1]===selected.updated_at && pending.current)
            throw Error("Previous result unknown. Restore the original draft to retry, or reopen to check the latest version.");
          sessionStorage.removeItem(receiptKey);
        }
      }
      const key=pending.current?.body===body?pending.current.key:"s9|"+selected.updated_at+"|"+crypto.randomUUID();
      pending.current={body,key};
      sessionStorage.setItem(receiptKey,key);
      const response=await fetch("/api/operator",{method:"POST",headers:{"content-type":"application/json"},
        body:JSON.stringify({...input,idempotencyKey:key})}).catch(()=>null);
      const result=await response?.json().catch(()=>null);
      if(response?.ok && result?.review?.actionKey===key)return finish();
      if(response && response.status>=400 && response.status<500 && result?.code){
        sessionStorage.removeItem(receiptKey);
        pending.current=null;
        if(response.status===403)throw Error("Operator access required.");
        if(response.status===409)throw Error("Review conflict. Close and refresh before deciding again.");
        throw Error(result.message||"Review rejected. Check the decision and evidence.");
      }
      throw Error("Save result unknown. Retry unchanged to check the receipt before resubmitting.");
    } finally {lock.current=false;setBusyAction(false);}
  };
  const saveReview=async(draft:ReviewDraft)=>{if(selected)await persist({ action: "SAVE_REVIEW", candidateId: selected.id, resolutionStatus: draft.resolutionStatus, canonicalOrganisationId: draft.canonicalOrganisationId || null, relationshipType: draft.relationshipType, evidenceRefs: draft.evidenceRefs, operatorNote: draft.operatorNote, newOrganisation: draft.identityMode === "SUGGESTED" || draft.identityMode === "NEW" ? { name: draft.newOrganisationName.trim(), website: draft.newOrganisationWebsite.trim() || null, sourceRefs: draft.evidenceRefs } : null, nextAction: draft.nextAction, outcome: draft.outcome || null, reasonCode: draft.outcome && draft.outcome !== "QUALIFY" ? draft.reasonCode : null, otherExplanation: draft.outcome && draft.outcome !== "QUALIFY" && draft.reasonCode === "OTHER" ? draft.otherExplanation : null, reviewNote: draft.reviewNote });};
  const saveBlock=async(candidateId:string,reasonCode:string,otherExplanation:string,note:string)=>{
    await persist({action: "BLOCK",candidateId,reasonCode,otherExplanation:reasonCode==="OTHER"?otherExplanation:null,note});
  };
  const filtersActive=isFiltered(search,status,lane,run,quality);
  const summaryCards=VIEWS.filter(([key])=>["ALL","NEEDS_REVIEW","ACTIVE","QUALIFIED","CONTACTABLE","BLOCKED"].includes(key));
  return <><header className="operator-page-header compact inventory-header"><div><span className="operator-kicker">AI SALES TEAM · PROSPECT INVENTORY</span><h1>Prospect Inventory</h1><p>Review and manage unique outbound prospects across every research run.</p></div></header><div className="operator-stats inventory-counts" aria-label="Prospect inventory counts">{summaryCards.map(([key,label]) => <button key={`${key}-${label}`} type="button" className={saved === key ? "operator-stat is-active" : "operator-stat"} onClick={() => choose(key)}><span>{label}</span><strong>{loading?"…":counts[key]??"—"}</strong></button>)}</div><div className="inventory-context"><strong>{loading?"…":counts.ALL??"—"} unique prospects matching filters</strong><span>{loading?"…":data.total??"—"} in this view</span><span>Active includes discovered, resolved and researched prospects. Contactable can overlap other views.</span></div><div className="prospect-queue-tabs" role="tablist" aria-label="Saved views">{VIEWS.map(([key, label]) => <button key={key} type="button" role="tab" aria-selected={saved === key} className={saved === key ? "active" : undefined} onClick={() => choose(key)}>{label}<span>{loading?"…":counts[key]??"—"}</span></button>)}</div><div className="inventory-filter-panel"><label className="prospect-search">Search<input aria-label="Search prospects" value={search} onChange={(event) => { setSearch(event.target.value); setPage(1); }} placeholder="Name, organisation or domain" /></label><label>Status<select value={status} onChange={(event) => { setStatus(event.target.value); setPage(1); }}>{STATUS_OPTIONS.map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label><label>Lane<select value={lane} onChange={(event) => { setLane(event.target.value); setPage(1); }}><option value="ALL">All lanes</option>{["EVENT_FIRST", "ORGANISATION_FIRST", "PERSON_FIRST", "VENUE_FIRST"].map((value) => <option key={value} value={value}>{prospectType({ origin: value } as OperatorCandidate)}</option>)}</select></label><label>Run<select value={run} onChange={(event) => { setRun(event.target.value); setPage(1); }}><option value="ALL">All runs</option>{run!=="ALL"&&!data.runs.some(r=>r.id===run)&&<option value={run}>Selected run · {run.slice(0,8)}</option>}{data.runs.map((item) => <option key={item.id} value={item.id}>{formatDate(item.created_at)} · {territoryLabel(item.territory_code)}</option>)}</select></label><label>Quality<select value={quality} onChange={(event) => { setQuality(event.target.value); setPage(1); }}>{QUALITY_OPTIONS.map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label><button type="button" className="clear-filter-button" disabled={!filtersActive} onClick={clearFilters}>Clear filters</button></div>{filtersActive ? <div className="prospect-filter-chips" aria-label="Active filters"><span>Filtered results</span></div> : null}{notice ? <p className="inventory-notice" role="status">{notice}</p> : null}{loading ? <div className="operator-empty"><p>Loading canonical prospects…</p></div> : data.candidates.length ? <><div className="collection-table-wrap prospect-queue-table inventory-table"><table className="collection-table"><caption>Canonical prospect inventory</caption><thead><tr><th>Prospect</th><th>Lane</th><th>Lifecycle</th><th>Identity / next action</th><th>Runs</th><th>Last researched</th><th>Quality</th><th className="inventory-action-column">Action</th></tr></thead><tbody>{data.candidates.map((item) => { const itemIdentity = identity(item); return <tr key={item.id} className={selected?.id === item.id ? "is-selected" : undefined}><td><strong>{itemIdentity.primary}</strong>{itemIdentity.secondary ? <span>{itemIdentity.secondary}</span> : null}</td><td>{prospectType(item)}</td><td><Badge tone={item.status.toLowerCase()}>{statusLabel(item.status)}</Badge></td><td className="decision-cell"><strong className="inventory-reason">{resolutionLabel(item)}</strong><small><b>Next:</b> {recordedNext(item)}</small></td><td>{item.appearance_count ?? 1}</td><td>{formatDate(item.last_seen_at ?? item.created_at)}</td><td><Badge tone={resultDataQualityWarnings(item).length ? "review_required" : "verified"}>{qualityLabel(item)}</Badge></td><td className="inventory-action-column"><button type="button" className="queue-action" onClick={() => setSelected(item)}>Review</button></td></tr>; })}</tbody></table></div><div className="inventory-cards">{data.candidates.map((item) => { const itemIdentity = identity(item); return <article key={item.id} className="inventory-card"><div><Badge tone={item.status.toLowerCase()}>{statusLabel(item.status)}</Badge><h2>{itemIdentity.primary}</h2>{itemIdentity.secondary ? <p>{itemIdentity.secondary}</p> : null}</div><p className="inventory-card-reason">{resolutionLabel(item)} · {cleanText(dispositionReason(item))}</p><dl><div><dt>Lane</dt><dd>{prospectType(item)}</dd></div><div><dt>Runs</dt><dd>{item.appearance_count ?? 1}</dd></div><div><dt>Quality</dt><dd>{qualityLabel(item)}</dd></div></dl><button type="button" className="operator-button secondary" onClick={() => setSelected(item)}>Review</button></article>; })}</div></> : <div className="operator-empty"><h2>No prospects match this view</h2><p>Change or clear a filter to see other persisted prospects. No records were changed.</p></div>}<div className="pagination inventory-pagination"><button type="button" disabled={(data.page ?? 1) <= 1 || loading} onClick={() => { scrollY.current = window.scrollY; setPage((data.page ?? 1) - 1); }}>Previous</button><span>Page {data.page ?? 1} of {data.pageCount ?? 1}</span><button type="button" disabled={(data.page ?? 1) >= (data.pageCount ?? 1) || loading} onClick={() => { scrollY.current = window.scrollY; setPage((data.page ?? 1) + 1); }}>Next</button></div>{selected ? <Drawer item={selected} access={data.access} busy={busyAction} key={selected.id} onClose={()=>{close();setReloadKey(n=>n+1);}} onSave={saveReview} onBlock={saveBlock} /> : null}</>;
}
