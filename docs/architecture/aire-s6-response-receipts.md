# AIRE S6 response receipts

[Adopted outcome](https://github.com/raphaeldomalik-eng/ai-revenue-engine/blob/docs/aire-master-prd-v3/docs/PRD/v3/H-outcomes.md) · V3 §§15–16, V3-09, PL-16–18 and OW-07. Don retains commercial ownership. AIRE owns the local sequence, activity, review and execution decision. Approval alone never triggers a send. No automatic opportunity, contact, canonical edit or outreach is authorised.

## Boundary

This is an isolated acceptance candidate following #167. Keep the receiver and outreach disabled. No database change has been applied to a shared environment. Existing sales preparation explicitly tags new sequences. Legacy null purposes stay unknown and cannot be claimed until reviewed. Existing global stops retain precedence. A response can cancel pending work but cannot recall a provider request already in flight.

The response POST under /api/ai-sales/outreach/responses accepts normalised envelopes from trusted adapters only. It does not authenticate raw SendGrid callbacks or read a mailbox. An authorised producer must verify original provenance, preserve event identity across retries and bind the envelope to the persisted message, account, thread, contact, purpose and provider reference. Use separate receiving secrets for mailbox and delivery events. The receiver requires explicit opt-in and checks timestamp and HMAC over the source-bound exact body. See the signed fixture for format. Keep evidence references opaque. Plain reply text is classified transiently and excluded from activities and receipts. Only retry after a failed database transaction with the original event identity and payload, freshly signed. Investigate collisions and mismatches.

## Operator outcome

Use the existing signed operator session and row-level security. Open work is outreach_responses with a due date and no review date, ordered by due date and receipt ID. The active sequence creator receives review responsibility where eligible. Missing owners go to the unassigned review queue. The immediate due date is a review prompt, never an outbound schedule. assign_outreach_response records a new owner and due date. review_outreach_response records a verified or dismissed result, or a referral to an existing same-account opportunity after commercial review. Review does not lift suppression or restart cancelled work. Delivery means a transport observation only. No-contact refusals hold the matching address within that account and purpose. Provider uncertainty requires reconciliation before any further action.

## Acceptance and release

Run the repository gate and tests/aire-s6-response-persistence.test.ts. Fixtures use the existing outreach migration and isolated PostgreSQL with synthetic foundation tables, roles and an injected signed-in identity. Test replay, a forced suppression-write rollback, failed dispatch, conflict, unknown delivery, explicit stop, owner feedback, role denial and cross-account referral denial. The readback covers database behaviour. Real producer authentication, multi-session contention, live schema compatibility, operator browser acceptance and Don's business acceptance remain separate.

The database custodian must reconcile the additive migration and triggers against the receiving schema and role grants before applying it. Review historical untyped work before enablement. Keep both flags off during rollout or rollback. Preserve response history, cancellations and preferences on rollback. Restore the previous application only with execution disabled. Never drop the receipt ledger to recover a release.
