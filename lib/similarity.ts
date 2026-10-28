const normalize = (str: string): string =>
  str
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\./g, " ")             // DR.DRE → dr dre, M.I.A. → m i a
    .replace(/[^a-z0-9\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();

// Split multi-artist strings on /, &, feat., ft. — returns normalized parts
const splitArtistParts = (artist: string): string[] =>
  artist
    .split(/\s*[\/&]\s*|\s+(?:feat\.?|ft\.?|and)\s+/i)
    .map(normalize)
    .filter(Boolean);

const jaccard = (a: string, b: string): number => {
  const ta = new Set(a.split(" ").filter(Boolean));
  const tb = new Set(b.split(" ").filter(Boolean));

  if (ta.size === 0 && tb.size === 0) return 1;
  if (ta.size === 0 || tb.size === 0) return 0;

  const intersection = [...ta].filter(t => tb.has(t)).length;
  return intersection / new Set([...ta, ...tb]).size;
};

// Containment: fraction of tokens in the smaller set that appear in the larger.
// Handles "Tera Tera" vs "Jacopo Battaglia & Adriano Viterbini's Tera Tera" → 1.0
const containment = (a: string, b: string): number => {
  const ta = new Set(a.split(" ").filter(Boolean));
  const tb = new Set(b.split(" ").filter(Boolean));
  if (ta.size === 0 || tb.size === 0) return 0;
  const [smaller, larger] = ta.size <= tb.size ? [ta, tb] : [tb, ta];
  return [...smaller].filter(t => larger.has(t)).length / smaller.size;
};

// Artist-safe containment: ignores tokens ≤ 3 chars (articles/conjunctions like
// "the", "and", "du", "de", "la", "di") that cause false positives when shared
// across unrelated artist names (e.g. "The Breath" vs "The Phoenix Trio" both
// contain "the", inflating the score to 0.5 via smaller-set containment).
const artistContainment = (a: string, b: string): number => {
  const ta = new Set(a.split(" ").filter(t => t.length > 3));
  const tb = new Set(b.split(" ").filter(t => t.length > 3));
  if (ta.size === 0 || tb.size === 0) return 0;
  const [smaller, larger] = ta.size <= tb.size ? [ta, tb] : [tb, ta];
  return [...smaller].filter(t => larger.has(t)).length / smaller.size;
};

export interface MatchScore {
  score: number;
  artistScore: number;
  titleScore: number;
}

// Confronto compact: rimuove spazi prima del match.
// Gestisce casi come "Shadowboxing" vs "Shadow Boxing" → entrambi "shadowboxing" → 1.0
// Applicato solo al titolo: per l'artista il Jaccard standard è sufficiente.
const compactJaccard = (a: string, b: string): number =>
  jaccard(a.replace(/\s/g, ""), b.replace(/\s/g, ""));

// score = min(artistScore, titleScore): entrambi devono matchare.
// Evita falsi positivi dove solo titolo o solo artista coincide.
export const computeMatchScore = (
  ourArtist: string,
  ourTitle: string,
  tidalArtist: string,
  tidalTitle: string
): MatchScore => {
  const na = normalize(ourArtist);
  const nt = normalize(ourTitle);
  const ta = normalize(tidalArtist);
  const tt = normalize(tidalTitle);

  // For slash/feat. artists (e.g. "DR.DRE/SNOOP DOG"), score each part individually
  // and take the best match — avoids penalizing multi-artist entries
  const artistParts = splitArtistParts(ourArtist);
  const artistScore = Math.max(
    jaccard(na, ta),
    artistContainment(na, ta),
    ...artistParts.map((p) => Math.max(jaccard(p, ta), artistContainment(p, ta)))
  );
  // Containment on titles only if the smaller set has ≥ 3 tokens —
  // 2-token titles like "Blue Night" contained in "Beautiful Blue Night" must not give titleScore 1.0
  const titleContainment = (a: string, b: string): number => {
    const ta = new Set(a.split(" ").filter(Boolean));
    const tb = new Set(b.split(" ").filter(Boolean));
    const smaller = ta.size <= tb.size ? ta : tb;
    return smaller.size >= 3 ? containment(a, b) : 0;
  };
  const titleScore = Math.max(jaccard(nt, tt), compactJaccard(nt, tt), titleContainment(nt, tt));

  // When the title matches very well but the artist only partially matches
  // (typos like ELLIOT/ELLIOTT, or multi-artist slash entries), use a weighted
  // score — requires meaningful artist signal (≥0.45) to avoid same-title/wrong-artist matches.
  const score = titleScore >= 0.8 && artistScore >= 0.45
    ? titleScore * 0.6 + artistScore * 0.4
    : Math.min(artistScore, titleScore);

  return { score, artistScore, titleScore };
};

export const CONFIDENT_THRESHOLD = 0.5;

// Minimum artist score required in the verify step — even a perfect title match
// must not override a clearly wrong artist (artistScore below this → reject).
export const MIN_ARTIST_VERIFY = 0.4;
