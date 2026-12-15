import assert from "node:assert/strict";
import test from "node:test";
import {readVenueCatalogueGateway, venueCatalogueGatewayRequested} from "../src/nexus/venue-catalogue-gateway.ts";

const env = {
  AIRE_NEXUS_VENUE_CATALOGUE_READ_ENABLED: "true",
  AIRE_NEXUS_VENUE_CATALOGUE_URL: "https://nexus.test/api/read/aire-venue-catalogue",
  AIRE_NEXUS_VENUE_CATALOGUE_TOKEN: "fixture-venue-catalogue-scoped-token-123",
};
const record = { provider: "google", external_reference_id: "test-venue", normalized_profile: "hospitality", event_capability: "EXPLICIT_EVENT_VENUE" };
const envelope = { contractVersion: "nexus.aire-venue-catalogue.v1", scope: "venue_catalogue" };

test("the AIRE client sends its server-side principal and preserves catalogue pagination and detail", async () => {
  const seen: URL[] = [];
  const fetcher: typeof fetch = async (path, options) => {
    const url = new URL(String(path));
    seen.push(url);
    const headers = new Headers(options?.headers);
    assert.equal(headers.get("authorization"), "Bearer " + env.AIRE_NEXUS_VENUE_CATALOGUE_TOKEN);
    assert.equal(headers.get("x-prestige-caller"), "ai-revenue-engine");
    assert.equal(headers.get("x-prestige-tenant-id"), "tenant-prestige-core");
    assert.equal(options?.redirect, "error");
    if (url.searchParams.has("externalReferenceId")) return Response.json({...envelope,entity:record});
    return Response.json({...envelope,items:[record],total:31,page:2,pageSize:10,pageCount:4});
  };
  const list = await readVenueCatalogueGateway({limit:10,offset:10, searchQuery:"O'Reilly"},undefined,{env,fetcher});
  assert.deepEqual(list,{items:[record],total:31,page:2,pageSize:10,pageCount:4});
  assert.equal(seen[0].searchParams.get("searchQuery"),"O'Reilly");
  assert.deepEqual(await readVenueCatalogueGateway({},"test-venue",{env,fetcher,provider:"google"}),{entity:record});
  assert.equal(seen[1].searchParams.get("provider"),"google");
  assert.ok(seen.every(url=>url.pathname==="/api/read/aire-venue-catalogue"));
});

test("missing, disabled, shared or foreign gateway bindings fail before a request", async () => {
  const bindings = [{}, {...env,AIRE_NEXUS_VENUE_CATALOGUE_READ_ENABLED:"false"},
    {...env,NEXUS_READ_API_TOKEN:env.AIRE_NEXUS_VENUE_CATALOGUE_TOKEN},
    {...env,AIRE_NEXUS_VENUE_CATALOGUE_URL:"https://nexus.test/api/read/research-contacts"},
    {...env,AIRE_NEXUS_VENUE_CATALOGUE_URL:"http://nexus.test/api/read/aire-venue-catalogue"}];
  for (const binding of bindings) {
    await assert.rejects(readVenueCatalogueGateway({},undefined,{env:binding,fetcher:async()=>{assert.fail("must not request");}}), /CATALOGUE_GATEWAY_UNAVAILABLE/);
  }
  assert.equal(venueCatalogueGatewayRequested({}),false);
  assert.equal(venueCatalogueGatewayRequested(bindings[1]),true);
});

test("AIRE treats missing, out-of-scope and mismatched projection data as unavailable", async () => {
  const other = {...record,normalized_profile:"professional_services",event_capability:"NO_CURRENT_EVENT_VENUE_EVIDENCE"};
  await assert.rejects(readVenueCatalogueGateway({}, "test-venue", {env,fetcher:async()=>Response.json({...envelope,entity:other})}), /CATALOGUE_GATEWAY_UNAVAILABLE/);
  await assert.rejects(readVenueCatalogueGateway({}, "another-venue", {env,fetcher:async()=>Response.json({...envelope,entity:record})}), /CATALOGUE_GATEWAY_UNAVAILABLE/);
  await assert.rejects(readVenueCatalogueGateway({},undefined,{env,fetcher:async()=>Response.json({}, {status:503})}), /CATALOGUE_GATEWAY_UNAVAILABLE/);
});
