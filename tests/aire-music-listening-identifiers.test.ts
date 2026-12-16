import test from "node:test";
import assert from "node:assert/strict";
import { extractIndustryMentions } from "../src/industry/extract.ts";
import { listeningIdentifiersFrom, listeningProfileOf } from "../src/industry/listening.ts";
import { researchJobResult, type JobTree, type JobWorkRow } from "../src/nexus/research-job.ts";

const SPOTIFY = "1vY8fuL3kdwvvfdoMHwvsX";

test("only artist profiles are identifiers; tracks, playlists, user accounts and other hosts are not", () => {
  const accepted: Array<[string, string, string]> = [
    [`https://open.spotify.com/artist/${SPOTIFY}?si=abc`, "SPOTIFY", SPOTIFY],
    [`https://open.spotify.com/intl-de/artist/${SPOTIFY}`, "SPOTIFY", SPOTIFY],
    [`https://open.spotify.com/embed/artist/${SPOTIFY}`, "SPOTIFY", SPOTIFY],
    ["https://music.apple.com/gb/artist/quiet-harbour/123456789", "APPLE_MUSIC", "123456789"],
    ["https://www.deezer.com/en/artist/4567", "DEEZER", "4567"],
    ["https://www.youtube.com/@QuietHarbour", "YOUTUBE", "@quietharbour"],
    ["https://quietharbour.bandcamp.com/album/first", "BANDCAMP", "quietharbour"],
    ["https://soundcloud.com/quietharbour", "SOUNDCLOUD", "quietharbour"],
  ];
  for (const [link, platform, id] of accepted) assert.deepEqual([listeningProfileOf(link)?.platform, listeningProfileOf(link)?.id], [platform, id], link);
  for (const link of [`https://open.spotify.com/track/${SPOTIFY}`, `https://open.spotify.com/user/quietharbour/playlist/${SPOTIFY}`, "https://open.spotify.com/artist/short",
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ", "https://bandcamp.com/discover", "https://daily.bandcamp.com/x", "https://soundcloud.com/quietharbour/first-song",
    `https://notspotify.com/artist/${SPOTIFY}`, "mailto:hello@example.com", "/artist/123"]) assert.equal(listeningProfileOf(link), null, link);
});

test("one profile per platform is linked; several are held with none picked", () => {
  const page = { url: "https://quietharbour.co.uk/", body: `
    <a href="https://open.spotify.com/artist/${SPOTIFY}?si=1">Spotify</a>
    <iframe src="https://open.spotify.com/embed/artist/${SPOTIFY}"></iframe>
    <a href="https://soundcloud.com/quietharbour">SoundCloud</a><a href="https://soundcloud.com/labelmate">Friend</a>
    <script type="application/ld+json">{"sameAs":["https://quietharbour.bandcamp.com/"]}</script>` };
  assert.deepEqual(listeningIdentifiersFrom([page]).map((i) => [i.platform, i.status, i.id, i.candidates]),
    [["SPOTIFY", "LINKED", SPOTIFY, 1], ["BANDCAMP", "LINKED", "quietharbour", 1], ["SOUNDCLOUD", "HELD_MULTIPLE", null, 2]]);
});

test("identifiers come only from an artist's own pages", () => {
  const link = `<a href="https://open.spotify.com/artist/${SPOTIFY}">listen</a>`;
  const extract = (entityType: "CREATIVE_ENTITY" | "VENUE", url: string) => extractIndustryMentions({
    documents: [{ url, body: link, contentType: "text/html", kind: "HTML" } as never],
    result: { eventCandidates: [], publicContacts: [] },
    source: { entityType, subjectKey: "s", label: "Quiet Harbour", sourceUrl: "https://quietharbour.co.uk/", locality: null } as never,
    resultRef: "r", observedAt: "2026-12-16T00:00:00.000Z",
  }).source.listening;
  assert.equal(extract("CREATIVE_ENTITY", "https://quietharbour.co.uk/music")?.[0]?.id, SPOTIFY);
  assert.equal(extract("CREATIVE_ENTITY", "https://someblog.co.uk/quiet-harbour"), undefined, "another site's link is not the artist's statement");
  assert.equal(extract("VENUE", "https://quietharbour.co.uk/"), undefined);
});

test("the job result carries the subject's identifiers and never a follow-up's", () => {
  const work = (id: string, depth: number, listening: unknown[]) => ({
    id, depth, state: "SUCCEEDED", parent_work_id: null, subject_label: id, subject_entity_type: "CREATIVE_ENTITY", payload: {}, usage: {},
    result_summary: { industry: { listening } }, completed_at: "2026-12-16T00:00:00.000Z", updated_at: "2026-12-16T00:00:00.000Z",
    idempotency_key: id, result_ref: null, last_error_code: null, expansion_budget_id: null,
  }) as JobWorkRow;
  const tree = (items: JobWorkRow[]): JobTree => ({ observation: null, items, budget: null, relationships: [] });
  const own = [{ platform: "SPOTIFY", status: "LINKED", id: SPOTIFY }];
  const other = [{ platform: "DEEZER", status: "LINKED", id: "1" }];
  assert.deepEqual((researchJobResult("a".repeat(32), tree([work("root", 0, own), work("child", 1, other)])) as Record<string, unknown>).listeningIdentifiers, own);
  assert.equal("listeningIdentifiers" in researchJobResult("a".repeat(32), tree([work("root", 0, []), work("child", 1, other)])), false);
});
