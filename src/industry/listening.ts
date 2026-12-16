// Listening-platform identifiers an artist publishes about itself (Prestige-Nexus#137). Pure: it reads only the
// HTML already captured from the artist's own site, and calls no platform or provider.
//
// An identifier is LINKED when the site names exactly one artist profile on that platform. Several different
// profiles (a label mate, a side project) are HELD_MULTIPLE with none picked. Tracks, albums, playlists and user
// accounts are not artist identifiers.

export const LISTENING_PLATFORMS = ["SPOTIFY", "APPLE_MUSIC", "DEEZER", "YOUTUBE", "BANDCAMP", "SOUNDCLOUD"] as const;
export type ListeningPlatform = (typeof LISTENING_PLATFORMS)[number];
export type ListeningIdentifier = {
  platform: ListeningPlatform;
  status: "LINKED" | "HELD_MULTIPLE";
  id: string | null;
  url: string | null;
  sourceUrl: string;
  candidates: number;
};

type Found = { platform: ListeningPlatform; id: string; url: string };

const SOUNDCLOUD_RESERVED = new Set(["discover", "pages", "search", "stream", "upload", "you", "charts", "player", "terms-of-use"]);

/** The artist profile a link names, or null when it names anything else. */
export function listeningProfileOf(link: string): Found | null {
  let url: URL;
  try { url = new URL(link.replace(/&amp;/g, "&")); } catch { return null; }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  const parts = url.pathname.split("/").filter(Boolean);
  const found = (platform: ListeningPlatform, id: string, canonical: string): Found => ({ platform, id, url: canonical });
  if (host === "open.spotify.com") {
    const at = parts.indexOf("artist");
    const id = at >= 0 && at <= 1 ? parts[at + 1] : undefined;
    return id && /^[A-Za-z0-9]{22}$/.test(id) ? found("SPOTIFY", id, `https://open.spotify.com/artist/${id}`) : null;
  }
  if (host === "music.apple.com") {
    const at = parts.indexOf("artist");
    const id = at >= 0 ? parts[parts.length - 1] : undefined;
    return id && /^\d{3,15}$/.test(id) ? found("APPLE_MUSIC", id, `https://music.apple.com/${parts[0] === "artist" ? "gb" : parts[0]}/artist/${id}`) : null;
  }
  if (host === "deezer.com") {
    const at = parts.indexOf("artist");
    const id = at >= 0 && at <= 1 ? parts[at + 1] : undefined;
    return id && /^\d{1,15}$/.test(id) ? found("DEEZER", id, `https://www.deezer.com/artist/${id}`) : null;
  }
  if (host === "youtube.com") {
    if (parts[0] === "channel" && /^UC[A-Za-z0-9_-]{22}$/.test(parts[1] ?? "")) return found("YOUTUBE", parts[1]!, `https://www.youtube.com/channel/${parts[1]}`);
    if (/^@[A-Za-z0-9._-]{3,30}$/.test(parts[0] ?? "")) return found("YOUTUBE", parts[0]!.toLowerCase(), `https://www.youtube.com/${parts[0]!.toLowerCase()}`);
    return null;
  }
  if (host.endsWith(".bandcamp.com")) {
    const id = host.slice(0, -".bandcamp.com".length);
    return /^[a-z0-9-]{2,60}$/.test(id) && id !== "daily" ? found("BANDCAMP", id, `https://${id}.bandcamp.com/`) : null;
  }
  if (host === "soundcloud.com") {
    const id = parts[0]?.toLowerCase();
    return parts.length === 1 && id && /^[a-z0-9_-]{2,60}$/.test(id) && !SOUNDCLOUD_RESERVED.has(id) ? found("SOUNDCLOUD", id, `https://soundcloud.com/${id}`) : null;
  }
  return null;
}

// Links, embedded players and schema.org sameAs entries.
function linksIn(html: string): string[] {
  const out: string[] = [];
  for (const match of html.matchAll(/<(?:a|iframe)\s[^>]*?(?:href|src)\s*=\s*["']([^"']+)["']/gi)) out.push(match[1]!);
  for (const match of html.matchAll(/"sameAs"\s*:\s*(\[[^\]]{0,2000}\]|"[^"]{1,500}")/g)) {
    try { for (const value of [JSON.parse(match[1]!)].flat()) if (typeof value === "string") out.push(value); } catch { /* malformed JSON-LD is ignored */ }
  }
  return out;
}

/** `documents` must be the artist's own pages only; the caller decides that. */
export function listeningIdentifiersFrom(documents: Array<{ url: string; body: string }>): ListeningIdentifier[] {
  const byPlatform = new Map<ListeningPlatform, Map<string, { url: string; sourceUrl: string }>>();
  for (const document of documents) {
    for (const link of linksIn(document.body)) {
      const profile = listeningProfileOf(link);
      if (!profile) continue;
      const ids = byPlatform.get(profile.platform) ?? new Map<string, { url: string; sourceUrl: string }>();
      if (!ids.has(profile.id)) ids.set(profile.id, { url: profile.url, sourceUrl: document.url });
      byPlatform.set(profile.platform, ids);
    }
  }
  return LISTENING_PLATFORMS.flatMap((platform): ListeningIdentifier[] => {
    const ids = byPlatform.get(platform);
    if (!ids) return [];
    const [id, first] = [...ids][0]!;
    return ids.size === 1
      ? [{ platform, status: "LINKED", id, url: first.url, sourceUrl: first.sourceUrl, candidates: 1 }]
      : [{ platform, status: "HELD_MULTIPLE", id: null, url: null, sourceUrl: first.sourceUrl, candidates: ids.size }];
  });
}
