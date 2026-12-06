/**
 * Smart shuffle + radio picks — Phase 6 (radio + smart shuffle).
 *
 * Port of Spotless's shuffle approach (`crates/core/src/smart/shuffle.rs`,
 * itself the LMS `balancedShuffle` / Spotify-2014 artist-spread method):
 * group by primary artist, spread each group evenly over the list with a
 * random offset and a little jitter (members of one artist are themselves
 * spread by album the same way), then try several such orders and keep the
 * one with the fewest same-artist neighbours and the fewest recently played
 * songs near the top. The `"shuffle"` mode is plain Fisher-Yates — the
 * `"smart"` mode is this file.
 *
 * Weighting (the "smart" in smart shuffle, beyond Spotless): a song the
 * user favorited, or played recently, weighs more — it is picked earlier
 * in a shuffled order and more often as a radio/next pick. The weights
 * come only from on-device data the app already keeps (the favorites set
 * and the recents feed); there is no invented listening history, and a
 * user with no favorites and no recents gets weight 1 everywhere, i.e.
 * exactly the unweighted spread.
 *
 * Everything here is pure and deterministic given a `random` function, so
 * the tests can drive it with a seeded PRNG. `Math.random` is only the
 * default.
 */
import type { ShuffleMode, Track } from '../types/models';

/** Off → plain shuffle → smart shuffle → off (the button cycles). */
export function nextShuffleMode(mode: ShuffleMode): ShuffleMode {
  if (mode === 'off') return 'shuffle';
  if (mode === 'shuffle') return 'smart';
  return 'off';
}

/** Human label for a mode — used by aria-labels and the queue buttons. */
export function shuffleModeLabel(mode: ShuffleMode): string {
  if (mode === 'smart') return 'Smart shuffle';
  if (mode === 'shuffle') return 'Shuffle';
  return 'Off';
}

/** Primary artist, normalized for grouping (never the display string). */
export function primaryArtistOf(track: Track): string {
  const fromField = track.artist?.trim();
  if (fromField && fromField !== 'Unknown artist') return fromField.toLowerCase();
  const first = track.artists?.[0];
  const name = typeof first === 'string' ? first : first?.name;
  return (name ?? 'unknown artist').trim().toLowerCase() || 'unknown artist';
}

/** Album, normalized for the within-artist sub-spread. */
export function albumOf(track: Track): string {
  return (track.albumName ?? '').trim().toLowerCase();
}

/**
 * What the smart ordering weighs on. Both halves are on-device data the
 * app already keeps: `favoriteIds` is the favorites flag set, `recentIds`
 * is the recents feed, most-recent first.
 */
export interface ShuffleWeights {
  favoriteIds: ReadonlySet<string>;
  /** Most-recently-played first (the recents feed order). */
  recentIds: readonly string[];
}

export const EMPTY_WEIGHTS: ShuffleWeights = {
  favoriteIds: new Set<string>(),
  recentIds: [],
};

/**
 * Weight of one track: 1 by default, +2 for a favorite, +1 when it is
 * among the 10 most recent plays, +0.5 when it is anywhere in recents.
 * A favorite the user just played weighs 4; an unplayed, unfavorited
 * song weighs 1 and still appears — weighting tilts the order, it never
 * starves a song out of it.
 */
export function weightOf(track: Track, weights: ShuffleWeights): number {
  let weight = 1;
  if (weights.favoriteIds.has(track.videoId)) weight += 2;
  const recentIndex = weights.recentIds.indexOf(track.videoId);
  if (recentIndex >= 0) weight += recentIndex < 10 ? 1 : 0.5;
  return weight;
}

/** Candidate orders tried by the fewer-repeats pass (Spotless: 10). */
const CANDIDATES = 10;
/** Jitter width as a share of a group's step (Spotless: 0.2). */
const JITTER = 0.2;

type RandomFn = () => number;

function shuffledCopy<T>(list: readonly T[], random: RandomFn): T[] {
  const copy = [...list];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/**
 * LMS `balancedShuffle`: spread each group evenly over the list — a group
 * of `k` in a list of `n` lands at `offset + i * n/k + jitter` with a
 * random offset in `[0, n/k)`. Inside a group the members are themselves
 * spread by `sub` (albums), so one artist's songs alternate between their
 * albums instead of clumping. Returns a new array; the input is untouched.
 */
function balanced<T>(
  items: readonly T[],
  group: (item: T) => string,
  sub: ((item: T) => string) | null,
  random: RandomFn,
): T[] {
  const n = items.length;
  if (n < 2) return [...items];
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = group(item);
    const list = groups.get(key);
    if (list) list.push(item);
    else groups.set(key, [item]);
  }
  const positioned: { item: T; pos: number }[] = [];
  for (const members of groups.values()) {
    // Within an artist, spread by album the same way; with no sub-key the
    // members are just shuffled, so the order still varies run to run.
    const ordered = sub ? balanced(members, sub, null, random) : shuffledCopy(members, random);
    const k = ordered.length;
    const step = n / k;
    const offset = random() * step;
    ordered.forEach((item, i) => {
      const jitter = (random() - 0.5) * step * JITTER;
      positioned.push({ item, pos: offset + i * step + jitter });
    });
  }
  positioned.sort((a, b) => a.pos - b.pos);
  return positioned.map((entry) => entry.item);
}

/**
 * Best-effort repair for a same-artist adjacency: swap the second song
 * with the next later song by a different artist (or, failing that, an
 * earlier one). A list that is all one artist cannot be repaired and is
 * left as-is — there is no ordering that satisfies the rule.
 */
function fixAdjacent<T>(order: T[], key: (item: T) => string): void {
  for (let i = 0; i + 1 < order.length; i += 1) {
    if (key(order[i]) !== key(order[i + 1])) continue;
    let swap = -1;
    for (let j = i + 2; j < order.length; j += 1) {
      if (key(order[j]) !== key(order[i])) {
        swap = j;
        break;
      }
    }
    if (swap === -1) {
      for (let j = 0; j < i; j += 1) {
        if (key(order[j]) !== key(order[i])) {
          swap = j;
          break;
        }
      }
    }
    if (swap !== -1) {
      [order[i + 1], order[swap]] = [order[swap], order[i + 1]];
    }
  }
}

/**
 * Penalty of one candidate order (lower wins): same-artist neighbours
 * cost 10 each, a recently played song in the first third costs 5, and
 * every unit of weight in the first half *subtracts* 1, so favorites and
 * recent plays drift toward the front without ever pushing anything out.
 */
function penalty(
  order: readonly Track[],
  weights: ShuffleWeights,
): number {
  let score = 0;
  const firstThird = Math.max(1, Math.floor(order.length / 3));
  const firstHalf = Math.ceil(order.length / 2);
  order.forEach((track, index) => {
    if (index + 1 < order.length && primaryArtistOf(track) === primaryArtistOf(order[index + 1])) {
      score += 10;
    }
    if (index < firstThird && weights.recentIds.includes(track.videoId)) score += 5;
    if (index < firstHalf) score -= weightOf(track, weights) - 1;
  });
  return score;
}

/**
 * Smart-shuffle a list: the Spotless balanced spread, tried 10 times with
 * the lowest-penalty order kept. Every input track appears exactly once;
 * the input array is never mutated. Lists of 0–1 tracks come back as a
 * copy, unshuffled.
 */
export function smartShuffleOrder(
  tracks: readonly Track[],
  weights: ShuffleWeights = EMPTY_WEIGHTS,
  random: RandomFn = Math.random,
): Track[] {
  if (tracks.length < 2) return [...tracks];
  let best: Track[] | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < CANDIDATES; attempt += 1) {
    const order = balanced(tracks, primaryArtistOf, albumOf, random);
    fixAdjacent(order, primaryArtistOf);
    const score = penalty(order, weights);
    if (score < bestScore) {
      bestScore = score;
      best = order;
    }
  }
  return best ?? [...tracks];
}

export interface PickNextOptions {
  /** Songs already heard in this session — never picked while a fresh one exists. */
  playedIds?: ReadonlySet<string>;
  /** Artist of the song playing now — not repeated back-to-back if avoidable. */
  lastArtist?: string | null;
  weights?: ShuffleWeights;
}

/**
 * Weighted next pick from a candidate pool (queue advance in smart mode,
 * and the radio station's per-track pick): played songs are excluded
 * while any fresh candidate exists, the last artist is skipped while any
 * other artist exists, then the pick is a weighted draw — a favorite
 * weighs 3–4× an unplayed song, so liked songs come up more often but
 * every candidate can still be picked. Returns null for an empty pool.
 */
export function pickNextSmart(
  candidates: readonly Track[],
  options: PickNextOptions = {},
  random: RandomFn = Math.random,
): Track | null {
  if (!candidates.length) return null;
  const weights = options.weights ?? EMPTY_WEIGHTS;
  const playedIds = options.playedIds;
  let pool = playedIds
    ? candidates.filter((track) => !playedIds.has(track.videoId))
    : [...candidates];
  if (!pool.length) pool = [...candidates];
  const lastArtist = (options.lastArtist ?? '').trim().toLowerCase();
  if (lastArtist) {
    const otherArtist = pool.filter((track) => primaryArtistOf(track) !== lastArtist);
    if (otherArtist.length) pool = otherArtist;
  }
  let total = 0;
  const scored = pool.map((track) => {
    const weight = weightOf(track, weights);
    total += weight;
    return { track, weight };
  });
  let draw = random() * total;
  for (const entry of scored) {
    draw -= entry.weight;
    if (draw <= 0) return entry.track;
  }
  return scored[scored.length - 1].track;
}

/**
 * The radio station's per-track pick — same rule as a smart next pick:
 * nothing already heard in this station session, no back-to-back artist,
 * favorites and recent plays weighed up. The station itself is just this
 * pick repeated: each track's related songs are the next pool (see
 * `PlayerContext.buildNext`).
 */
export const pickRadioNext = pickNextSmart;

/**
 * Restore the plain order after shuffle is turned off: the queue is
 * re-sorted by the snapshot taken when shuffle was enabled. Tracks added
 * while shuffled (not in the snapshot) keep their relative order at the
 * end; tracks removed while shuffled are simply gone. The snapshot is
 * never mutated.
 */
export function restorePlainOrder<T extends { videoId: string }>(
  queue: readonly T[],
  snapshotIds: readonly string[],
): T[] {
  const rank = new Map(snapshotIds.map((id, index) => [id, index]));
  const known = queue.filter((track) => rank.has(track.videoId));
  const added = queue.filter((track) => !rank.has(track.videoId));
  known.sort(
    (a, b) => (rank.get(a.videoId) ?? 0) - (rank.get(b.videoId) ?? 0),
  );
  return [...known, ...added];
}
