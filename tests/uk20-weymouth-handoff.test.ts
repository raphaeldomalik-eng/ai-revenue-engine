import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
// @ts-expect-error plain ESM module without type declarations
import { WEYMOUTH, OCEAN_ROOM_CAPACITY_SENTENCE, buildWeymouthHandoff } from '../scripts/uk20/weymouth-handoff.mjs';

const envelopeRaw = readFileSync(new URL('./fixtures/uk20/weymouth-ordinal15-signed-envelope.json', import.meta.url), 'utf8');
const handoff = JSON.parse(readFileSync(new URL('./fixtures/uk20/weymouth-ordinal15-handoff.json', import.meta.url), 'utf8'));
const envelope = JSON.parse(envelopeRaw);
const sha = (v: Buffer | string) => createHash('sha256').update(v).digest('hex');

test('signed Weymouth envelope is pinned, valid and carries exactly the handoff fields', () => {
  assert.equal(sha(Buffer.from(envelopeRaw, 'utf8')), 'e1494db5a978ed4185a196e47cbc64c240ac9b30c60c3f6af64f1b5edb307c98');
  const key = createPublicKey(envelope.publicSigningKey);
  assert.equal(sha(key.export({ type: 'spki', format: 'der' })), '49333d1997ef53b6f6ca65491bc65d6af4128c75c2b6f114f1b8cee8a2683257');
  assert.equal(verify(null, Buffer.from(JSON.stringify(envelope.payload)), key, Buffer.from(envelope.signature, 'base64')), true);
  assert.deepEqual(envelope.payload.fields, handoff);
  assert.equal(envelope.payload.ordinal, 15);
  assert.equal(envelope.payload.parentProof.originalReceiptSha256, WEYMOUTH.sourceReceiptSha256);
  assert.deepEqual(envelope.payload.parentProof.pages, WEYMOUTH.pages);
  assert.deepEqual(envelope.payload.safety, { publication: false, outreach: false, contactRouting: false, providerCalls: 0 });
});

test('every handoff field cites a retained page hash and AIRE evidence ref', () => {
  const fields = [handoff.description, ...handoff.spaces, ...handoff.capacities, ...handoff.facilities];
  for (const field of fields) {
    const page = WEYMOUTH.pages.find((p: { url: string }) => p.url === field.sourceUrl);
    assert.ok(page, `unretained page ${field.sourceUrl}`);
    assert.equal(field.pageSha256, page.sha256);
    assert.equal(field.observedAt, page.observedAt);
    assert.ok(field.evidenceRef.startsWith(`source:${page.sha256}:`));
  }
  assert.deepEqual(
    handoff.capacities.map((c: { space: string; layout: string; count: number }) => [c.space, c.layout, c.count]),
    [['Ocean Room', 'seated', 350], ['Ocean Room', 'standing', 600]],
  );
  assert.equal(handoff.heldContacts.length, 0);
});

test('builder rejects a receipt whose retained values differ', () => {
  const ocean = WEYMOUTH.pages[2].sha256;
  const home = WEYMOUTH.pages[0].sha256;
  const receipt = {
    number: 15,
    listingId: WEYMOUTH.listingId,
    extracted: {
      identityFacts: [{ fieldName: 'siteDescription', sourceUrl: WEYMOUTH.pages[0].url, value: 'x', evidenceRef: `source:${home}:identity:d804c62601dac03e` }],
      venueFacts: [
        { fieldName: 'spaces', value: 'Ocean Room', evidenceRef: `source:${ocean}:venue:c37a4e4cfa500031` },
        { fieldName: 'capacity', value: { layout: 'seated', count: 340 }, evidenceRef: `source:${ocean}:venue:e3a35ac4fe947004` },
      ],
    },
  };
  assert.throws(() => buildWeymouthHandoff(receipt), /RETAINED_FIELD_MISMATCH/);
  assert.match(OCEAN_ROOM_CAPACITY_SENTENCE, /Ocean Room is approximately 350 .* standing non-seated event 600/);
});
