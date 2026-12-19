import assert from "node:assert/strict";
import test from "node:test";
import { MI23_ALLOWANCE, MI23_MAX_SEARCHES, runMi23Batch, validMi23Items } from "../src/nexus/search/mi23-source-discovery.ts";
import { DirectorySearchAllocationDeniedError } from "../src/nexus/search/brave-public-web-search.ts";

const provider = (impl: () => Promise<Array<{ url: string; title?: string; snippet?: string }>>, usage = { requests: 1, cacheReused: 0, reservedCreditMicroUsd: 1000 }) =>
  ({ id: "serper-google-search", costModel: { kind: "METERED", currency: "USD", amountPerCall: 0.001 }, usage, search: impl }) as never;

test("MI-23 allowance is the dedicated 212-search ledger", () => {
  assert.equal(MI23_MAX_SEARCHES, 212);
  assert.match(MI23_ALLOWANCE, /^mi23-serper-source-discovery-/);
});

test("batch validation rejects oversize, duplicate, bad-key and unknown-kind items", () => {
  const ok = { key: "radio:absolute", kind: "RADIO", query: "Absolute Radio official website" };
  assert.equal(validMi23Items([ok]).length, 1);
  assert.throws(() => validMi23Items([]), /MI23_BATCH_INVALID/);
  assert.throws(() => validMi23Items(Array.from({ length: 26 }, (_, i) => ({ ...ok, key: `radio:${i}` }))), /MI23_BATCH_INVALID/);
  assert.throws(() => validMi23Items([ok, ok]), /MI23_ITEM_INVALID/);
  assert.throws(() => validMi23Items([{ ...ok, key: "Bad Key" }]), /MI23_ITEM_INVALID/);
  assert.throws(() => validMi23Items([{ ...ok, kind: "VENUE" }]), /MI23_ITEM_INVALID/);
});

test("receipt carries url, host and rank only, never titles or snippets, and drops non-https", async () => {
  const receipt = await runMi23Batch({
    items: validMi23Items([{ key: "radio:absolute", kind: "RADIO", query: "Absolute Radio official website" }]),
    providerFor: () => provider(async () => [{ url: "https://www.absoluteradio.co.uk/", title: "SECRET TITLE", snippet: "SECRET SNIPPET" }, { url: "http://insecure.example/" }]),
  });
  assert.deepEqual(receipt.items[0].results, [{ rank: 1, url: "https://www.absoluteradio.co.uk/", host: "absoluteradio.co.uk" }]);
  assert.ok(!JSON.stringify(receipt).includes("SECRET"));
  assert.equal(receipt.providerRequests, 1);
});

test("an allowance denial or failure is recorded per item and never retried", async () => {
  let calls = 0;
  const receipt = await runMi23Batch({
    items: validMi23Items([{ key: "a", kind: "RADIO", query: "alpha radio" }, { key: "b", kind: "FESTIVAL", query: "beta festival" }]),
    providerFor: (item) => provider(async () => { calls += 1; if (item.key === "a") throw new DirectorySearchAllocationDeniedError("ALLOWANCE_EXHAUSTED" as never); throw Error("PROVIDER_FAILURE"); }, { requests: 0, cacheReused: 0, reservedCreditMicroUsd: 0 }),
  });
  assert.deepEqual(receipt.items.map((i) => i.state), ["DENIED", "FAILED"]);
  assert.equal(calls, 2);
});
