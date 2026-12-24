// A run can die after any database write. Invented booking agency: three gigs and a roster.
import test from "node:test";
import assert from "node:assert/strict";
import { crawlVerifiedSource } from "../src/nexus/source-discovery/crawler.ts";
import { createPreviewDatabase } from "../scripts/lead-preview/database.ts";
import { DiscoveryStore } from "../src/discovery/store.ts";
import { IndustryStore } from "../src/industry/store.ts";
import { InMemoryNexusResultStore } from "../src/nexus/executor.ts";
import { intakeObservation } from "../src/pipeline/intake.ts";
import { PipelineStore, sqlRpc } from "../src/pipeline/store.ts";
import { runPipelineWorker } from "../src/pipeline/worker.ts";

const gigs = ["2027-03-04", "2027-03-05", "2027-03-06"].map((date, i) => ({ "@context": "https://schema.org", "@type": "MusicEvent", name: `Invented Night ${i}`,
  startDate: `${date}T20:00:00Z`, location: { "@type": "Place", name: "Harbour Rooms" }, performer: { "@type": "MusicGroup", name: `The Invented Act ${i}` }, url: `/events/night-${i}` }));
const home = `<html><head><title>Lantern Booking Agency</title></head><body><h1>Lantern Booking Agency</h1><p>We are a booking agency. We book The Paper Boats, Marsh Lights and Copper Weather.</p>
<a href="/roster">Our roster</a><script type="application/ld+json">${JSON.stringify(gigs)}</script></body></html>`;
const roster = `<html><body><h1>Our roster</h1><ul>${["The Paper Boats", "Marsh Lights", "Copper Weather"].map((n) => `<li><a href="/roster/${n.toLowerCase().replace(/ /g, "-")}">${n}</a></li>`).join("")}</ul></body></html>`;

let base: Awaited<ReturnType<typeof createPreviewDatabase>> | null = null;

// The same gigs and the same stated roles, read as each kind of subject.
const stated = `<p>Management: Cobalt Yard</p><p>Booking agent: Fernway Live Agency</p>`;
const kinds = {
  organisation: { entityType: "ORGANISATION", roles: ["BOOKING_AGENCY"], declared: "BOOKING_AGENCY" },
  artist: { entityType: "CREATIVE_ENTITY", roles: ["ARTIST"], declared: "ARTIST" },
  venue: { entityType: "VENUE", roles: ["VENUE"], declared: "VENUE" },
  promoter: { entityType: "ORGANISATION", roles: ["PROMOTER"], declared: "PROMOTER" },
} as const;

// Runs the job once, dying at the given write (everything after it fails too), then once more.
async function job(dieAt: number, oldRun = false, kind: keyof typeof kinds = "organisation", firstPageEmpty = false) {
  const subject = kinds[kind];
  base ??= await createPreviewDatabase();
  const db = await base.clone() as typeof base;
  await db.query("select set_config('app.preview_role','service_role',false)");
  await db.exec("update aire_pipeline_control set paused = false, max_active_leases = 10");
  const inner = sqlRpc((sql, params) => db.query(sql, params) as any);
  let writes = 0, armed = false, dead = false;
  const write = () => {
    if (armed && ++writes >= dieAt) dead = true;
    if (dead) throw new Error("invented death");
  };
  const rpc = (async (...args: Parameters<typeof inner>) => { write(); return inner(...args); }) as typeof inner;
  const store = new PipelineStore(rpc);
  const resultStore = new InMemoryNexusResultStore();
  const set = resultStore.set.bind(resultStore);
  resultStore.set = async (key, value) => { write(); await set(key, value); };
  let visits = 0;
  const fetchImpl = async (input: RequestInfo | URL) => {
    const { pathname } = new URL(String(input));
    if (pathname === "/robots.txt") return new Response("", { status: 404 });
    if (pathname === "/") visits += 1;
    const page = pathname === "/" ? (firstPageEmpty && visits === 1 ? "<html><body><p>Lantern Booking Agency</p></body></html>" : home.replace("</body>", `${stated}</body>`)) : roster;
    return pathname === "/" || pathname === "/roster" ? new Response(page, { headers: { "content-type": "text/html" } }) : new Response("", { status: 404 });
  };
  await intakeObservation({ idempotencyKey: "interrupted-run-seed", originatingProduct: "prestige_nexus", observationKind: "SOURCE_URL", subjectEntityType: subject.entityType, subjectLabel: "Lantern Booking Agency",
    externalRefs: [], sourceUrl: "https://lantern-agency.example/", sourceClass: "OFFICIAL_FIRST_PARTY_PAGE", evidenceRefs: ["seed:one"], roles: [...subject.roles], marketScope: "GB" }, store);
  await db.exec(`update aire_pipeline_work_item set payload = payload || '{"declaredSubjectType":"${subject.declared}"}'::jsonb`);
  const discovery = new DiscoveryStore(rpc), industry = new IndustryStore(rpc);
  const keep = industry.retainExtraction.bind(industry), record = discovery.recordEvent.bind(discovery);
  // As before the fix: nothing keeps the page facts, and the run dies at its first event.
  if (oldRun) {
    industry.retainExtraction = async (ref, extraction) => { if (!armed) await keep(ref, extraction); };
    discovery.recordEvent = async (input) => { if (armed) dead = true; write(); return record(input); };
  }
  const run = () => runPipelineWorker({ store, discovery, industry, resultStore, workerId: "interrupted-worker", batchSize: 1, maxBatches: 1,
    executorOptions: { fetchImpl, resolveHost: async () => [{ address: "1.1.1.1", family: 4 }], sleep: async () => {} } });
  armed = true;
  await run().catch(() => {});
  const died = dead;
  armed = dead = false;
  // The dead run's claim runs out, or its retry comes due.
  await db.exec("update aire_pipeline_work_item set lease_expires_at = now() - interval '1 second' where state = 'LEASED'; update aire_pipeline_work_item set available_at = now() where state = 'QUEUED'");
  const second = died ? await run() : null;
  const list = async (sql: string) => (await db.query<any>(sql)).rows.map((row) => Object.values(row).join(" | ")).sort();
  const held = {
    events: await list("select title, local_date::text from aire_discovery_event"),
    links: await list("select from_label, relation, to_label from aire_discovery_relationship"),
    entities: await list("select kind, label from aire_industry_entity"),
    facts: await list("select a.label, r.relation, b.label as other from aire_industry_relationship r join aire_industry_entity a on a.id = r.from_entity_id join aire_industry_entity b on b.id = r.to_entity_id"),
  };
  const states = await list("select state from aire_pipeline_work_item where purpose = 'SOURCE_DISCOVERY' and subject_label = 'Lantern Booking Agency'");
  await db.close();
  return { held, states, writes, died, visits, second };
}

for (const kind of Object.keys(kinds) as Array<keyof typeof kinds>) {
  test(`a ${kind} run that dies after any write is finished by the next one with the same rows`, async () => {
    const whole = await job(Number.POSITIVE_INFINITY, false, kind);
    assert.deepEqual(whole.states, ["SUCCEEDED"]);
    assert.equal(whole.visits, 1);
    assert.equal(whole.held.events.length, 3);
    assert.ok(whole.held.links.length >= 6, JSON.stringify(whole.held.links));
    assert.ok(whole.held.facts.length >= 2, JSON.stringify(whole.held));
    const wrong: string[] = [];
    for (let at = 1; at <= whole.writes; at += 1) {
      const cut = await job(at, false, kind);
      assert.equal(cut.died, true, `write ${at}`);
      if (cut.states[0] !== "SUCCEEDED" || JSON.stringify(cut.held) !== JSON.stringify(whole.held)) {
        wrong.push(`write ${at}/${whole.writes}: ${cut.states[0]} visits=${cut.visits} ${Object.entries(cut.held).map(([k, v]) => `${k}=${v.length}/${whole.held[k as keyof typeof whole.held].length}`).join(" ")}`);
      }
    }
    assert.deepEqual(wrong, []);
  });
}

test("page facts kept from an empty first read do not stand in for a later filled one", async () => {
  const whole = await job(Number.POSITIVE_INFINITY);
  // Die at each early write until one leaves an empty extraction and no stored result, so the site is read again.
  let reread = 0;
  for (let at = 1; at <= whole.writes; at += 1) {
    const cut = await job(at, false, "organisation", true);
    if (cut.visits !== 2) continue;
    reread += 1;
    assert.deepEqual(cut.held, whole.held, `write ${at}`);
  }
  assert.ok(reread > 0);
});

test("a read stopped before its page facts were ever kept is held, not reported done", async () => {
  const cut = await job(Number.POSITIVE_INFINITY, true);
  assert.deepEqual(cut.states, ["HELD"]);
  assert.equal(cut.visits, 1);
  assert.equal(cut.held.events.length, 3);
  assert.equal(cut.held.facts.length, 0);
});

test("a gig listed only by a street address is kept, with the text as written and no venue made of it", async () => {
  const db = await createPreviewDatabase();
  await db.query("select set_config('app.preview_role','service_role',false)");
  await db.exec("update aire_pipeline_control set paused = false, max_active_leases = 10");
  const rpc = sqlRpc((sql, params) => db.query(sql, params) as any);
  const store = new PipelineStore(rpc);
  const night = { "@context": "https://schema.org", "@type": "MusicEvent", name: "Invented Night", startDate: "2027-03-04T20:00:00Z", location: { "@type": "Place", name: "23 Quay Street, Exampleton" }, performer: { "@type": "MusicGroup", name: "Marsh Lights" }, url: "/events/night" };
  const fetchImpl = async (input: RequestInfo | URL) => new URL(String(input)).pathname === "/"
    ? new Response(`<html><body><h1>Lantern Promotions</h1><script type="application/ld+json">${JSON.stringify([night])}</script></body></html>`, { headers: { "content-type": "text/html" } }) : new Response("", { status: 404 });
  await intakeObservation({ idempotencyKey: "street-address-seed", originatingProduct: "prestige_nexus", observationKind: "SOURCE_URL", subjectEntityType: "ORGANISATION", subjectLabel: "Lantern Promotions",
    externalRefs: [], sourceUrl: "https://lantern-promotions.example/", sourceClass: "OFFICIAL_FIRST_PARTY_PAGE", evidenceRefs: ["seed:one"], roles: ["PROMOTER"], marketScope: "GB" }, store);
  await db.exec(`update aire_pipeline_work_item set payload = payload || '{"declaredSubjectType":"PROMOTER"}'::jsonb`);
  await runPipelineWorker({ store, discovery: new DiscoveryStore(rpc), industry: new IndustryStore(rpc), resultStore: new InMemoryNexusResultStore(), workerId: "address-worker", batchSize: 1, maxBatches: 1,
    executorOptions: { fetchImpl, resolveHost: async () => [{ address: "1.1.1.1", family: 4 }], sleep: async () => {} } });
  const all = async (sql: string) => (await db.query<any>(sql)).rows;
  assert.deepEqual(await all("select venue_label, venue_subject_key, locality from aire_discovery_event"), [{ venue_label: "23 Quay Street, Exampleton", venue_subject_key: null, locality: null }]);
  assert.deepEqual(await all("select label from aire_industry_entity where kind = 'VENUE'"), []);
  assert.deepEqual(await all("select subject_label from aire_pipeline_observation where subject_entity_type = 'VENUE'"), []);
  await db.close();
});

test("a read cut off by time is stored as partial and the next attempt reads the rest", async () => {
  const db = await createPreviewDatabase();
  await db.query("select set_config('app.preview_role','service_role',false)");
  await db.exec("update aire_pipeline_control set paused = false, max_active_leases = 10");
  const rpc = sqlRpc((sql, params) => db.query(sql, params) as any);
  const store = new PipelineStore(rpc), resultStore = new InMemoryNexusResultStore();
  const opened: string[] = [];
  let slow = true;
  const fetchImpl = async (input: RequestInfo | URL) => {
    const { pathname } = new URL(String(input));
    if (pathname === "/robots.txt") return new Response("", { status: 404 });
    opened.push(pathname);
    // The first read spends its whole time on the entry page.
    if (pathname === "/" && slow) { slow = false; await new Promise((done) => setTimeout(done, 1500)); }
    return pathname === "/" || pathname === "/roster" ? new Response(pathname === "/" ? home : roster, { headers: { "content-type": "text/html" } }) : new Response("", { status: 404 });
  };
  await intakeObservation({ idempotencyKey: "cut-read-seed", originatingProduct: "prestige_nexus", observationKind: "SOURCE_URL", subjectEntityType: "ORGANISATION", subjectLabel: "Lantern Booking Agency",
    externalRefs: [], sourceUrl: "https://lantern-agency.example/", sourceClass: "OFFICIAL_FIRST_PARTY_PAGE", evidenceRefs: ["seed:one"], roles: ["BOOKING_AGENCY"], marketScope: "GB" }, store);
  await db.exec(`update aire_pipeline_work_item set payload = payload || '{"declaredSubjectType":"BOOKING_AGENCY"}'::jsonb`);
  const run = (longestReadMs?: number) => runPipelineWorker({ store, discovery: new DiscoveryStore(rpc), industry: new IndustryStore(rpc), resultStore, workerId: "cut-read-worker", batchSize: 1, maxBatches: 1, longestReadMs,
    executorOptions: { fetchImpl, resolveHost: async () => [{ address: "1.1.1.1", family: 4 }], sleep: async () => {} } });
  const item = async () => (await db.query<any>("select state, last_error_code, last_error from aire_pipeline_work_item where subject_label = 'Lantern Booking Agency'")).rows[0];
  const booked = async () => (await db.query<any>("select count(*)::int as n from aire_industry_relationship where relation = 'BOOKS'")).rows[0].n;
  await run(1000);
  const cut = await item();
  assert.equal(cut.state, "QUEUED");
  assert.equal(cut.last_error_code, "SOURCE_PARTIAL_UNREAD_PAGES");
  assert.match(cut.last_error, /\/roster/);
  assert.equal((await db.query("select 1 from aire_discovery_event")).rows.length, 3, "what was read is registered");
  await db.exec("update aire_pipeline_work_item set available_at = now() where state = 'QUEUED'");
  await run();
  assert.equal((await item()).state, "SUCCEEDED");
  assert.ok(opened.includes("/roster"), opened.join(" "));
  assert.equal(await booked(), 3);
  assert.equal((await db.query("select 1 from aire_discovery_event")).rows.length, 3);
  await db.close();
});

test("a page with almost no content is looked at again after a day and then ends, neither success nor error", async () => {
  const db = await createPreviewDatabase();
  await db.query("select set_config('app.preview_role','service_role',false)");
  await db.exec("update aire_pipeline_control set paused = false, max_active_leases = 10");
  const rpc = sqlRpc((sql, params) => db.query(sql, params) as any);
  const store = new PipelineStore(rpc), resultStore = new InMemoryNexusResultStore();
  let visits = 0;
  const fetchImpl = async (input: RequestInfo | URL) => {
    if (new URL(String(input)).pathname !== "/") return new Response("", { status: 404 });
    visits += 1;
    return new Response(`<html><head><title>Quiet Lamp</title></head><body><a href="https://instagram.com/quietlamp">Instagram</a></body></html>`, { headers: { "content-type": "text/html" } });
  };
  await intakeObservation({ idempotencyKey: "thin-page-seed", originatingProduct: "prestige_nexus", observationKind: "SOURCE_URL", subjectEntityType: "ORGANISATION", subjectLabel: "Quiet Lamp",
    externalRefs: [], sourceUrl: "https://quiet-lamp.example/", sourceClass: "OFFICIAL_FIRST_PARTY_PAGE", evidenceRefs: ["seed:one"], roles: ["RECORD_LABEL"], marketScope: "GB" }, store);
  await db.exec(`update aire_pipeline_work_item set payload = payload || '{"declaredSubjectType":"RECORD_LABEL"}'::jsonb`);
  const run = () => runPipelineWorker({ store, discovery: new DiscoveryStore(rpc), industry: new IndustryStore(rpc), resultStore, workerId: "thin-page-worker", batchSize: 1, maxBatches: 1,
    executorOptions: { fetchImpl, resolveHost: async () => [{ address: "1.1.1.1", family: 4 }], sleep: async () => {} } });
  const item = async () => (await db.query<any>("select state, last_error_code, result_summary->>'reason' as reason, extract(epoch from (available_at - now())) / 3600 as hours from aire_pipeline_work_item where subject_label = 'Quiet Lamp'")).rows[0];
  await run();
  const first = await item();
  assert.equal(first.state, "QUEUED");
  assert.equal(first.last_error_code, "THIN_PAGE");
  assert.ok(Number(first.hours) > 23, String(first.hours));
  await db.exec("update aire_pipeline_work_item set available_at = now() where state = 'QUEUED'");
  await run();
  const second = await item();
  assert.equal(second.state, "NO_FURTHER_ACTION");
  assert.equal(second.reason, "PAGE_HAS_ALMOST_NO_CONTENT");
  assert.equal(visits, 2);
  await db.close();
});

test("a database failure while keeping a 404 is retried under its own reason, never as a blocked website", async () => {
  const db = await createPreviewDatabase();
  await db.query("select set_config('app.preview_role','service_role',false)");
  await db.exec("update aire_pipeline_control set paused = false, max_active_leases = 10");
  const rpc = sqlRpc((sql, params) => db.query(sql, params) as any);
  const store = new PipelineStore(rpc), resultStore = new InMemoryNexusResultStore();
  const set = resultStore.set.bind(resultStore);
  let failing = true;
  // The missing robots.txt is the first thing kept.
  resultStore.set = async (key, value) => { if (failing) { failing = false; throw new Error("invented database error"); } await set(key, value); };
  const fetchImpl = async (input: RequestInfo | URL) => {
    const { pathname } = new URL(String(input));
    return pathname === "/" || pathname === "/roster" ? new Response(pathname === "/" ? home : roster, { headers: { "content-type": "text/html" } }) : new Response("", { status: 404 });
  };
  await intakeObservation({ idempotencyKey: "storage-failure-seed", originatingProduct: "prestige_nexus", observationKind: "SOURCE_URL", subjectEntityType: "ORGANISATION", subjectLabel: "Lantern Booking Agency",
    externalRefs: [], sourceUrl: "https://lantern-agency.example/", sourceClass: "OFFICIAL_FIRST_PARTY_PAGE", evidenceRefs: ["seed:one"], roles: ["BOOKING_AGENCY"], marketScope: "GB" }, store);
  const run = () => runPipelineWorker({ store, discovery: new DiscoveryStore(rpc), industry: new IndustryStore(rpc), resultStore, workerId: "storage-worker", batchSize: 1, maxBatches: 1,
    executorOptions: { fetchImpl, resolveHost: async () => [{ address: "1.1.1.1", family: 4 }], sleep: async () => {} } });
  const item = async () => (await db.query<any>("select state, last_error_code from aire_pipeline_work_item where subject_label = 'Lantern Booking Agency'")).rows[0];
  await run();
  assert.deepEqual(await item(), { state: "QUEUED", last_error_code: "AIRE_TERMINAL_URL_HISTORY_WRITE_FAILED" });
  await db.exec("update aire_pipeline_work_item set available_at = now() where state = 'QUEUED'");
  await run();
  assert.equal((await item()).state, "SUCCEEDED");
  await db.close();
});

test("a later first attempt completes the links a dead one left out", async () => {
  const db = await createPreviewDatabase();
  await db.query("select set_config('app.preview_role','service_role',false)");
  await db.exec("update aire_pipeline_control set paused = false, max_active_leases = 10");
  const rpc = sqlRpc((sql, params) => db.query(sql, params) as any);
  const store = new PipelineStore(rpc), industry = new IndustryStore(rpc);
  const fetchImpl = async (input: RequestInfo | URL) => {
    const { pathname } = new URL(String(input));
    return pathname === "/" || pathname === "/roster" ? new Response(pathname === "/" ? home : roster, { headers: { "content-type": "text/html" } }) : new Response("", { status: 404 });
  };
  const seed = async (key: string) => {
    await intakeObservation({ idempotencyKey: key, originatingProduct: "prestige_nexus", observationKind: "SOURCE_URL", subjectEntityType: "ORGANISATION", subjectLabel: "Lantern Booking Agency",
      externalRefs: [], sourceUrl: "https://lantern-agency.example/", sourceClass: "OFFICIAL_FIRST_PARTY_PAGE", evidenceRefs: [key], roles: ["BOOKING_AGENCY"], marketScope: "GB" }, store);
    await db.exec(`update aire_pipeline_work_item set payload = payload || '{"declaredSubjectType":"BOOKING_AGENCY"}'::jsonb`);
  };
  const run = (discovery: DiscoveryStore) => runPipelineWorker({ store, discovery, industry, resultStore: new InMemoryNexusResultStore(), workerId: "links-worker", batchSize: 1, maxBatches: 1,
    executorOptions: { fetchImpl, resolveHost: async () => [{ address: "1.1.1.1", family: 4 }], sleep: async () => {} } });
  const links = async () => (await db.query<any>("select from_label, relation, to_label from aire_discovery_relationship order by 1,2,3")).rows;
  // Events are recorded, then every link fails, and the job is given up.
  const broken = new DiscoveryStore(rpc);
  broken.recordRelationship = async () => { throw new Error("invented death"); };
  await seed("links-seed-one");
  await run(broken);
  assert.deepEqual(await links(), []);
  // The same source read again by a job that knows nothing of the dead one: a first attempt, so nothing says resume.
  await db.exec("update aire_pipeline_work_item set state = 'QUEUED', attempt_count = 0, checkpoint = null, result_ref = null, available_at = now() where subject_label = 'Lantern Booking Agency'");
  await run(new DiscoveryStore(rpc));
  const rows = await links();
  assert.ok(rows.filter((row) => row.relation === "OCCURS_AT").length === 3, JSON.stringify(rows));
  await db.close();
});

test("a source known only by a web address or a menu label takes the name its page states", async () => {
  const db = await createPreviewDatabase();
  await db.query("select set_config('app.preview_role','service_role',false)");
  await db.exec("update aire_pipeline_control set paused = false, max_active_leases = 10");
  const rpc = sqlRpc((sql, params) => db.query(sql, params) as any);
  const store = new PipelineStore(rpc);
  const html = `<html><head><title>Lantern Booking Agency</title><meta property="og:site_name" content="Lantern Booking Agency"></head><body><h1>Lantern Booking Agency</h1><p>${"We book invented bands into invented rooms across the county. ".repeat(6)}</p></body></html>`;
  const fetchImpl = async (input: RequestInfo | URL) => new URL(String(input)).pathname === "/" ? new Response(html, { headers: { "content-type": "text/html" } }) : new Response("", { status: 404 });
  await intakeObservation({ idempotencyKey: "label-seed", originatingProduct: "prestige_nexus", observationKind: "SOURCE_URL", subjectEntityType: "ORGANISATION", subjectLabel: "About Us",
    externalRefs: [], sourceUrl: "https://lantern-agency.example/", sourceClass: "OFFICIAL_FIRST_PARTY_PAGE", evidenceRefs: ["seed:label"], roles: ["BOOKING_AGENCY"], marketScope: "GB" }, store);
  await db.exec(`update aire_pipeline_work_item set payload = payload || '{"declaredSubjectType":"BOOKING_AGENCY"}'::jsonb`);
  await runPipelineWorker({ store, discovery: new DiscoveryStore(rpc), industry: new IndustryStore(rpc), resultStore: new InMemoryNexusResultStore(), workerId: "label-worker", batchSize: 1, maxBatches: 1,
    executorOptions: { fetchImpl, resolveHost: async () => [{ address: "1.1.1.1", family: 4 }], sleep: async () => {} } });
  const rows = (await db.query<any>("select label, aliases from aire_industry_entity")).rows;
  assert.deepEqual(rows, [{ label: "Lantern Booking Agency", aliases: [] }]);
  await db.close();
});

test("a continued read takes a calendar feed left unread, before or after the cut, as a feed", async () => {
  const feed = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nSUMMARY:Invented night\r\nDTSTART:20270301T200000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
  const withFeed = home.replace("</body>", `<a href="/events.ics">Calendar</a></body>`);
  assert.notEqual(withFeed, home);
  for (const slowPath of ["/", "/events.ics"]) {
    const db = await createPreviewDatabase();
    await db.query("select set_config('app.preview_role','service_role',false)");
    await db.exec("update aire_pipeline_control set paused = false, max_active_leases = 10");
    const rpc = sqlRpc((sql, params) => db.query(sql, params) as any);
    const store = new PipelineStore(rpc), resultStore = new InMemoryNexusResultStore();
    let slow = true;
    const fetchImpl = async (input: RequestInfo | URL) => {
      const { pathname } = new URL(String(input));
      if (pathname === "/robots.txt") return new Response("", { status: 404 });
      // The time runs out while this one is fetched.
      if (pathname === slowPath && slow) { slow = false; await new Promise((done) => setTimeout(done, 1500)); }
      if (pathname === "/events.ics") return new Response(feed, { headers: { "content-type": "text/calendar" } });
      return pathname === "/" || pathname === "/roster" ? new Response(pathname === "/" ? withFeed : roster, { headers: { "content-type": "text/html" } }) : new Response("", { status: 404 });
    };
    await intakeObservation({ idempotencyKey: "feed-seed", originatingProduct: "prestige_nexus", observationKind: "SOURCE_URL", subjectEntityType: "ORGANISATION", subjectLabel: "Lantern Booking Agency",
      externalRefs: [], sourceUrl: "https://lantern-agency.example/", sourceClass: "OFFICIAL_FIRST_PARTY_PAGE", evidenceRefs: ["seed:one"], roles: ["BOOKING_AGENCY"], marketScope: "GB" }, store);
    await db.exec(`update aire_pipeline_work_item set payload = payload || '{"declaredSubjectType":"BOOKING_AGENCY"}'::jsonb`);
    const run = (longestReadMs?: number) => runPipelineWorker({ store, discovery: new DiscoveryStore(rpc), industry: new IndustryStore(rpc), resultStore, workerId: "feed-worker", batchSize: 1, maxBatches: 1, longestReadMs,
      executorOptions: { fetchImpl, resolveHost: async () => [{ address: "1.1.1.1", family: 4 }], sleep: async () => {} } });
    const item = async () => (await db.query<any>("select state, last_error_code, last_error from aire_pipeline_work_item where subject_label = 'Lantern Booking Agency'")).rows[0];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await run(attempt === 0 ? 1000 : undefined);
      await db.exec("update aire_pipeline_work_item set available_at = now() where state = 'QUEUED'");
    }
    const ended = await item();
    assert.equal(ended.state, "SUCCEEDED", `${slowPath}: ${JSON.stringify(ended)}`);
    await db.close();
  }
});

test("a browser render left out for lack of time is recorded as not read", async () => {
  const shell = `<html><head><title>Lantern Hall</title></head><body><div id="root"></div><noscript>You need to enable JavaScript to run this app.</noscript><script src="/static/js/main.abc123.js"></script></body></html>`;
  let lost = false, rendered = 0;
  const crawl = await crawlVerifiedSource({ verifiedUrl: "https://lantern-hall.example/", requestedExtractors: ["IDENTITY"], budget: { maxPages: 2, maxRequests: 6, maxBytesPerResponse: 1_000_000, maxRedirects: 2, maxRetries: 0, timeoutMs: 8000, minRequestDelayMs: 0 },
    claimLost: () => lost, renderAdapter: { render: async () => { rendered += 1; return { finalUrl: "https://lantern-hall.example/", html: shell }; } } as any,
    fetchImpl: async (input: RequestInfo | URL) => { const { pathname } = new URL(String(input)); if (pathname === "/robots.txt") return new Response("", { status: 404 }); lost = true; return new Response(shell, { headers: { "content-type": "text/html" } }); },
    resolveHost: async () => [{ address: "1.1.1.1", family: 4 }], sleep: async () => {} });
  assert.equal(rendered, 0);
  assert.deepEqual(crawl.stats.unreadPages, ["https://lantern-hall.example/"]);
  assert.equal(crawl.stats.status, "PARTIAL");
});
