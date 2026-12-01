// Prepare Resources handoffs for every eligible UK-20 record from retained
// evidence only. Usage:
//   node --experimental-strip-types scripts/uk20/prepare-retained-handoffs.ts \
//     <receipt-dir> <staging-packet.json> <out-dir> [ordinal ...]
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { UK20_HOLDS, buildRetainedHandoff } from "./retained-handoff.ts";

const PACKET_SHA256 = "7f5dcf8d32974533bfe70cf2c4f7b93fb11464cdb27298b07edc130f8129fa06";
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

const argv = process.argv.slice(2);
const targetedDir = argv.find((a) => a.startsWith("--targeted="))?.slice("--targeted=".length);
const [receiptDir, packetPath, outDir, ...only] = argv.filter((a) => !a.startsWith("--"));
const supplementaryFor = (ordinal: number) => {
  if (!targetedDir) return [];
  const file = join(targetedDir, `${String(ordinal).padStart(2, "0")}-targeted.json`);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")).documents ?? []) : [];
};
if (!receiptDir || !packetPath || !outDir) throw new Error("usage: <receipt-dir> <staging-packet.json> <out-dir> [ordinal ...]");
const packetBytes = readFileSync(packetPath);
if (sha256(packetBytes) !== PACKET_SHA256) throw new Error("STAGING_PACKET_HASH_MISMATCH");
const packet = JSON.parse(packetBytes.toString("utf8")) as {
  rows: Array<{ number: number; listingId: string; receipt: string; receiptSha256: string; evidencePages: Array<{ url: string; sha256: string; observedAt: string }> }>;
};

const wanted = only.map(Number);
mkdirSync(outDir, { recursive: true });
const summary: unknown[] = [];
for (const row of packet.rows) {
  if (wanted.length && !wanted.includes(row.number)) continue;
  if (UK20_HOLDS.has(row.number)) {
    summary.push({ ordinal: row.number, status: "HELD", hold: UK20_HOLDS.get(row.number) });
    continue;
  }
  const bytes = readFileSync(join(receiptDir, row.receipt.split("/").pop()!));
  if (sha256(bytes) !== row.receiptSha256) throw new Error(`RECEIPT_HASH_MISMATCH:${row.number}`);
  const handoff = buildRetainedHandoff(JSON.parse(bytes.toString("utf8")), row.receiptSha256, row.evidencePages, supplementaryFor(row.number));
  if (handoff.listingId !== row.listingId) throw new Error(`LISTING_MISMATCH:${row.number}`);
  const file = `uk20-${String(row.number).padStart(2, "0")}-handoff.json`;
  const raw = JSON.stringify(handoff, null, 2) + "\n";
  writeFileSync(join(outDir, file), raw);
  summary.push({
    ordinal: row.number, status: "PREPARED", venue: handoff.venueName, file, sha256: sha256(raw),
    descriptionEvidence: handoff.descriptionEvidence.length, spaces: handoff.spaces.length,
    capacities: handoff.capacities.length, practicalFacts: handoff.practicalFacts.length,
    withheldContacts: handoff.withheld.contacts, withheldImages: handoff.withheld.images,
  });
}
writeFileSync(join(outDir, "summary.json"), JSON.stringify({ cohort: "ENR16-UK20-20261120", networkCalls: 0, providerCalls: 0, rows: summary }, null, 2) + "\n");
console.log(JSON.stringify(summary, null, 1));
