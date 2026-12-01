// Isolated-Test handoff of UK-20 ordinal 15 (Weymouth Pavilion) from AIRE to
// the Resources Staging draft writer, authenticated by this workflow's GitHub
// OIDC identity. Proves negative gates, the draft write, the rendered private
// page and an idempotent replay. Runs only inside the scoped GitHub workflow.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const origin = process.env.WEYMOUTH_PREVIEW_ORIGIN;
assert.match(origin ?? '', /^https:\/\/event-project-public-next-preview-[a-z0-9]{9}-event-suite-team\.vercel\.app$/);
const pageUrl = `${origin}/resources-v2/preview/venues/uk20-test/retained-15-e47eb64d`;
const writerUrl = `${origin}/api/resources-v2/internal/uk20-weymouth-receipt-writer`;
const audience = 'urn:prestige:uk20-weymouth-resources-writer-test:v1';

const envelopeRaw = readFileSync('tests/fixtures/uk20/weymouth-ordinal15-signed-envelope.json', 'utf8');
const handoff = JSON.parse(readFileSync('tests/fixtures/uk20/weymouth-ordinal15-handoff.json', 'utf8'));
const envelopeSha256 = createHash('sha256').update(Buffer.from(envelopeRaw, 'utf8')).digest('hex');
assert.equal(envelopeSha256, 'e1494db5a978ed4185a196e47cbc64c240ac9b30c60c3f6af64f1b5edb307c98');

const selection = {
  cohort: 'ENR16-UK20-20261120',
  target: 'ENR16-UK20-20261120-isolated-test',
  ordinal: 15,
  listingId: 'e47eb64d-a6dc-4e28-80de-94d7c31aea08',
  signedSha256: envelopeSha256,
};
const payload = { selection, signedEnvelopeRaw: envelopeRaw, handoff };

async function readPage() {
  const res = await fetch(pageUrl, { redirect: 'manual', signal: AbortSignal.timeout(20000) });
  const html = await res.text();
  return {
    status: res.status,
    robots: res.headers.get('x-robots-tag') ?? '',
    vercelId: res.headers.get('x-vercel-id') ?? '',
    html,
    has: {
      oceanRoom: html.includes('Ocean Room'),
      seated350: html.includes('350'),
      standing600: html.includes('600'),
      description: html.includes('We can accommodate large or small events all year round.'),
      boxOfficeEmail: html.includes('boxoffice@weymouthpavilion.com'),
      personalEmail: /(phil|carly|harry)@weymouthpavilion\.com/.test(html),
    },
  };
}

function send(body, token) {
  return fetch(writerUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
    redirect: 'manual',
    signal: AbortSignal.timeout(30000),
  });
}

const before = await readPage();
assert.equal(before.status, 200, `BEFORE page HTTP ${before.status}`);
assert(before.robots.includes('noindex'), 'BEFORE page must be noindex');

const issuer = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL);
assert.equal(issuer.protocol, 'https:');
issuer.searchParams.set('audience', audience);
const issued = await fetch(issuer, {
  headers: { authorization: `Bearer ${process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
  redirect: 'error',
  signal: AbortSignal.timeout(10000),
});
assert.equal(issued.status, 200, 'GitHub OIDC issuance failed');
const { value: token } = await issued.json();

const guest = await send(payload, null);
assert.equal(guest.status, 401, `guest gate ${guest.status}`);
const wrongVenue = await send({ ...payload, selection: { ...selection, ordinal: 18 } }, token);
assert.equal(wrongVenue.status, 409, `wrong-venue gate ${wrongVenue.status}`);
const tampered = await send({ ...payload, signedEnvelopeRaw: envelopeRaw.replace('"count": 600', '"count": 900') }, token);
assert.equal(tampered.status, 409, `tampered-receipt gate ${tampered.status}`);
const alteredValue = structuredClone(handoff);
alteredValue.capacities[0].count = 351;
const altered = await send({ ...payload, handoff: alteredValue }, token);
assert.equal(altered.status, 409, `altered-value gate ${altered.status}`);

const first = await send(payload, token);
const firstBody = await first.json();
assert.equal(first.status, 200, `write failed ${first.status} ${JSON.stringify(firstBody)}`);
assert.equal(firstBody.publicationState, 'draft');
assert.equal(firstBody.databaseProjectRef, 'pkrfgcqfnidvaympcywq');
assert.equal(firstBody.relayEmail, null);
assert.equal(firstBody.photosAttached, 0);
const freshWrite = firstBody.replayIdempotent === false;
if (freshWrite) {
  assert.equal(firstBody.written.spaces, 1);
  assert.equal(firstBody.written.capacities, 2);
  assert.equal(firstBody.written.facts, 2);
  assert.equal(firstBody.written.description, true);
}

const after = await readPage();
assert.equal(after.status, 200, `AFTER page HTTP ${after.status}`);
assert(after.robots.includes('noindex'), 'AFTER page must be noindex');
for (const key of ['oceanRoom', 'seated350', 'standing600', 'description']) assert(after.has[key], `AFTER page missing ${key}`);
assert(!after.has.personalEmail, 'AFTER page leaked a personal email');

const replay = await send(payload, token);
const replayBody = await replay.json();
assert.equal(replay.status, 200, `replay failed ${replay.status}`);
assert.equal(replayBody.replayIdempotent, true, `replay wrote rows: ${JSON.stringify(replayBody.written)}`);
assert.equal(replayBody.stateSummary.spaceCount, firstBody.stateSummary.spaceCount);
assert.equal(replayBody.stateSummary.capacityCount, firstBody.stateSummary.capacityCount);
assert.equal(replayBody.stateSummary.evidenceCount, firstBody.stateSummary.evidenceCount);

const strip = ({ html, ...rest }) => ({ ...rest, htmlBytes: html.length });
console.log(JSON.stringify({
  proof: 'UK20_WEYMOUTH_ORDINAL15_HOSTED_HANDOFF_PASSED',
  runId: process.env.GITHUB_RUN_ID,
  pageUrl,
  writerUrl,
  gates: { guest: guest.status, wrongVenue: wrongVenue.status, tamperedReceipt: tampered.status, alteredValue: altered.status },
  before: strip(before),
  first: { status: first.status, freshWrite, ...firstBody },
  after: strip(after),
  replay: { status: replay.status, replayIdempotent: replayBody.replayIdempotent, written: replayBody.written, stateSummary: replayBody.stateSummary },
}, null, 2));
