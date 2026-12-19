import { createClient } from "@supabase/supabase-js";
import { receiveResponse } from "../../../../../src/outreach/responses";

export async function POST(request: Request) {
  return receiveResponse(request, {
    enabled: process.env.AIRE_RESPONSE_INGEST_ENABLED,
    mailbox: process.env.AIRE_MAILBOX_PRODUCER_VERIFIED === "true" ? process.env.AIRE_RESPONSE_MAILBOX_SECRET : undefined,
    sendgrid: process.env.AIRE_SENDGRID_EVENT_PUBLIC_KEY,
  }, async p => {
    const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    if (!url || !key) throw new Error("RECEIVER_UNAVAILABLE");
    const client = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data, error } = await client.rpc("record_outreach_response", { p });
    if (error || typeof data !== "string") throw new Error("RECEIPT_NOT_CONFIRMED");
    return data;
  });
}
