"use client";

import { useCallback, useEffect, useState } from "react";

type Draft = {
  id: string;
  evidence_snapshot: { id: string; claim: string; occurredAt: string }[];
  ai_outreach_draft_versions: {
    id: string; revision_number: number; subject: string; body_plain_text: string;
    ai_outreach_draft_reviews: { action: string; note: string; created_at: string }[];
  }[];
};

export function ManualInboundDraft({ leadId }: { leadId: string }) {
  const endpoint = "/api/ai-sales/outreach-composer/manual?leadId=" + encodeURIComponent(leadId);
  const [state, setState] = useState<{ draft: Draft | null; canWrite: boolean } | null>(null);
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [note, setNote] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const load = useCallback(async () => {
    const response = await fetch(endpoint, { cache: "no-store" });
    const result = await response.json();
    if (!response.ok) throw new Error(result.message);
    setState(result);
  }, [endpoint]);
  useEffect(() => { void load().catch((error) => setMessage(error.message)); }, [load]);
  async function save(payload: object) {
    setBusy(true);
    try {
      const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message);
      await load();
      setNote("");
      setEditing(false);
      setMessage("Saved.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Save failed.");
    } finally {
      setBusy(false);
    }
  }
  const version = state?.draft?.ai_outreach_draft_versions[0];
  return <section className="incoming-detail-card">
    <h1>Manual inbound draft</h1>
    <p>Draft for internal review.</p>
    {!state && !message && <p>Loading draft…</p>}
    {state?.canWrite && (!version || editing) && <form onSubmit={(event) => {
      event.preventDefault();
      void save({ action: version ? "edit" : "create", versionId: version?.id, subject, body });
    }}>
      <label>Subject<input value={subject} maxLength={45} required onChange={(event) => setSubject(event.target.value)} /></label>
      <label>Body<textarea value={body} maxLength={4000} rows={8} required onChange={(event) => setBody(event.target.value)} /></label>
      <button type="submit" disabled={busy}>{version ? "Save revision" : "Save draft for review"}</button>
      {editing && <button type="button" onClick={() => setEditing(false)} disabled={busy}>Cancel edit</button>}
    </form>}
    {state && !state.canWrite && <p>Read-only access. The assigned operator manages the draft.</p>}
    {version && <>
      <h2>{version.subject}</h2><pre className="email-body-preview">{version.body_plain_text}</pre>
      <h3>Source evidence</h3>
      {state?.draft?.evidence_snapshot.map((source) => <p key={source.id}>{source.claim} · {new Date(source.occurredAt).toLocaleDateString()}</p>)}
      {state?.draft?.ai_outreach_draft_versions.flatMap((saved) =>
        saved.ai_outreach_draft_reviews.map((review, index) =>
          <p key={saved.id + review.created_at + index}>Version {saved.revision_number + 1} · {review.action === "REJECT" ? "Rejected" : "Feedback"} · {review.note}</p>
        )
      )}
      {state?.canWrite && !editing && <>
        <button type="button" disabled={busy} onClick={() => {
          setSubject(version.subject);
          setBody(version.body_plain_text);
          setEditing(true);
        }}>Edit draft</button>
        <label>Reviewer note<textarea value={note} maxLength={1000} onChange={(event) => setNote(event.target.value)} /></label>
        <button type="button" disabled={busy || !note.trim()} onClick={() => void save({ action: "RATE", versionId: version.id, note })}>Save feedback</button>
        <button type="button" disabled={busy || !note.trim()} onClick={() => void save({ action: "REJECT", versionId: version.id, note })}>Reject draft</button>
      </>}
    </>}
    {message && <p role="status">{message}</p>}
  </section>;
}
