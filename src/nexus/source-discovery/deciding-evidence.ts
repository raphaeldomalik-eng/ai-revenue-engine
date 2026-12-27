/**
 * The little that a website-identity verdict turns on, kept beside each page hash so that a held or verified
 * result can be checked later without the page: whether the page states a name and whether a stated name is the
 * whole held name, and the postcodes read. No name is copied, because a sole trader's site name can be a person's; no
 * page text, e-mail address or telephone number. keepUntil is recorded only; nothing removes the entry when it passes.
 */
export const DECIDING_EVIDENCE_KEEP_DAYS = 90;

type Fact = { fieldName: string; value: unknown; sourceUrl?: string };
type Page = { url: string; sourceHash: string };

const NAME_FIELDS = new Set(["siteName", "operatorName", "explicitVenueName"]);
// Accents, apostrophes and small words are spelled differently; nothing looser than that counts as the same name.
const words = (value: string) => value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/['\u2019]/g, "")
  .split(/[^\p{L}\p{N}]+/u).filter((word) => word && !/^(?:the|and|of|at|ltd|limited)$/.test(word)).join(" ");

/** A South African postal code is taken only when it stands alone after a part with no figures in it (a town or
 *  province), so that the end of a telephone number, a box, an extension or a year is never kept. Doubt keeps nothing. */
const southAfricanCodes = (address: string) => address.split(",").map((part) => part.trim())
  .flatMap((part, index, parts) => (index && !/[\d@]/.test(parts[index - 1]!) ? part.match(/^(\d{4})(?:\s+south africa)?$/i)?.[1] ?? [] : []));

export function decidingEvidence(input: { venueName: string; country: "GB" | "ZA"; observedAt: string; documents: Page[]; identityFacts: Fact[] }) {
  const venue = words(input.venueName);
  const pages = input.documents.slice(0, 6).map((document) => {
    const facts = input.identityFacts.filter((fact) => fact.sourceUrl === document.url && typeof fact.value === "string");
    const names = facts.filter((fact) => NAME_FIELDS.has(fact.fieldName)).map((fact) => words(fact.value as string)).filter(Boolean);
    const postcodes = facts.filter((fact) => fact.fieldName === "address").flatMap((fact) => input.country === "GB"
      ? [...(fact.value as string).matchAll(/\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/gi)].map((match) => match[0].toUpperCase())
      : southAfricanCodes(fact.value as string));
    // No page address is copied: a path can carry a name, number or mailbox. The hash identifies the page.
    return { sourceHash: document.sourceHash, statesName: names.length > 0, statesVenueName: Boolean(venue) && names.includes(venue), postcodes: [...new Set(postcodes)].slice(0, 5) };
  });
  const keepUntil = new Date(Date.parse(input.observedAt) + DECIDING_EVIDENCE_KEEP_DAYS * 86_400_000).toISOString().slice(0, 10);
  return { version: 1 as const, keepUntil, pages };
}
