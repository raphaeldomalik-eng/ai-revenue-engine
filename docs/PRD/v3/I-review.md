# Operator Workspace · owner design review

[Controlling requirements](G-workspace.md) · [Original design gallery and all 18 laptop boards](../../product/operator-workspace-v1-design-pack/index.md) · [Existing Today workflow](../../architecture/aire-123-slice2-sales-today-acceptance.md) · [Interactive offline prototype](Operator-Review.html)

Download the HTML and open it locally. Everything is fictional and reset on reload. The original static boards use a different, larger historical sample for visual density. This prototype adds supervised interactions and outcome measures. It has no network integrations or application routes.

## Decisions for Raphael

1. **First screen.** Does the recommended decision belong above the queues? Overview prioritises new high-intent inbound interest. Inside Incoming, existing Today rules put overdue follow-up first. Check whether the differing scopes are clear.
2. **Lead ownership.** Open Incoming Leads, choose My work or Trials and review North Quay Arts. Historical registration type remains unknown. Choose a reviewer, next action and date. Save locally and confirm the filter is preserved. Confirm that prior-contact and opportunity checks remain separate from work planning.
3. **Evidence and identity.** Inspect West venues in Runs. Open Meadow Pavilion and attempt qualification. A conflicting branch must remain held. In Prospect Inventory open Alder Nights, confirm the suggested organiser against the source and save identity only. A separate review is required for qualification.
4. **Safe recovery.** Choose Save unknown in the review controls. Review a draft, approve that version and check saved state before repeating. Approval must remain unsent. Try Viewer only and close a changed review without saving.
5. **Design verdict.** Record approve, amend or hold by surface and resolution against OW-01–10 and Workspace §§24–26. Approval covers the reviewed design only. No interface replacement or external action is authorised.

## Checks and limitations

The final prototype passed automated width and drawer-footer checks in a browser for five sections and four drawers at 1366×768, 1440×900 and 1920×1080. Selected interactions passed for team filtering, save and queue preservation, conflict refusal, dirty close, independent identity save, uncertain response reconciliation, unsent approval and viewer restrictions. These checks do not certify visual parity, full keyboard accessibility or Production.

Search and state changes operate on a small in-memory sample. Organisation lookup, source provenance, clocks, balances, links to live specialist tools, full historical paging, real permissions, idempotency and recovery are illustrative or deferred. The prototype omits live contact and opportunity writes. Preserve the existing Today full-record actions, read-only restrictions, canonical queue links, server-backed filters and all earlier acceptance requirements in the implementation. Reconcile those features with owner feedback before replacing any route.
