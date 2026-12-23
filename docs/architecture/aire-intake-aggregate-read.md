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
- **`conversions`** (added by migration `20261211090000`):
  - `paidConversionFeed: "NOT_MEASURED"`. `incoming-lead.v1` cannot carry a paid conversion, so it is never reported as zero.
  - `convertedOpportunities`: operator-recorded conversions on opportunities linked to leads in range.

### Registration type (`submissions.byRegistrationType`, added by migration `20261211090000`)
Owner-approved on 10 December 2026. This is an additive field; `bySourceCategory` and every other field are unchanged. It uses controlled labels only and never echoes caller text.

| Key | Meaning |
|---|---|
| `resource_download` | `RESOURCE_DOWNLOAD` |
| `demo_request` | `DEMO_REQUEST` |
| `sales_enquiry` | `TALK_TO_SALES` |
| `ticketing_free_registration` | `TRIAL_STARTED` with `originalPayload.enquiryType = ticketing_free_registration` (free Ticketing sign-up) |
| `product_trial` | `TRIAL_STARTED` with `originalPayload.enquiryType = trial_interest` (Event Suite product trial) |
| `trial_unclassified` | `TRIAL_STARTED` with no `enquiryType`, or an unknown one. This includes every trial delivered before Event Suite started sending `enquiryType`; they are never assumed to be product trials. |

`enquiryType` is matched case-insensitively after trimming. Event Suite derives it from `attribution_context.registrationType`, falling back to the lead's `inquiry_type`. No existing row is changed: historical dates and records are kept as received.

### Product (`submissions.byProductCode`, added by migration `20261223150000`)
Which Prestige product the submission was for, for example `event-suite` or `artist-os`. Additive: `total` and every other field still count all products together.

### Date filters
- `submissions` (including `series`) filter on `occurred_at`, the payload's `occurredAt`. Before Event Suite's attribution release, `occurredAt` was the first-touch date; after it, it is the submission date. Rows already delivered are not restated.
- `leads` filter on `created_at`, when AIRE first received the lead.

The response is an explicit allowlist. The route returns only the fields above, as `{key, count}` or `{period, count}` rows with non-negative integer counts. If the database returns any other field, the route drops it. If it returns an unexpected shape, the route answers 503.

How keys are normalised (controlled labels only, migration `20261210090000`):
- UTM values use the first touch, falling back to the latest touch.
- A value is reported as itself only if it is a controlled label:
  - lower-cased;
  - at most 80 characters;
  - made of letters, digits, `.`, `_` and `-`;
  - starting with a letter or digit.
  For example `chatgpt.com`, `winter-venues` or `production-schedule-template`.
- `(none)` means the value is missing or blank.
- `(redacted)` replaces anything that looks like a contact value: it contains `@`, or 7 or more consecutive digits.
- `(unclassified)` replaces any other free-form value, such as one with spaces or punctuation (for example a typed name). Such values are counted, never echoed.
- `attributionCoverage` counts values that are present, excluding `(none)` and `(redacted)`.
- Each breakdown keeps its 50 largest keys and folds the rest into `(other)`.

## Reporting policy (owner-approved, 10 December 2026, AIRE #123)
- Prestige Intelligence is an internal management system. Exact aggregate counts are approved for authorised internal management reporting.
- There is no small-number suppression on this interface. Day, week and month series stay available.
- This interface never exposes individual lead records, names, e-mail addresses, telephone numbers or other personal information.
- The dedicated signing secret, server-side authentication, access restrictions and tenant isolation stay in place.
- Small-number suppression remains a requirement to consider for any future external or customer-facing reporting. It is not part of this internal interface.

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
- **Kept through to conversion:** the guarded lifecycle (`PROGRESS_OPPORTUNITY`: identified, qualified, contacted, proposal, converted) changes only `stage`, so attribution stays on the opportunity through to a converted customer. This is covered by `tests/aire-intake-aggregate.test.ts`.
- **Production state at release (9–10 December 2026):** 49 product opportunities existed, but none was linked to an incoming lead. No attribution was therefore backfilled; it is copied as leads are linked.

## Known limit
Event Suite currently sends only `source` in first-touch attribution. Medium and campaign therefore read as `(none)` until the sending forms supply them. That is a change for the sending product, not for AIRE.
