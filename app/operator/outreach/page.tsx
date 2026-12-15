import { OutreachComposerView } from "../../outreach-composer-view";
import { ManualInboundDraft } from "./manual-inbound-draft";

export default async function OutreachPage({ searchParams }: { searchParams: Promise<{ leadId?: string }> }) {
  const { leadId } = await searchParams;
  return leadId ? <ManualInboundDraft leadId={leadId} /> : <OutreachComposerView />;
}
