import test from "node:test";
import assert from "node:assert/strict";
import { registeredDomain, resolveHostWithConfirmation, DnsNxdomainError } from "../src/nexus/source-discovery/network.ts";
import { classifyCrawlDisposition } from "../src/nexus/source-discovery/crawl-disposition.ts";

const fail = (code: string) => async () => { throw Object.assign(new Error(code), { code }); };

test("registered domain handles UK second-level and city TLDs", () => {
  assert.equal(registeredDomain("www.mareida.london"), "mareida.london");
  assert.equal(registeredDomain("events.venue.co.uk"), "venue.co.uk");
  assert.equal(registeredDomain("venue.com"), "venue.com");
});

test("a missing domain reported as a temporary failure becomes a confirmed, terminal NXDOMAIN", async () => {
  const resolve = resolveHostWithConfirmation(async () => true, fail("EAI_AGAIN") as any);
  await assert.rejects(resolve("www.mareida.london"), (e: any) => e instanceof DnsNxdomainError && e.code === "DNS_NXDOMAIN");
  const d = classifyCrawlDisposition({ verifiedUrl: "https://www.mareida.london/", finalUrl: "https://www.mareida.london/", stats: { requestCount: 1, pageCount: 0, warnings: [], status: "FAILED", diagnostics: [{ url: "https://www.mareida.london/", observedAt: "2026-12-14T00:00:00Z", code: "DNS_NXDOMAIN" }] } });
  assert.equal(d.code, "DNS_NXDOMAIN");
  assert.equal(d.category, "TERMINAL");
});

test("without two-resolver confirmation the original error is kept", async () => {
  const resolve = resolveHostWithConfirmation(async () => false, fail("EAI_AGAIN") as any);
  await assert.rejects(resolve("venue.co.uk"), (e: any) => e.code === "EAI_AGAIN");
  let asked = false;
  const other = resolveHostWithConfirmation(async () => { asked = true; return true; }, fail("ECONNREFUSED") as any);
  await assert.rejects(other("venue.co.uk"), (e: any) => e.code === "ECONNREFUSED");
  assert.equal(asked, false, "only DNS lookup failures are confirmed");
});

test("a resolving host is returned unchanged and never confirmed", async () => {
  const resolve = resolveHostWithConfirmation(async () => { throw new Error("not called"); }, (async () => [{ address: "93.184.216.34", family: 4 }]) as any);
  assert.deepEqual(await resolve("venue.com"), [{ address: "93.184.216.34", family: 4 }]);
});
