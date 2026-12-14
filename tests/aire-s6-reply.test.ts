import test from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { processDueOutreachMessages, sendApprovedOutreachMessage } from "../src/outreach/service.ts";

// V3 §§15–16, S6. Real Supabase query parsing, isolated network and write trap.
const cases = [
  ["suppressed", () => Response.json([{ id: "stop" }]), "OUTREACH_STOPPED_SUPPRESSED"],
  ["database error", () => Response.json({ message: "denied" }, { status: 403 }), "OUTREACH_SUPPRESSION_CHECK_FAILED"],
  ["no content", () => new Response(null, { status: 204 }), "OUTREACH_SUPPRESSION_CHECK_FAILED"],
  ["null", () => Response.json(null), "OUTREACH_SUPPRESSION_CHECK_FAILED"],
  ["malformed", () => Response.json({}), "OUTREACH_SUPPRESSION_CHECK_FAILED"],
  ["partial", () => Response.json([], { status: 206 }), "OUTREACH_SUPPRESSION_CHECK_FAILED"],
  ["timeout", () => { throw new DOMException("timeout", "AbortError"); }, "OUTREACH_SUPPRESSION_CHECK_FAILED"],
  ["confirmed clear", () => Response.json([]), "FIXTURE_CLAIM_INTERCEPTED"],
] as const;

for (const mode of ["manual", "scheduler"] as const) {
  for (const [reason, lookup, expected] of cases) {
    test(`S6 ${mode} suppression lookup — ${reason}`, async () => {
      const writes: string[] = [];
      const lookups: URL[] = [];
      const client = createClient("https://fixture.invalid", "fixture", {
        auth: { persistSession: false, autoRefreshToken: false },
        global: { fetch: async (input, init) => {
          const url = new URL(String(input));
          const table = url.pathname.split("/").pop();
          if (init?.method !== "GET") {
            writes.push(String(table));
            return Response.json({ message: "FIXTURE_CLAIM_INTERCEPTED" }, { status: 409 });
          }
          if (table === "outreach_suppressions") { lookups.push(url); return lookup(); }
          if (table === "ai_prospect_candidates") return Response.json([]);
          if (table === "outreach_sequences") return Response.json({ status: "ACTIVE" });
          if (table === "accounts") return Response.json({ metadata: { outreachEligibility: "ELIGIBLE",
            prospectIntelligence: { salesMotion: "DIRECT", outreachEligibility: "ELIGIBLE",
              nextBestCommercialAction: { type: "PRODUCT_EXPLORATION", resourceOffer: {}, productDestinationUrl: "https://example.invalid/" } } } });
          assert.equal(table, "outreach_messages");
          return Response.json([{ id: "next", sequence_id: "seq", account_id: "account", contact_id: "contact",
            recipient_email: "test@example.invalid", status: mode === "manual" ? "APPROVED" : "SCHEDULED" }]);
        } },
      });
      if (mode === "manual") {
        await assert.rejects(sendApprovedOutreachMessage(client, "next", "operator"), { message: expected });
      } else {
        const result = await processDueOutreachMessages(client);
        assert.deepEqual(result, [{ id: "next", sent: false,
          error: reason === "confirmed clear" ? "send failed" : expected }]);
      }
      assert.equal(lookups.length, 1);
      assert.equal(lookups[0].searchParams.get("account_id"), "eq.account");
      assert.equal(lookups[0].searchParams.get("active"), "eq.true");
      assert.equal(lookups[0].searchParams.get("or"), "(contact_id.is.null,contact_id.eq.contact)");
      assert.deepEqual(writes, reason === "confirmed clear" ? ["outreach_messages"] : []);
    });
  }
}
