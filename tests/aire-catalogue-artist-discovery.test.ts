import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { CATALOGUE_ALLOWANCE, CATALOGUE_MAX_SEARCHES, runCatalogueBatch, validCatalogueItems } from "../src/nexus/search/catalogue-artist-discovery.ts";
import { DirectorySearchAllocationDeniedError } from "../src/nexus/search/brave-public-web-search.ts";

const provider = (impl: () => Promise<Array<{ url: string; title?: string; snippet?: string }>>, usage = { requests: 1, cacheReused: 0, reservedCreditMicroUsd: 1000 }) =>
  ({ id: "serper-google-search", costModel: { kind: "METERED", currency: "USD", amountPerCall: 0.001 }, usage, search: impl }) as never;

test("catalogue allowance is the dedicated purpose-scoped ledger", () => {
  assert.equal(CATALOGUE_MAX_SEARCHES, 8000);
  assert.match(CATALOGUE_ALLOWANCE, /^catalogue-serper-artist-discovery-/);
});

test("batch validation rejects oversize, duplicate and bad-key items", () => {
  const ok = { key: "cm:12345", query: "Some Artist official site" };
  assert.equal(validCatalogueItems([ok]).length, 1);
  assert.throws(() => validCatalogueItems([]), /CATALOGUE_BATCH_INVALID/);
  assert.throws(() => validCatalogueItems(Array.from({ length: 26 }, (_, i) => ({ ...ok, key: `cm:${i}` }))), /CATALOGUE_BATCH_INVALID/);
  assert.throws(() => validCatalogueItems([ok, ok]), /CATALOGUE_ITEM_INVALID/);
  assert.throws(() => validCatalogueItems([{ ...ok, key: "Bad Key" }]), /CATALOGUE_ITEM_INVALID/);
});

test("receipt carries url, host and rank only and drops non-https", async () => {
  const receipt = await runCatalogueBatch({
    items: validCatalogueItems([{ key: "cm:1", query: "Some Artist official site" }]),
    providerFor: () => provider(async () => [{ url: "https://www.someartist.com/", title: "SECRET TITLE", snippet: "SECRET SNIPPET" }, { url: "http://insecure.example/" }]),
  });
  assert.deepEqual(receipt.items[0].results, [{ rank: 1, url: "https://www.someartist.com/", host: "someartist.com" }]);
  assert.ok(!JSON.stringify(receipt).includes("SECRET"));
});

test("a denial or failure is recorded per item and never retried", async () => {
  let calls = 0;
  const receipt = await runCatalogueBatch({
    items: validCatalogueItems([{ key: "a", query: "alpha artist" }, { key: "b", query: "beta artist" }]),
    providerFor: (item) => provider(async () => { calls += 1; if (item.key === "a") throw new DirectorySearchAllocationDeniedError("ALLOWANCE_EXHAUSTED" as never); throw Error("PROVIDER_FAILURE"); }, { requests: 0, cacheReused: 0, reservedCreditMicroUsd: 0 }),
  });
  assert.deepEqual(receipt.items.map((i) => i.state), ["DENIED", "FAILED"]);
  assert.equal(calls, 2);
});

test("migration keeps one standing allowance per provider and requires a purpose for unscoped ones", () => {
  const sql = readFileSync(new URL("../supabase/migrations/20261218150000_aire_purpose_scoped_search_allowance.sql", import.meta.url), "utf8");
  assert.match(sql, /\(provider_id\) where enabled and policy_id is not null/);
  assert.match(sql, /\(provider_id, purpose\) where enabled and policy_id is null/);
  assert.match(sql, /not enabled or policy_id is not null or purpose is not null/);
  assert.ok(!/update public\.nexus_directory_search_allowance/i.test(sql));
});
