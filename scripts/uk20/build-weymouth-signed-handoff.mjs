// Builds the signed AIRE retained-source handoff for UK-20 ordinal 15
// (Weymouth Pavilion) from the original 20 Nov 2026 direct-source receipt.
// No network access: every value is taken from retained, hash-bound evidence.
//
// Usage: node scripts/uk20/build-weymouth-signed-handoff.mjs <path-to-15.json>
// The Ed25519 Test signing key is generated in memory and never persisted;
// the Resources writer pins the resulting signer and envelope digests.
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildWeymouthHandoff, WEYMOUTH } from './weymouth-handoff.mjs';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

const receiptPath = process.argv[2];
if (!receiptPath) throw new Error('Usage: build-weymouth-signed-handoff.mjs <15.json>');
const receiptBytes = readFileSync(receiptPath);
if (sha256(receiptBytes) !== WEYMOUTH.sourceReceiptSha256) throw new Error('RETAINED_RECEIPT_HASH_MISMATCH');

const receipt = JSON.parse(receiptBytes.toString('utf8'));
const handoff = buildWeymouthHandoff(receipt);

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const payload = {
  type: 'AIRE_RETAINED_SOURCE_FIELDS_TEST_RECEIPT_V1',
  provenance: 'TEST_RETAINED_SOURCE_IMPORT',
  target: WEYMOUTH.target,
  purpose: 'ISOLATED_TEST_DRAFT_ENRICHMENT',
  cohort: WEYMOUTH.cohort,
  ordinal: WEYMOUTH.ordinal,
  issuedAt: '2026-12-01T00:00:00.000Z',
  subject: { listingId: WEYMOUTH.listingId, canonicalVenueId: WEYMOUTH.canonicalVenueId, name: WEYMOUTH.venueName },
  parentProof: {
    manifestSha256: WEYMOUTH.manifestSha256,
    originalReceiptSha256: WEYMOUTH.sourceReceiptSha256,
    pages: WEYMOUTH.pages,
  },
  fields: handoff,
  image: { realRightsCleared: false, fetchAuthorized: false },
  safety: { publication: false, outreach: false, contactRouting: false, providerCalls: 0 },
};
const envelope = {
  payload,
  signature: sign(null, Buffer.from(JSON.stringify(payload)), privateKey).toString('base64'),
  publicSigningKey: publicKey.export({ type: 'spki', format: 'pem' }),
};
const envelopeRaw = JSON.stringify(envelope, null, 2) + '\n';

const out = fileURLToPath(new URL('../../tests/fixtures/uk20/', import.meta.url));
writeFileSync(out + 'weymouth-ordinal15-signed-envelope.json', envelopeRaw);
writeFileSync(out + 'weymouth-ordinal15-handoff.json', JSON.stringify(handoff, null, 2) + '\n');
console.log(JSON.stringify({
  envelopeSha256: sha256(Buffer.from(envelopeRaw, 'utf8')),
  signerSha256: sha256(publicKey.export({ type: 'spki', format: 'der' })),
  handoffSha256: sha256(JSON.stringify(handoff)),
}, null, 2));
