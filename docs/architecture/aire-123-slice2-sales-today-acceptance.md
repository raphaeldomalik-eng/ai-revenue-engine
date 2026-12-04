# AIRE #123 Slice 2: Sales Today board, local acceptance

Status: source delivered in PR #140 and accepted locally on fictional records. Hosted acceptance is blocked on the Production migrations listed below.

## What Don sees
Opening Incoming leads lands on **Today**. Every open lead that needs attention appears once, ranked by its most urgent reason:

1. Overdue follow-up
2. Hold review due
3. New high-intent enquiry
4. Follow-up due today
5. No owner
6. Work plan incomplete
7. Awaiting triage
8. Ready to qualify

Within a reason, higher intent comes first, then the earliest due date. Each card states why the lead matters, the next step and the permitted contact from the lead's recorded communication policy.

- Filters: *Whole team / My work*, plus segments *New prospects / Trials / Existing customers*.
- Existing customers get account-owner service guidance and are never pushed into new-business triage or qualification.
- An active trial (stage `TRIAL_ACTIVE`) stays under Trials even though the trial tenant is recorded as a customer/tenant.
- The quick-review drawer and the full record open with the same next-step panel.

Logic: `src/incoming-leads/attention.ts` (pure and deterministic; unit tests in `tests/incoming-leads-attention.test.ts`). It sends nothing, calls no provider and changes no record.

## Acceptance walk-through (operator, then viewer)
Isolated loopback PGlite preview (`node scripts/lead-preview/start.mjs --fresh`) using the real schema and RPCs and three fictional records:

- Classify the demo request as a genuine prospect. The card moves from *New high-intent enquiry* to *No owner*.
- Save a work plan with owner, next action and follow-up today. The card becomes *Follow-up due today*, owner "You".
- Record a past phone contact with an evidence reference. Stage becomes `CONTACTED`. A future contact time is rejected with a plain-English reason.
- Link the justified opportunity, then progress it to `qualified`. All five changes appear in the audit history.
- Viewer: sees the same priorities and reasons. Every control is read-only, and a direct write returns 403 "Active operator access is required".

![Operator Today board and next-step drawer](aire-123-slice2/01-operator-today-with-next-step-drawer.jpg)
![Work plan saved: follow-up due today](aire-123-slice2/02-operator-work-plan-saved-due-today.jpg)
![My work](aire-123-slice2/03-operator-my-work.jpg)
![Full record after qualification](aire-123-slice2/04-operator-full-record-qualified.jpg)
![Viewer Today board](aire-123-slice2/05-viewer-today-read-only.jpg)
![Viewer drawer is read-only](aire-123-slice2/06-viewer-drawer-read-only.jpg)
![Mobile Today board](aire-123-slice2/07-viewer-mobile-today.jpg)

## Fixes in the same path
- Secondary buttons (Mark reviewed, Record manual contact evidence, hold, Restore, Back) were dark text on a dark background.
- The block-as-ticketing reason was pre-filled from a non-ticketing classification reason.
- Contact-evidence errors were shown as raw codes.

## Hosted acceptance dependencies (unchanged by this PR)
Read-only check of AIRE Production `cdcfmnlmshnustrqficy` on 2026-12-04:

- `20261117192332_incoming_lead_workflow.sql` and `20261119064444_incoming_lead_accountability_contact_evidence.sql` are not applied, and the hold columns are absent.
- Production holds 94 non-test leads and 4 active members.

Applying the migrations needs Production SQL authority from the AIRE custodian or Atlas. The Today view itself reads `select *` under RLS and tolerates the missing hold columns, but the existing queue views need the migrations. The isolated hosted target and the PR #28 credential disposition are still outstanding.

## Known follow-up
`revenue_members` has no display name. Outside the preview, owners show as "Teammate xxxxxxxx" until a naming source is agreed.
