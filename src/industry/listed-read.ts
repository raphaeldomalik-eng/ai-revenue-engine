// The LISTED section: names a source lists on its own roster, line-up and releases pages, one item per list.
// Read from the retained extractions; nothing is written. A name or a list that is absent is never a removal.
import { createHash } from "node:crypto";
import { LISTED_NAMES_VERSION, type ListKind } from "./lists.ts";
import type { SourceProfile } from "./contracts.ts";

export const LISTED_PAGE_LIMIT = 20;
export const LISTED_ENTRIES_PER_LIST = 500;
/** A reading stored less than this long ago is left for the next pull, so one still being written is not half served. */
export const LISTED_MARGIN_MS = 10 * 60_000;

export type StoredListing = { source: SourceProfile; storedAt: string };
export type ListedReader = (storedBefore: string) => Promise<StoredListing[]>;

export type ListedItem = {
  id: string; listType: ListKind; source: { key: string; name: string; roles: string[] }; pageUrl: string; observedAt: string;
  extractionVersion: string; edition: null;
  /** A list is only served when it holds names; AIRE keeps no record that would confirm an empty or unreadable one. */
  state: "NAMES"; complete: false; truncated: boolean; entries: Array<{ key: string; name: string; url: string | null }>;
};

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const uuidFrom = (value: string) => {
  const h = sha(value);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const web = (value: string | null | undefined) => (value && /^https?:\/\/\S+$/i.test(value) && value.length <= 2048 ? value : null);
const nameKey = (name: string) => name.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

/** One address for one page: with or without www or a closing slash it is the same list. */
const pageKey = (pageUrl: string) => {
  const url = new URL(pageUrl);
  return { host: url.hostname.toLowerCase().replace(/^www\./, ""), rest: url.pathname.replace(/\/+$/, "") + url.search };
};

/** Every list once, from its latest reading, in id order. */
export function listedItems(rows: StoredListing[]): ListedItem[] {
  const lists = new Map<string, ListedItem>();
  for (const { source } of [...rows].sort((a, b) => Date.parse(a.storedAt) - Date.parse(b.storedAt))) {
    const read = new Map<string, ListedItem>();
    for (const listed of source.listed ?? []) {
      const pageUrl = web(listed.sourceUrl), name = listed.name.trim();
      const readAt = Date.parse(source.listedPageReadAt?.[listed.sourceUrl] ?? "");
      // No contact value is served: a name that reads as an address is left out. No read time, no date to show.
      if (!pageUrl || Number.isNaN(readAt) || !name || name.length > 120 || name.includes("@")) continue;
      const { host: key, rest } = pageKey(pageUrl);
      const id = uuidFrom(`${key}\n${listed.kind}\n${rest}`);
      let item = read.get(id);
      if (!item) {
        item = {
          id, listType: listed.kind, source: { key, name: (source.listedBy?.trim() || key).slice(0, 200), roles: [...source.roles].sort() },
          pageUrl, observedAt: new Date(readAt).toISOString(), extractionVersion: source.listedVersion ?? LISTED_NAMES_VERSION,
          edition: null, state: "NAMES", complete: false, truncated: Boolean(source.listedDropped), entries: [],
        };
        read.set(id, item);
      }
      const entryKey = sha(`${id}\n${nameKey(name)}`);
      if (item.entries.some((entry) => entry.key === entryKey)) continue;
      if (item.entries.length >= LISTED_ENTRIES_PER_LIST) item.truncated = true;
      else item.entries.push({ key: entryKey, name, url: web(listed.url) });
    }
    // Stored later does not mean read later: a reused page never replaces a newer read.
    for (const [id, item] of read) if (!lists.has(id) || item.observedAt >= lists.get(id)!.observedAt) lists.set(id, item);
  }
  return [...lists.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function listedPage(rows: StoredListing[], after: string | null, limit: number) {
  const items = listedItems(rows);
  const size = Math.min(limit, LISTED_PAGE_LIMIT);
  const page = items.filter((item) => !after || item.id > after.toLowerCase()).slice(0, size);
  return {
    section: "LISTED",
    // The same while nothing about any list has changed, so the pages of one read agree.
    snapshot: `listed:${sha(JSON.stringify(items))}`,
    total: items.length,
    items: page,
    nextAfter: page.length === size ? page[page.length - 1]!.id : null,
  };
}
