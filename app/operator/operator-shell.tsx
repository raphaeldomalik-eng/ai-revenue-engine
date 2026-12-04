"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";

const items = [
  ["/operator", "Overview"],
  ["/operator/catalogue", "Catalogue"],
  ["/operator/incoming-leads", "Incoming leads"],
  ["/operator/pipeline", "Pipeline"],
  ["/operator/discovery", "Discovery"],
  ["/operator/prospects", "Prospects"],
  ["/operator/outreach", "Communications"],
  ["/operator/runs", "Runs"],
  ["/operator/review", "Needs Review"],
  ["/operator/historical", "Historical"],
] as const;

export function OperatorShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const [state, setState] = useState<"checking" | "ready" | "denied">("checking");
  const [preview,setPreview]=useState(false);
  useEffect(() => {
    fetch("/api/operator?view=meta").then(async response => {setState(response.ok ? "ready" : "denied");if(response.ok) setPreview(Boolean((await response.json()).preview));}).catch(() => setState("denied"));
  }, []);
  if (state === "checking") return <main className="operator-auth-state"><span className="operator-kicker">AI REVENUE ENGINE · OPERATOR</span><p>Loading the AI Sales Team workspace…</p></main>;
  if (state === "denied") return <main className="operator-auth-state"><span className="operator-kicker">AI REVENUE ENGINE · OPERATOR</span><h1>Internal access required</h1><p>Sign in with an approved Revenue Engine account to inspect runs and prospect evidence.</p><Link className="operator-button" href="/">Return to sign in</Link></main>;
  return <div className="operator-app">
    <aside className="operator-sidebar">
      <Link href="/operator" className="operator-brand"><span className="brand-mark">RE</span><span><strong>AI Revenue Engine</strong><small>Operator workspace</small></span></Link>
      <nav aria-label="Primary navigation" className="operator-nav">{items.filter(([href])=>!preview||href==='/operator/catalogue'||href==='/operator/incoming-leads'||href==='/operator/pipeline'||href==='/operator/discovery').map(([item, label]) => {
        // The isolated preview carries only the music industry part of the catalogue.
        const href = preview && item === "/operator/catalogue" ? "/operator/catalogue/industry" : item;
        const active = item === "/operator" ? pathname === item : pathname.startsWith(item);
        return <Link className={active ? "operator-nav-link active" : "operator-nav-link"} href={href} key={href} aria-current={active ? "page" : undefined}><span className="nav-marker" />{label}</Link>;
      })}</nav>
      <div className="operator-sidebar-note"><span className="operator-label">SUPERVISED PILOT</span><p>Review evidence and decide the next action.</p></div>
    </aside>
    <main className="operator-main">{preview?<p className="incoming-read-only"><strong>Synthetic preview</strong> — fictional records only. No messages, paid providers or live changes. <a href="/lead-preview">Switch demo role</a></p>:null}{children}</main>
  </div>;
}
