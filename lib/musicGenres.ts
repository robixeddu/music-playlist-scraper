import { filterGenres } from "./genres.js";
import { GENRE_FAMILY } from "./genreConfig.js";

// Derived from GENRE_FAMILY canonical keys — no manual list to maintain.
const APPROVED_GENRES = new Set(
  Object.keys(GENRE_FAMILY).filter((g) => g !== "no-genre")
);

export interface GenreResult {
  raw: string[];        // normalized source tags (top 3) — persisted as track.genresRaw
  normalized: string[]; // raw ∩ canonical genres — used for playlists and logs
  source: "musicbrainz" | "discogs" | "none";
}

const MAX_GENRES = 3;

// Discogs allows 60 requests/minute for authenticated clients.
const DISCOGS_MIN_INTERVAL_MS = 1100;

// Releases sampled per artist to rank their styles.
const DISCOGS_RELEASES = 25;

// Minimum share of the artist's tagged releases a tag must appear on.
const DISCOGS_MIN_SHARE = 0.25;

let discogsLastCall = 0;

// MusicBrainz requires max 1 request/second per client.
const MB_MIN_INTERVAL_MS = 1100;

// MusicBrainz asks for an identifying User-Agent; override to add a contact URL.
const USER_AGENT =
  process.env.MUSICBRAINZ_USER_AGENT ?? "music-playlist-scraper/1.0";

// Below this search score the artist match is unreliable.
const MB_MIN_SCORE = 90;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const SPLIT_PATTERN =
  /\s*\/\s*|\s+[&+x]\s+|\s*\bw\/\s*|\s+(?:feat\.?|ft\.?|featuring|with|con|vs\.?|plays the music of)\s+/i;

// "A / B", "A FEAT. B (live)" → the full string first, then the lead artist.
// Splitting is only a fallback because "&" is common inside real band names.
const nameCandidates = (artist: string): string[] => {
  const clean = artist.replace(/\s*\(.*?\)\s*/g, " ").replace(/\s+/g, " ").trim();
  const lead = clean.split(SPLIT_PATTERN)[0].trim();
  return lead && lead !== clean ? [clean, lead] : [clean].filter(Boolean);
};

let mbLastCall = 0;

// MusicBrainz throttles bursts with 503; retrying after a pause recovers.
const MB_RETRIES = 3;

const mbFetch = async (path: string): Promise<unknown> => {
  for (let attempt = 1; ; attempt++) {
    const wait = MB_MIN_INTERVAL_MS - (Date.now() - mbLastCall);
    if (wait > 0) await sleep(wait);
    mbLastCall = Date.now();

    const res = await fetch(`https://musicbrainz.org/ws/2/${path}`, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
    });
    if (res.ok) return res.json();
    if (res.status !== 503 || attempt === MB_RETRIES) {
      throw new Error(`MusicBrainz ${res.status}`);
    }
    await sleep(MB_MIN_INTERVAL_MS * attempt);
  }
};

const byCountDesc = (a: { count: number }, b: { count: number }) =>
  b.count - a.count;

// Curated `genres` have thin coverage, so fall back to folksonomy `tags`.
const getMusicBrainzGenres = async (artist: string): Promise<string[]> => {
  const query = encodeURIComponent(`artist:"${artist.replace(/"/g, "")}"`);
  const search = (await mbFetch(`artist?query=${query}&fmt=json&limit=1`)) as {
    artists?: Array<{ id: string; score: number }>;
  };

  const hit = search.artists?.[0];
  if (!hit || hit.score < MB_MIN_SCORE) return [];

  const detail = (await mbFetch(
    `artist/${hit.id}?inc=genres+tags&fmt=json`
  )) as {
    genres?: Array<{ name: string; count: number }>;
    tags?: Array<{ name: string; count: number }>;
  };

  const genres = (detail.genres ?? []).sort(byCountDesc).map((g) => g.name);
  const tags = (detail.tags ?? [])
    .filter((t) => t.count > 0)
    .sort(byCountDesc)
    .map((t) => t.name);

  return [...genres, ...tags];
};

// Discogs has no genres on the artist entity, so they are aggregated from the
// artist's releases: `style` is granular ("Free Jazz"), `genre` is broad.
const getDiscogsGenres = async (artist: string): Promise<string[]> => {
  const token = process.env.DISCOGS_TOKEN;
  if (!token) return [];

  const wait = DISCOGS_MIN_INTERVAL_MS - (Date.now() - discogsLastCall);
  if (wait > 0) await sleep(wait);
  discogsLastCall = Date.now();

  const params = new URLSearchParams({
    artist,
    type: "release",
    per_page: String(DISCOGS_RELEASES),
  });

  const res = await fetch(`https://api.discogs.com/database/search?${params}`, {
    headers: {
      Authorization: `Discogs token=${token}`,
      "User-Agent": USER_AGENT,
    },
  });
  if (!res.ok) throw new Error(`Discogs ${res.status}`);
  const data = (await res.json()) as {
    results?: Array<{ style?: string[]; genre?: string[] }>;
  };

  // Rank by how many of the artist's releases carry each tag.
  const counts = new Map<string, number>();
  let tagged = 0;
  for (const r of data.results ?? []) {
    const tags = [...(r.style ?? []), ...(r.genre ?? [])];
    if (tags.length === 0) continue;
    tagged++;
    for (const tag of tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  if (tagged === 0) return [];

  // The artist search also matches compilations where the artist is only a
  // guest, so drop tags that appear on just a few of the matched releases.
  return [...counts.entries()]
    .filter(([, n]) => n / tagged >= DISCOGS_MIN_SHARE)
    .sort((a, b) => b[1] - a[1])
    .map(([tag]) => tag);
};

const toResult = (
  tags: string[],
  source: GenreResult["source"]
): GenreResult => {
  const raw = filterGenres(tags).slice(0, MAX_GENRES);
  const normalized = raw.filter((g) => APPROVED_GENRES.has(g));
  return { raw, normalized, source: normalized.length > 0 ? source : "none" };
};

const NO_GENRES: GenreResult = { raw: [], normalized: [], source: "none" };

// Genres come from the artist, so results are cached per artist for the run.
const cache = new Map<string, GenreResult>();

export const getArtistGenres = async (artist: string): Promise<GenreResult> => {
  const candidates = nameCandidates(artist);
  if (candidates.length === 0) return NO_GENRES;

  const key = candidates[0].toLowerCase();
  const cached = cache.get(key);
  if (cached) return cached;

  let result = NO_GENRES;
  try {
    for (const name of candidates) {
      // Discogs first: better coverage and accuracy on underground releases.
      result = toResult(await getDiscogsGenres(name), "discogs");
      if (result.normalized.length === 0) {
        result = toResult(await getMusicBrainzGenres(name), "musicbrainz");
      }
      if (result.normalized.length > 0) break;
    }
  } catch (e: any) {
    console.error(`  ⚠️  genre error [${artist}]: ${e.message}`);
  }

  cache.set(key, result);
  return result;
};
