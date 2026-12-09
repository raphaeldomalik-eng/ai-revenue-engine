# Intake analytics for Prestige Intelligence

`POST /api/integrations/intelligence/intake-aggregate` returns counts from the existing incoming intake ledger (`incoming_submissions` and `incoming_leads`) and from the opportunities linked to them. It returns counts only: no person, contact value, organisation, record id, free-text detail or referral code. It sends nothing anywhere, and it changes no lead.

## Access
- **Off by default.** The route is enabled only when `AIRE_INTAKE_AGGREGATE_READ_ENABLED=true`.
- **Signed by Prestige Intelligence with its own secret.** The request uses the existing `x-nexus-timestamp` / `x-nexus-signature` envelope (`sha256=HMAC(secret, "<ts>.<body>")`, at most 300 s skew), signed with `AIRE_INTAKE_PI_HMAC_SECRET`. This is the same per-product principal pattern as the Chartmetric broker.
  - The secret must be at least 32 characters.
  - The route refuses to start if the secret equals `NEXUS_HMAC_SECRET` or any Chartmetric consumer secret.
- **Service role only.** The data path is `public.aire_intake_aggregate(p jsonb)`: STABLE, SECURITY DEFINER, executable by the service role only.

## Request (`{"payload": …}`)
```json
{
  "contractVersion": "aire-local/intake-aggregate-read@1",
  "requestId": "…",
  "originatingProduct": "prestige_intelligence",
  "dataScope": "AGGREGATE_ONLY",
  "from": "2026-11-09",
  "to": "2026-12-09",
  "granularity": "none|day|week|month"
}
```
- `from` and `to` are inclusive UTC dates.
- The range may be at most 731 days.

## Response (`aire-local/intake-aggregate@1`)
- **`submissions`:** production, non-test submissions whose `occurred_at` falls in the range.
  - `total`.
  - Breakdowns: `bySourceCategory`, `byUtmSource`, `byUtmMedium`, `byUtmCampaign`, `byCampaignIdentifier`, `byResourceIdentifier` and `byTemplateIdentifier`. Each is a list of `{key, count}`.
  - `withLinkCode`: a count only.
  - `attributionCoverage`.
  - `series`, for the chosen granularity.
- **`leads`:** non-test leads created in the range.
  - `total`.
  - Breakdowns: `byStage`, `byClassification` and `byOriginatingSourceCategory`.
  - Counts: `withOwner` and `withOpportunity`.
- **`opportunities`:** opportunities linked to those leads.
  - `total`.
  - `byStage`.
  - `withAttribution`.

How keys are normalised:
- UTM values use the first touch, falling back to the latest touch.
- Keys are lower-cased and truncated to 80 characters.
- `(none)` means the value is missing.
- `(redacted)` replaces any value that looks like a contact value (contains `@`, or 7 or more consecutive digits).
- Each breakdown keeps its 50 largest keys and folds the rest into `(other)`.

## Attribution on opportunities
- **When it is copied:** when an incoming lead first gains a product opportunity, a trigger copies the lead's submission attribution into `product_opportunities.metadata.attribution`. This happens whichever way the link is made.
- **What is copied:**
  - `firstTouch` and `latestTouch`;
  - `linkCode` (the `referralCode`);
  - first and latest source category;
  - resource, template and campaign identifiers;
  - first and latest occurrence times.
- **Never overwritten:** the trigger writes only when `attribution` is absent. Other metadata keys are kept.
- **No side effects:** it sends no message and changes no lead.

## Known limit
Event Suite currently sends only `source` in first-touch attribution. Medium and campaign therefore read as `(none)` until the sending forms supply them. That is a change for the sending product, not for AIRE.
