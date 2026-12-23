# Artist OS sales enquiries

`POST /api/integrations/artist-os/enquiries` records an enquiry from artistos.co.uk/contact in the existing Incoming Leads ledger and operator queue (product `artist-os`, category `TALK_TO_SALES`). It adds no CRM, database, mail service or paid provider.

- **What belongs here:** enquiries about buying Artist OS. Booking, press and fan messages for an artist stay in that artist's Artist OS workspace and are never sent to AIRE.
- **Caller:** the Artist OS Production deployment only, proved by its Vercel identity token (`Authorization: Bearer`, RS256, checked against Vercel's published keys, this team, that project, `production`). There is no shared secret. Previews and other projects get 403. See `src/security/vercel-oidc.ts`.
- **Accepted means recorded:** `{"status":"accepted","reference":"AOS-…","outcome":…}` is returned only after `ingest_artist_os_sales_enquiry` commits. The reference is the first eight characters of the submission id.
- **Duplicates:** the same `submissionId` with the same content is a `retry`; the same content from the same address within 24 hours is a `repeat`. Neither writes anything. The same `submissionId` with different content is refused (409).
- **Limits:** 5 enquiries per address per 24 hours and 60 in total per hour (429).
- **Identity:** the enquirer is anonymous. The organisation they type is recorded but never matched to, or used to create, an account; an existing contact is reused by exact address and never overwritten.
- **Communication:** none. A person reads the lead and decides. No outreach draft, sequence or message is created, and marketing consent is recorded as not requested.
- **Attribution:** campaign source, medium, campaign, term and content, the type of ad click identifier (never its value), the referring host and landing path.
- **Prestige Intelligence** counts these as `sales_enquiry`, and by product under `submissions.byProductCode`.

Release order: apply migration `20261223150000_artist_os_sales_enquiries.sql`, deploy AIRE, then release Artist OS's form. Rollback: `release/rollback/artist-os-sales-enquiries-rollback.sql` (recorded enquiries are kept).