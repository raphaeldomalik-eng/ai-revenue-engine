import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ADAPTIVE_MAX_EXTRA_REQUESTS } from "../src/nexus/source-discovery/continuous-directory-policy.ts";

test("the receipt row bound admits every reservation the adaptive budget function can grant", () => {
  const sql = readFileSync(new URL("../supabase/migrations/20261213190000_resources_adaptive_receipt_bound.sql", import.meta.url), "utf8");
  const bound = Number(sql.match(/reserved_requests <= (\d+)/)![1]);
  // reserve_nexus_directory_run_work caps the base at least(14, maxRequestsPerVenue).
  assert.equal(bound, 14 + ADAPTIVE_MAX_EXTRA_REQUESTS);
  assert.match(sql, /reserved_requests >= 1/);
});
