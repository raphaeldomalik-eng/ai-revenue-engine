import { createHash } from "node:crypto";
import type { PublicWebSearchProvider } from "../official-website-discovery.ts";
import { DirectorySearchAllocationDeniedError } from "./brave-public-web-search.ts";

/**
 * MI-17 one-off Serper versus Brave comparison (Prestige-Nexus#137, owner-approved 18 Dec 2026).
 * The 100-artist Developing cohort was frozen by the PI Music owner from retained Chartmetric rows;
 * names and band flags are copied verbatim from those rows. No Chartmetric call is made here.
 * Exactly one governed search per artist per provider, identical query and UK locale, top ten ordinary
 * results, no fallback, retry or pagination. Each provider spends only from its own dedicated
 * allowance (MI17_ALLOWANCE), which hard-caps it at 100 requests in reserve_directory_search.
 */
export type Mi17Artist = { id: number; name: string; band: boolean | null; genre: Mi17Genre };
export type Mi17Genre = "alternative" | "alternative-rock" | "indie-rock" | "pop-punk" | "punk";
export type Mi17Provider = "serper" | "brave";

export const MI17_COHORT_SHA256 = "8848228dee4b9e570aab540837bdeb1e230e3ff0510b31efe8c54d579953ad12";
export const MI17_ALLOWANCE: Record<Mi17Provider, string> = {
  serper: "mi17-serper-comparison-20261218",
  brave: "mi17-brave-comparison-20261218",
};
export const MI17_MAX_REQUESTS_PER_PROVIDER = 100;

const GENRES: Record<Mi17Genre, number[]> = {
  alternative: [1354366, 467435, 442718, 575932, 12961340, 117385, 13581205, 614960, 467625, 121730, 10331647, 303812, 1375986, 1597204, 3768494, 209443, 477670, 555403, 56241, 1036062],
  "alternative-rock": [3839308, 409209, 209918, 135249, 286396, 13646767, 506040, 4078081, 101101, 21381, 265348, 213764, 1132546, 1524574, 226459, 5480274, 172725, 9887488, 37132, 11324049],
  "indie-rock": [1767794, 26863, 525392, 698171, 115706, 25016, 354000, 325825, 56269, 661642, 288029, 1465606, 317254, 865500, 11503167, 582542, 153188, 141666, 155568, 1002168],
  "pop-punk": [3786203, 183179, 122673, 328983, 228833, 152792, 6944990, 3584604, 498372, 7421173, 311992, 626149, 14720494, 3361062, 4253630, 415389, 969975, 3662560, 10078255, 4534013],
  punk: [758469, 1301265, 819310, 354181, 350936, 17335, 1411446, 6494911, 210943, 1576548, 602526, 417, 3683748, 30596, 3593499, 9670412, 547934, 916252, 1646627, 503419],
};

// [id, name, band] exactly as in the retained Chartmetric row.
const RETAINED: Array<[number, string, boolean | null]> = [
  [417, "Afro Celt Sound System", true], [17335, "Ghetto Priest", false], [21381, "King Nun", true], [25016, "Cajun Dance Party", true],
  [26863, "HAUS", true], [30596, "Memro", null], [37132, "The Wonder Stuff", true], [56241, "The Rezillos", true],
  [56269, "National Health", true], [101101, "Salad", true], [115706, "Echotape", true], [117385, "Incantation", true],
  [121730, "The Empty Page", true], [122673, "Dave Stephens", false], [135249, "Kagoule", true], [141666, "Gengahr", true],
  [152792, "Tiger Lily", null], [153188, "The Rumble Strips", true], [155568, "Peace", true], [172725, "Cherry Ghost", false],
  [183179, "Joseph Taylor", null], [209443, "Bill Fay", false], [209918, "Pleasure Beach", null], [210943, "Ardyn", true],
  [213764, "Hacktivist", true], [226459, "The Rifles", true], [228833, "Brigade", true], [265348, "Husky Loops", true],
  [286396, "Akase", false], [288029, "JAWS", true], [303812, "Skin", null], [311992, "Gimp Fist", null],
  [317254, "FREAK", null], [325825, "DJ JB", true], [328983, "Freefaller", null], [350936, "Playaz", false],
  [354000, "Fryars", false], [354181, "MassMatiks", null], [409209, "Deuce", null], [415389, "We Are The Ocean", true],
  [442718, "Stella Talpo", false], [467435, "Shad", null], [467625, "Hugh Cornwell", false], [477670, "Jaimeson", null],
  [498372, "Decade", null], [503419, "Beans on Toast", false], [506040, "The One Hundred", true], [525392, "Mellor", true],
  [547934, "Liu Bei", null], [555403, "KASSEO", null], [575932, "Wendy James", null], [582542, "The Cheap Thrills", true],
  [602526, "Saor Patrol", null], [614960, "Rachael Dadd", false], [626149, "Grade 2", true], [661642, "Saytr Play", true],
  [698171, "Martin Duffy", null], [758469, "Jay Rose", null], [819310, "Mayhem", false], [865500, "Nadia Sheikh", false],
  [916252, "bdrmm", true], [969975, "Charlie Bannister", null], [1002168, "APRE", true], [1036062, "The Kairos", true],
  [1132546, "Pastel", true], [1301265, "Ironed Out", true], [1354366, "YK", false], [1375986, "NiNE8", true],
  [1411446, "Blue Bendy", true], [1465606, "Habbo Foxx", false], [1524574, "The Bracknall", true], [1576548, "Tiña", false],
  [1597204, "The Howlers", true], [1646627, "SHEMYYY", null], [1767794, "Cortney Dixon", false], [3361062, "HUDSUN", false],
  [3584604, "lleo", null], [3593499, "SMOORIBA", null], [3662560, "HRTLSS", false], [3683748, "L'OBJECTIF", true],
  [3768494, "Eaves Wilder", false], [3786203, "Jalle", null], [3839308, "The Chronicles of Manimal and Samara", true], [4078081, "Wyse", false],
  [4253630, "M.A.S.K.", true], [4534013, "CATTY", true], [5480274, "Profiler", true], [6494911, "KEG", null],
  [6944990, "Boy Bleach", true], [7421173, "Tirful", true], [9670412, "Jess Taggart", null], [9887488, "8obes", null],
  [10078255, "So Good", null], [10331647, "Rian Brazil", null], [11324049, "the north", null], [11503167, "Paul James", null],
  [12961340, "Mên An Tol", true], [13581205, "woody", null], [13646767, "Harifa", null], [14720494, "Filmstar", null],
];

export const MI17_COHORT: Mi17Artist[] = (Object.entries(GENRES) as Array<[Mi17Genre, number[]]>).flatMap(([genre, ids]) =>
  ids.map((id) => {
    const row = RETAINED.find(([rid]) => rid === id);
    if (!row) throw Error("MI17_COHORT_ROW_MISSING");
    return { id, name: row[1], band: row[2], genre };
  }),
);

export function mi17CohortSha256(cohort: Mi17Artist[] = MI17_COHORT) {
  const ids = cohort.map((a) => a.id).sort((a, b) => a - b);
  return createHash("sha256").update(ids.join(",")).digest("hex");
}

/** Frozen template, identical for both providers: "{name}" UK {band|musician} music. */
export function mi17Query(artist: Pick<Mi17Artist, "name" | "band">) {
  return `"${artist.name}" UK ${artist.band === true ? "band" : "musician"} music`;
}

export type Mi17ArtistReceipt = {
  artistId: number;
  state: "SEARCHED" | "CACHED" | "DENIED" | "FAILED";
  resultCount: number;
  providerRequests: number;
  reason?: string;
};
export type Mi17BatchReceipt = {
  provider: Mi17Provider;
  allowanceId: string;
  from: number;
  count: number;
  startedAt: string;
  finishedAt: string;
  providerRequests: number;
  cacheReused: number;
  reservedCreditMicroUsd: number;
  artists: Mi17ArtistReceipt[];
};

/**
 * Runs one slice of the cohort for one provider, sequentially. A finished query returns CACHED from the
 * durable receipt (24h) and spends nothing; a failed or in-flight query is DENIED by the receipt and is
 * never bought again. Results stay in the governed receipt only; the batch receipt carries counts.
 */
export async function runMi17Batch(options: {
  provider: Mi17Provider;
  from: number;
  count: number;
  providerFor: (artist: Mi17Artist) => PublicWebSearchProvider;
  now?: () => number;
}): Promise<Mi17BatchReceipt> {
  if (mi17CohortSha256() !== MI17_COHORT_SHA256 || MI17_COHORT.length !== 100) throw Error("MI17_COHORT_CHECKSUM");
  if (!Number.isSafeInteger(options.from) || !Number.isSafeInteger(options.count) || options.from < 0 || options.count < 1 || options.count > 25)
    throw Error("MI17_BATCH_INVALID");
  const now = options.now ?? Date.now;
  const startedAt = new Date(now()).toISOString();
  const artists: Mi17ArtistReceipt[] = [];
  let providerRequests = 0, cacheReused = 0, reservedCreditMicroUsd = 0;
  for (const artist of MI17_COHORT.slice(options.from, options.from + options.count)) {
    const provider = options.providerFor(artist);
    let state: Mi17ArtistReceipt["state"] = "SEARCHED", resultCount = 0, reason: string | undefined;
    try {
      const results = await provider.search({ query: mi17Query(artist), country: "GB", maxResults: 10 });
      resultCount = results.length;
      if ((provider.usage?.cacheReused ?? 0) > 0) state = "CACHED";
    } catch (error) {
      if (error instanceof DirectorySearchAllocationDeniedError) { state = "DENIED"; reason = /^[A-Z0-9_]+$/.test(error.reason) ? error.reason : "DENIED"; }
      else { state = "FAILED"; reason = error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : "PROVIDER_FAILURE"; }
    }
    const used = provider.usage?.requests ?? 0;
    providerRequests += used; cacheReused += provider.usage?.cacheReused ?? 0; reservedCreditMicroUsd += provider.usage?.reservedCreditMicroUsd ?? 0;
    artists.push({ artistId: artist.id, state, resultCount, providerRequests: used, ...(reason ? { reason } : {}) });
  }
  return {
    provider: options.provider, allowanceId: MI17_ALLOWANCE[options.provider], from: options.from, count: artists.length,
    startedAt, finishedAt: new Date(now()).toISOString(), providerRequests, cacheReused, reservedCreditMicroUsd, artists,
  };
}
