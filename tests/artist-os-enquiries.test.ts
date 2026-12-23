// Sales enquiries from artistos.co.uk/contact: who may call, what is recorded, duplicates, limits and what Prestige Intelligence sees.
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { PGlite } from "@electric-sql/pglite";
import { asMember, asService, createPreviewDatabase, operatorId, receiveScenario } from "../scripts/lead-preview/database.ts";
import { ARTIST_OS_CALLER, ARTIST_OS_CONTRACT, artistOsPayload, handleArtistOsEnquiry } from "../src/incoming-leads/artist-os-receiver.ts";
import { shapeIntakeAggregate } from "../src/incoming-leads/intelligence-aggregate.ts";
import type { PipelineRpc } from "../src/pipeline/store.ts";
import { createVercelOidcVerifier, VERCEL_TEAM } from "../src/security/vercel-oidc.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const stranger = generateKeyPairSync("rsa", { modulusLength: 2048 });
const NOW = Date.parse("2026-12-23T12:00:00Z");
const issuer = `https://oidc.vercel.com/${VERCEL_TEAM.slug}`;
const claims = (extra: Record<string, unknown> = {}) => ({
  iss: issuer, aud: `https://vercel.com/${VERCEL_TEAM.slug}`, owner_id: VERCEL_TEAM.id, project_id: ARTIST_OS_CALLER.projectId, environment: "production",
  nbf: NOW / 1000 - 60, exp: NOW / 1000 + 600, ...extra,
});
const token = (payload: Record<string, unknown> = claims(), key: KeyObject = privateKey, header: Record<string, unknown> = { alg: "RS256", kid: "k1", typ: "JWT" }) => {
  const input = [header, payload].map((p) => Buffer.from(JSON.stringify(p)).toString("base64url")).join(".");
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), key).toString("base64url")}`;
};
const verifier = (fetched: string[] = [], now = () => NOW) => createVercelOidcVerifier({ now, fetchImpl: (async (url: string) => {
  fetched.push(url);
  return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1" }] });
}) as unknown as typeof fetch });

const enquiry = { name: "Synthetic Manager", email: "Manager@artist-os.invalid", organisation: "Synthetic Artist", type: "connected", website: "", goal: "A synthetic website and career tools.", details: "" };
const message = (extra: Record<string, unknown> = {}, fields: Record<string, unknown> = {}) => ({
  contractVersion: ARTIST_OS_CONTRACT, submissionId: randomUUID(), privacyNoticeVersion: "artistos-enquiry-2026-12-23",
  attribution: { source: "linkedin", medium: "social", campaign: "winter-launch", clickIdType: "gclid", unexpected: "dropped" }, enquiry: { ...enquiry, ...fields }, ...extra,
});
const post = (body: unknown, bearer: string | null = token()) => new Request("https://aire.test/api/integrations/artist-os/enquiries", {
  method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
});
const rpcFor = (db: PGlite): PipelineRpc => (fn, args) => asService(db, async (tx) => (await tx.query(`select * from public.${fn}($1::jsonb)`, [JSON.stringify(Object.values(args)[0])])).rows);
const send = async (rpc: PipelineRpc | null, body: unknown, bearer?: string | null) => {
  const r = await handleArtistOsEnquiry(post(body, bearer), { verifyCaller: verifier(), rpc });
  return { status: r.status, body: await r.json() as any };
};

test("only the Artist OS Production deployment's own valid token is accepted", async () => {
  const check = verifier();
  const outcome = async (t: string | null) => { const r = await check(t, ARTIST_OS_CALLER); return r.ok ? "ok" : r.code; };
  assert.equal(await outcome(token()), "ok");
  assert.equal(await outcome(token(claims({ iss: "https://oidc.vercel.com" }))), "ok", "Vercel's global issuer");
  assert.equal(await outcome(null), "OIDC_TOKEN_REQUIRED");
  assert.equal(await outcome("a.b.c"), "OIDC_TOKEN_INVALID");
  assert.equal(await outcome(token(claims(), stranger.privateKey)), "OIDC_TOKEN_INVALID", "signed by someone else");
  assert.equal(await outcome(token(claims(), privateKey, { alg: "none", kid: "k1" })), "OIDC_TOKEN_INVALID");
  assert.equal(await outcome(token(claims(), privateKey, { alg: "HS256", kid: "k1" })), "OIDC_TOKEN_INVALID");
  assert.equal(await outcome(token(claims(), privateKey, { alg: "RS256", kid: "other" })), "OIDC_TOKEN_INVALID");
  assert.equal(await outcome(token(claims({ iss: "https://evil.example" }))), "OIDC_TOKEN_INVALID");
  assert.equal(await outcome(token(claims({ aud: "https://vercel.com/other-team" }))), "OIDC_TOKEN_INVALID");
  assert.equal(await outcome(token(claims({ exp: NOW / 1000 - 120 }))), "OIDC_TOKEN_INVALID", "expired");
  assert.equal(await outcome(token(claims({ exp: undefined }))), "OIDC_TOKEN_INVALID", "no expiry");
  assert.equal(await outcome(token(claims({ nbf: NOW / 1000 + 600 }))), "OIDC_TOKEN_INVALID", "not valid yet");
  assert.equal(await outcome(token(claims({ environment: "preview" }))), "OIDC_CALLER_NOT_ALLOWED");
  assert.equal(await outcome(token(claims({ project_id: "prj_other" }))), "OIDC_CALLER_NOT_ALLOWED");
  assert.equal(await outcome(token(claims({ owner_id: "team_other" }))), "OIDC_CALLER_NOT_ALLOWED");
  // a token whose claims were changed after signing
  const [h, , s] = token().split(".");
  assert.equal(await outcome(`${h}.${Buffer.from(JSON.stringify(claims({ project_id: "prj_x" }))).toString("base64url")}.${s}`), "OIDC_TOKEN_INVALID");
});

test("signing keys come only from Vercel, are cached, and an unknown key id cannot cause a request flood", async () => {
  const fetched: string[] = [];
  let at = NOW;
  const check = verifier(fetched, () => at);
  await check(token(claims({ iss: "https://evil.example" })), ARTIST_OS_CALLER);
  assert.deepEqual(fetched, []);
  for (let i = 0; i < 3; i++) await check(token(), ARTIST_OS_CALLER);
  for (let i = 0; i < 3; i++) await check(token(claims(), privateKey, { alg: "RS256", kid: `x${i}` }), ARTIST_OS_CALLER);
  assert.deepEqual(fetched, [`${issuer}/.well-known/jwks`]);
  at += 31_000;
  await check(token(claims(), privateKey, { alg: "RS256", kid: "rotated" }), ARTIST_OS_CALLER);
  assert.equal(fetched.length, 2, "a rotated key is picked up");
  const down = createVercelOidcVerifier({ now: () => NOW, fetchImpl: (async () => new Response("", { status: 500 })) as unknown as typeof fetch });
  assert.deepEqual(await down(token(), ARTIST_OS_CALLER), { ok: false, code: "OIDC_KEYS_UNAVAILABLE" });
});

test("incomplete, oversized or off-contract enquiries never reach the database", async () => {
  let calls = 0;
  const rpc: PipelineRpc = async () => { calls++; return []; };
  for (const fields of [{ name: " " }, { email: "nope" }, { organisation: "" }, { goal: "short" }, { type: "booking" }, { type: "constructor" }, { goal: "x".repeat(2001) }, { website: 4 }]) {
    assert.equal((await send(rpc, message({}, fields))).status, 422, JSON.stringify(fields));
  }
  for (const extra of [{ contractVersion: "x" }, { submissionId: "1" }, { privacyNoticeVersion: "" }, { enquiry: null }]) assert.equal((await send(rpc, message(extra))).status, 422);
  assert.equal((await send(rpc, "{")).status, 400);
  assert.equal((await send(rpc, message({ padding: "x".repeat(41_000) }))).status, 413);
  assert.equal((await send(rpc, message(), null)).status, 401);
  assert.equal((await send(rpc, message(), token(claims({ environment: "preview" })))).status, 403);
  assert.equal(calls, 0);
  assert.equal((await send(null, message())).status, 503);
  // nothing that was not confirmed as recorded is ever reported as accepted
  assert.equal((await send(async () => [], message())).status, 502);
  assert.equal((await send(async () => { throw new Error("connection lost"); }, message())).status, 502);
  assert.deepEqual(artistOsPayload(message())!.attribution, { source: "linkedin", medium: "social", campaign: "winter-launch", clickIdType: "gclid" });
});

test("an enquiry is recorded once, shown to operators, counted for Prestige Intelligence and triggers no outreach", async () => {
  const db = await createPreviewDatabase();
  try {
    const rpc = rpcFor(db);
    const one = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0];
    await receiveScenario(db); // an Event Suite lead, to show the two products stay apart
    await db.query("insert into accounts(name, source) values ('Synthetic Artist', 'fixture')");
    const accounts = (await one<{ n: number }>("select count(*)::int n from accounts")).n;

    const first = message();
    const created = await send(rpc, first);
    assert.equal(created.status, 200);
    assert.equal(created.body.status, "accepted");
    assert.equal(created.body.outcome, "created");
    assert.match(created.body.reference, /^AOS-[0-9A-F]{8}$/);

    const s = await one<any>("select * from incoming_submissions where source_system = 'artist_os'");
    assert.equal(`AOS-${s.id.slice(0, 8).toUpperCase()}`, created.body.reference);
    assert.equal(s.product_code, "artist-os");
    assert.equal(s.source_category, "TALK_TO_SALES");
    assert.equal(s.processing_state, "PROCESSED");
    assert.equal(s.consent_state, "NOT_REQUESTED");
    assert.equal(s.campaign_identifier, "winter-launch");
    assert.equal(s.original_payload.goal, enquiry.goal);
    const lead = await one<any>("select * from incoming_leads where product_code = 'artist-os'");
    assert.equal(lead.stage, "NEW");
    assert.equal(lead.lead_classification, "NEEDS_REVIEW");
    assert.equal(lead.account_id, null, "a typed organisation name is not proof of who they are");
    assert.equal(lead.identity_review_state, "UNRESOLVED");
    assert.equal(lead.product_opportunity_id, null);
    assert.equal((await one<{ n: number }>("select count(*)::int n from accounts")).n, accounts);
    assert.equal((await one<{ n: number }>("select count(*)::int n from activities where incoming_submission_id = $1", [s.id])).n, 1);
    const seen = await asMember(db, operatorId, (tx) => tx.query("select id from incoming_leads where product_code = 'artist-os'"));
    assert.equal(seen.rows.length, 1, "an operator can see it");

    // The same request again, and the same enquiry sent again from a fresh page.
    const retry = await send(rpc, first);
    assert.deepEqual([retry.body.outcome, retry.body.reference], ["retry", created.body.reference]);
    const repeat = await send(rpc, message({}, { email: " manager@artist-os.invalid " }));
    assert.deepEqual([repeat.body.outcome, repeat.body.reference], ["repeat", created.body.reference]);
    assert.equal((await send(rpc, message({ submissionId: first.submissionId }, { goal: "Something else entirely." }))).status, 409);
    assert.equal((await one<{ n: number }>("select count(*)::int n from incoming_submissions where source_system = 'artist_os'")).n, 1);

    // A different enquiry from the same person joins the same lead, up to the daily limit.
    for (let i = 2; i <= 5; i++) assert.equal((await send(rpc, message({}, { goal: `A different synthetic goal ${i}.` }))).body.outcome, "created");
    assert.equal((await send(rpc, message({}, { goal: "One too many synthetic goals." }))).status, 429);
    const after = await one<any>("select activity_count, stage from incoming_leads where product_code = 'artist-os'");
    assert.deepEqual([after.activity_count, after.stage], [5, "REVIEWING"]);

    // Members and the public cannot call the function themselves.
    await assert.rejects(asMember(db, operatorId, (tx) => tx.query("select * from ingest_artist_os_sales_enquiry('{}'::jsonb)")), /permission denied/);

    const day = new Date().toISOString().slice(0, 10);
    const raw = (await db.query<any>("select aire_intake_aggregate($1::jsonb) a", [JSON.stringify({ from: day, to: day })])).rows[0].a;
    const shaped = shapeIntakeAggregate(raw, day, day);
    const counts = (rows: { key: string; count: number }[]) => Object.fromEntries(rows.map((r) => [r.key, r.count]));
    assert.deepEqual(counts(shaped.submissions.byProductCode!), { "artist-os": 5, "event-suite": 1 });
    assert.deepEqual(counts(shaped.submissions.byRegistrationType), { sales_enquiry: 5, demo_request: 1 });
    assert.equal(counts(shaped.submissions.byUtmCampaign)["winter-launch"], 5);
    assert.equal(JSON.stringify(shaped).includes("artist-os.invalid"), false);
    delete raw.submissions.byProductCode; // before the migration
    assert.equal("byProductCode" in shapeIntakeAggregate(raw, day, day).submissions, false);
  } finally {
    await db.close();
  }
});

test("the hourly limit holds across senders, and the rollback removes the function and keeps the records", async () => {
  const db = await createPreviewDatabase();
  try {
    const rpc = rpcFor(db);
    for (let i = 0; i < 60; i++) assert.equal((await send(rpc, message({}, { email: `person${i}@artist-os.invalid` }))).status, 200);
    assert.equal((await send(rpc, message({}, { email: "late@artist-os.invalid" }))).status, 429);
    await db.exec(await readFile("release/rollback/artist-os-sales-enquiries-rollback.sql", "utf8"));
    assert.equal((await db.query<any>("select to_regprocedure('public.ingest_artist_os_sales_enquiry(jsonb)')::text f")).rows[0].f, null);
    assert.equal((await db.query<any>("select count(*)::int n from incoming_submissions where source_system = 'artist_os'")).rows[0].n, 60);
    const day = new Date().toISOString().slice(0, 10);
    const raw = (await db.query<any>("select aire_intake_aggregate($1::jsonb) a", [JSON.stringify({ from: day, to: day })])).rows[0].a;
    assert.equal(raw.submissions.total, 60);
    assert.equal("byProductCode" in raw.submissions, false);
  } finally {
    await db.close();
  }
});
