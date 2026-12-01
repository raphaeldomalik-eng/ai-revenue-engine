// Pure mapping from the retained UK-20 ordinal 15 direct-source receipt to the
// field-level Resources handoff. Every field keeps its source page, page hash,
// observation time and original AIRE evidence reference.

export const WEYMOUTH = Object.freeze({
  cohort: 'ENR16-UK20-20261120',
  target: 'ENR16-UK20-20261120-isolated-test',
  ordinal: 15,
  listingId: 'e47eb64d-a6dc-4e28-80de-94d7c31aea08',
  canonicalVenueId: '96ae57f8-6859-5c4d-ad03-25ac9dc9f454',
  venueName: 'Weymouth Pavilion',
  officialUrl: 'https://weymouthpavilion.com/',
  manifestSha256: '3944a9fbcedbdfc64d441c5729c5f2245bd97665a02a270f98493ab4bc5f8eff',
  sourceReceiptSha256: '35b75986a06bda32e46801f326c3c446bc12ec012a61a861cfa44105e185f147',
  pages: Object.freeze([
    { url: 'https://weymouthpavilion.com/', sha256: '47624cfcf21e33a482e0cece65b4fd36c5a246c4c1ced9698d1a02060333df72', observedAt: '2026-11-20T13:27:02.925Z' },
    { url: 'https://weymouthpavilion.com/your-visit/contact-us/', sha256: '8e694f865bce3f2a6ce4a6b5ce4e205778055f26f71ed35af5c25d62053dc16c', observedAt: '2026-11-20T13:27:04.399Z' },
    { url: 'https://weymouthpavilion.com/weddings-events/ocean-room/', sha256: 'e3e7866dfbd5ff65d22d6b669b6fa04ac7edcc597bff7f8a465aab00dd2313c2', observedAt: '2026-11-20T13:27:06.954Z' },
    { url: 'https://weymouthpavilion.com/your-visit/', sha256: 'ecf622e7cf30751fe0c4ba69f002ec29b2bbfce21d28cfc06640001401af64b5', observedAt: '2026-11-20T13:27:07.376Z' },
  ]),
});

// Exact retained Ocean Room page sentence. It names the room, which binds the
// two extracted counts (whose space was dropped by the original extractor).
export const OCEAN_ROOM_CAPACITY_SENTENCE =
  'The capacity for a fully seated event in the Ocean Room is approximately 350 or for a standing non-seated event 600.';

const ref = (pageSha, kind, id) => `source:${pageSha}:${kind}:${id}`;

function page(url) {
  const found = WEYMOUTH.pages.find((p) => p.url === url);
  if (!found) throw new Error(`UNRETAINED_PAGE:${url}`);
  return { sourceUrl: found.url, observedAt: found.observedAt, pageSha256: found.sha256 };
}

function pick(list, evidenceRef, check) {
  const item = (list ?? []).find((entry) => entry.evidenceRef === evidenceRef);
  if (!item || !check(item)) throw new Error(`RETAINED_FIELD_MISMATCH:${evidenceRef}`);
  return item;
}

export function buildWeymouthHandoff(receipt) {
  if (receipt?.number !== WEYMOUTH.ordinal || receipt?.listingId !== WEYMOUTH.listingId) {
    throw new Error('RETAINED_RECEIPT_SUBJECT_MISMATCH');
  }
  const { identityFacts, venueFacts } = receipt.extracted ?? {};
  const home = page('https://weymouthpavilion.com/');
  const ocean = page('https://weymouthpavilion.com/weddings-events/ocean-room/');

  const descriptionRef = ref(home.pageSha256, 'identity', 'd804c62601dac03e');
  const description = pick(identityFacts, descriptionRef, (f) => f.fieldName === 'siteDescription' && f.sourceUrl === home.sourceUrl);

  const spaceRef = ref(ocean.pageSha256, 'venue', 'c37a4e4cfa500031');
  pick(venueFacts, spaceRef, (f) => f.fieldName === 'spaces' && f.value === 'Ocean Room');

  const seatedRef = ref(ocean.pageSha256, 'venue', 'e3a35ac4fe947004');
  pick(venueFacts, seatedRef, (f) => f.value?.layout === 'seated' && f.value?.count === 350);
  const standingRef = ref(ocean.pageSha256, 'venue', '17e37b9f5c24944e');
  pick(venueFacts, standingRef, (f) => f.value?.layout === 'standing' && f.value?.count === 600);

  const stagingRef = ref(ocean.pageSha256, 'venue', 'c8a712f4ff8ccd99');
  const staging = pick(venueFacts, stagingRef, (f) => f.fieldName === 'staging');
  const soundRef = ref(ocean.pageSha256, 'venue', 'ab5956ab249e9788');
  const sound = pick(venueFacts, soundRef, (f) => f.fieldName === 'sound');

  return {
    description: { text: description.value, ...home, evidenceRef: descriptionRef },
    spaces: [{ name: 'Ocean Room', ...ocean, evidenceRef: spaceRef }],
    capacities: [
      { space: 'Ocean Room', layout: 'seated', count: 350, statement: OCEAN_ROOM_CAPACITY_SENTENCE, ...ocean, evidenceRef: seatedRef },
      { space: 'Ocean Room', layout: 'standing', count: 600, statement: OCEAN_ROOM_CAPACITY_SENTENCE, ...ocean, evidenceRef: standingRef },
    ],
    facilities: [
      { fieldName: 'staging', value: staging.value, ...ocean, evidenceRef: stagingRef },
      { fieldName: 'sound', value: sound.value, ...ocean, evidenceRef: soundRef },
    ],
    heldContacts: [],
  };
}
