/**
 * Two-label suffixes under which unrelated people register names, so that "a.uk.com" and "b.uk.com" are two sites.
 *
 * Source: the Public Suffix List (https://publicsuffix.org/list/public_suffix_list.dat) as bundled with tldts 7.4:
 * the privately run second levels met in the markets served, and the .uk and .za second levels.
 * "gb.com" is no longer in that bundled list; it is kept because treating its names as separate sites is the safe side.
 */
const SUFFIXES = new Set([
  "uk.com", "gb.com", "uk.net", "gb.net", "eu.com", "co.com", "za.com", "za.net", "za.org", "za.bz",
  "ac.uk", "co.uk", "gov.uk", "ltd.uk", "me.uk", "net.uk", "nhs.uk", "org.uk", "plc.uk", "police.uk",
  "ac.za", "agric.za", "alt.za", "co.za", "edu.za", "gov.za", "grondar.za", "law.za", "mil.za", "net.za", "ngo.za", "nic.za", "nis.za", "nom.za", "org.za", "school.za", "tm.za", "web.za",
]);

/**
 * How many labels the registered domain has where the list knows the suffix, or null to leave it to the caller's rule.
 * Under sch.uk every next label is itself a suffix (school.area.sch.uk).
 */
export function listedDomainLabels(labels: string[]): number | null {
  const tail = labels.slice(-2).join(".");
  if (tail === "sch.uk") return labels.length >= 4 ? 4 : 3;
  return SUFFIXES.has(tail) ? 3 : null;
}
