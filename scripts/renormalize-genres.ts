import "dotenv/config";
import fsPromises from "fs/promises";
import { TRACKS_FILE } from "../lib/config.js";
import { filterGenres } from "../lib/genres.js";
import { GENRE_FAMILY } from "../lib/genreConfig.js";
import { EpisodeAggregated, BaseTrack } from "../lib/types.js";

// `genresRaw` is normalized only when a track is tagged, so tags written before
// an alias existed keep their raw form forever. This re-applies the current
// BLACKLIST/ALIASES to the stored tags — no API calls, idempotent.
// Run after editing lib/genreConfig.ts.

const APPLY = process.argv.includes("--apply");

const MAX_GENRES = 3;

const EXAMPLES = 15;

const renormalize = async () => {
  const raw = await fsPromises.readFile(TRACKS_FILE, "utf-8");
  const episodes: EpisodeAggregated[] = JSON.parse(raw);

  const canonical = new Set(Object.keys(GENRE_FAMILY));
  const examples: string[] = [];
  const nonCanonical = new Map<string, number>();
  let changed = 0;
  let emptied = 0;

  for (const ep of episodes) {
    for (const track of ep.tracks as BaseTrack[]) {
      const current = track.genresRaw ?? [];
      if (current.length === 0) continue;

      const next = filterGenres(current).slice(0, MAX_GENRES);

      if (next.join("|") !== current.join("|")) {
        changed++;
        if (next.length === 0) emptied++;
        if (examples.length < EXAMPLES) {
          examples.push(`  ${track.artist}: [${current}] → [${next}]`);
        }
        if (APPLY) track.genresRaw = next;
      }

      for (const genre of next) {
        if (!canonical.has(genre)) {
          nonCanonical.set(genre, (nonCanonical.get(genre) ?? 0) + 1);
        }
      }
    }
  }

  console.log(`\n${changed} tracks changed, ${emptied} left without genres\n`);
  if (examples.length > 0) console.log(examples.join("\n"));

  // Tags with no GENRE_FAMILY entry render grey in the web UI: the review queue
  // for deciding alias vs new canonical genre.
  const occurrences = [...nonCanonical.values()].reduce((a, b) => a + b, 0);
  console.log(
    `\n${nonCanonical.size} non-canonical tags left (${occurrences} occurrences):`
  );
  console.log(
    [...nonCanonical.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([genre, n]) => `${String(n).padStart(4)}  ${genre}`)
      .join("\n")
  );

  if (!APPLY) {
    console.log("\nDry run — pass --apply to write.");
    return;
  }

  await fsPromises.writeFile(TRACKS_FILE, JSON.stringify(episodes, null, 2));
  console.log(`\n✅ Saved ${TRACKS_FILE}`);
};

renormalize().catch(console.error);
