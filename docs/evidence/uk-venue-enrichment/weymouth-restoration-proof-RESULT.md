# Weymouth restoration proof — result (1 Dec 2026)

Owner-approved; run via Supabase CLI 2.118.0 (`supabase db query --linked --project-ref pkrfgcqfnidvaympcywq -f weymouth-restoration-proof.sql`), file sha256 `b78bdf27e9c0ae836239e2965b8d10391d042560d7978a7b2c05d34e9321656a`. The connector route was declined four times at its own confirmation step.

**Inside the always-rolled-back transaction:**
- Removed exactly the Test writer's rows: 10 evidence, 1 space, 2 capacities, 2 facts. Remaining evidence, spaces and facts: 0. Public projection: 0.
- Evidence elsewhere was not touched, and the source provenance (`35b75986…`) stayed intact.
- Description, summary and website returned to null, and every listing column matched the pre-write state **except `updated_at`**. The `resource_venue_listing_set_canonical_path` BEFORE trigger stamps the current time on every listing update, so a restore cannot backdate it. That is intended audit behaviour and was not bypassed.

**After the rollback** (read-only), state is identical to before:

| Item | Before | After |
|---|---|---|
| listing | ba7120a12ae34b4a7172503f06920e04 | same |
| evidence (10 rows) | 1e12561cc3d9015b8e70761e10a0c22e | same |
| spaces | 36043fb3e3098a1a39aa437d4578cd4c | same |
| capacities | 66aea5b88b0cda8e43bfa77a530d0442 | same |
| facts | ec57423c6b1a87574dbe59880ff97735 | same |
| all listings | 1a4082f999db8cb0fb45a1db8a6b21bd | same |
| all evidence rows | 17,599 | 17,599 |

**Conclusion:** restoration of the enrichment content is verified complete and exact. The only difference is the restore timestamp, recorded truthfully by the existing guard. No permanent deletion or unrelated change occurred.

**Status: ACCEPTED and CLOSED by the owner, 1 Dec 2026.** Evidence retained. Do not repeat unless the writer, the restoration path or the listing triggers change.
