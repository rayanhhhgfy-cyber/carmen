/**
 * Tests for the Phase 6 smart shuffle + radio picks
 * (`player/smartShuffle.ts`) — the Spotless balanced-spread port, the
 * weighting from on-device favorites/recents, and the no-repeat /
 * artist-spacing rules. All randomness comes from a seeded PRNG, so
 * every assertion is deterministic.
 */
import { describe, expect, it } from 'vitest';

import type { Track } from '../types/models';
import {
  nextShuffleMode,
  pickNextSmart,
  pickRadioNext,
  primaryArtistOf,
  restorePlainOrder,
  smartShuffleOrder,
  weightOf,
  type ShuffleWeights,
} from './smartShuffle';

/** mulberry32 — small deterministic PRNG for the tests. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeTrack(videoId: string, artist: string, album = ''): Track {
  return {
    videoId,
    title: videoId,
    artists: [artist],
    artist,
    album: album ? { name: album, id: null } : null,
    albumName: album,
    duration: null,
    durationSeconds: 200,
    artwork: null,
    year: null,
    releaseDate: null,
    isExplicit: false,
    playlistId: null,
  };
}

const NO_WEIGHTS: ShuffleWeights = { favoriteIds: new Set(), recentIds: [] };

describe('nextShuffleMode', () => {
  it('cycles off → shuffle → smart → off', () => {
    expect(nextShuffleMode('off')).toBe('shuffle');
    expect(nextShuffleMode('shuffle')).toBe('smart');
    expect(nextShuffleMode('smart')).toBe('off');
  });
});

describe('primaryArtistOf', () => {
  it('normalizes the artist field for grouping', () => {
    expect(primaryArtistOf(makeTrack('a', 'Fairuz'))).toBe('fairuz');
    expect(primaryArtistOf(makeTrack('b', '  Umm Kulthum  '))).toBe('umm kulthum');
  });
});

describe('weightOf', () => {
  it('weighs favorites and recent plays up, everything else at 1', () => {
    const weights: ShuffleWeights = {
      favoriteIds: new Set(['fav']),
      recentIds: ['recent-top', 'x', 'x', 'x', 'x', 'x', 'x', 'x', 'x', 'x', 'x', 'recent-late'],
    };
    expect(weightOf(makeTrack('plain', 'A'), weights)).toBe(1);
    expect(weightOf(makeTrack('fav', 'A'), weights)).toBe(3);
    expect(weightOf(makeTrack('recent-top', 'A'), weights)).toBe(2);
    expect(weightOf(makeTrack('recent-late', 'A'), weights)).toBe(1.5);
    expect(weightOf(makeTrack('fav', 'A'), { ...weights, recentIds: ['fav'] })).toBe(4);
  });
});

describe('smartShuffleOrder', () => {
  it('returns every track exactly once and never mutates the input', () => {
    const tracks = [
      makeTrack('a1', 'Artist A'),
      makeTrack('a2', 'Artist A'),
      makeTrack('b1', 'Artist B'),
      makeTrack('c1', 'Artist C'),
    ];
    const before = [...tracks];
    const ordered = smartShuffleOrder(tracks, NO_WEIGHTS, seededRandom(7));
    expect(ordered.map((t) => t.videoId).sort()).toEqual(['a1', 'a2', 'b1', 'c1']);
    expect(tracks).toEqual(before);
  });

  it('spreads one artist evenly instead of clumping them', () => {
    // 5 songs by A, 5 by B, 5 by C: a naive shuffle clumps; the spread
    // must never put the same artist twice in a row.
    const tracks = [
      ...Array.from({ length: 5 }, (_, i) => makeTrack(`a${i}`, 'Artist A')),
      ...Array.from({ length: 5 }, (_, i) => makeTrack(`b${i}`, 'Artist B')),
      ...Array.from({ length: 5 }, (_, i) => makeTrack(`c${i}`, 'Artist C')),
    ];
    for (let seed = 1; seed <= 20; seed += 1) {
      const ordered = smartShuffleOrder(tracks, NO_WEIGHTS, seededRandom(seed));
      for (let i = 0; i + 1 < ordered.length; i += 1) {
        expect(primaryArtistOf(ordered[i])).not.toBe(primaryArtistOf(ordered[i + 1]));
      }
    }
  });

  it('keeps a single-artist list intact (nothing to spread)', () => {
    const tracks = Array.from({ length: 4 }, (_, i) => makeTrack(`a${i}`, 'Solo'));
    const ordered = smartShuffleOrder(tracks, NO_WEIGHTS, seededRandom(3));
    expect(ordered.map((t) => t.videoId).sort()).toEqual(['a0', 'a1', 'a2', 'a3']);
  });

  it('passes 0–1 track lists through as copies', () => {
    expect(smartShuffleOrder([], NO_WEIGHTS, seededRandom(1))).toEqual([]);
    const one = [makeTrack('only', 'A')];
    const out = smartShuffleOrder(one, NO_WEIGHTS, seededRandom(1));
    expect(out).toEqual(one);
    expect(out).not.toBe(one);
  });

  it('drifts favorites toward the front without starving the rest', () => {
    // 12 tracks, 3 of them favorites, 3 distinct artists each: over
    // many seeded runs the favorites' mean position must be clearly
    // ahead of the plain tracks' — while every track still appears.
    const tracks = Array.from({ length: 12 }, (_, i) =>
      makeTrack(`t${i}`, `Artist ${i % 3}`),
    );
    const weights: ShuffleWeights = {
      favoriteIds: new Set(['t0', 't1', 't2']),
      recentIds: [],
    };
    let favPositions = 0;
    let plainPositions = 0;
    let runs = 0;
    for (let seed = 1; seed <= 40; seed += 1) {
      const ordered = smartShuffleOrder(tracks, weights, seededRandom(seed));
      expect(ordered).toHaveLength(12);
      ordered.forEach((track, index) => {
        if (weights.favoriteIds.has(track.videoId)) favPositions += index;
        else plainPositions += index;
      });
      runs += 1;
    }
    const favMean = favPositions / (3 * runs);
    const plainMean = plainPositions / (9 * runs);
    expect(favMean).toBeLessThan(plainMean);
    expect(favMean).toBeLessThan(5.5); // front half on average
  });
});

describe('pickNextSmart / pickRadioNext', () => {
  const pool = [
    makeTrack('a1', 'Artist A'),
    makeTrack('a2', 'Artist A'),
    makeTrack('b1', 'Artist B'),
    makeTrack('c1', 'Artist C'),
  ];

  it('returns null for an empty pool', () => {
    expect(pickNextSmart([])).toBeNull();
  });

  it('never picks a song already played while a fresh one exists', () => {
    const played = new Set(['a1', 'a2', 'b1']);
    for (let seed = 1; seed <= 20; seed += 1) {
      expect(pickNextSmart(pool, { playedIds: played }, seededRandom(seed))?.videoId).toBe('c1');
    }
  });

  it('falls back to the played pool when everything was heard', () => {
    const played = new Set(pool.map((t) => t.videoId));
    const pick = pickNextSmart(pool, { playedIds: played }, seededRandom(4));
    expect(pick).not.toBeNull();
    expect(pool.map((t) => t.videoId)).toContain(pick?.videoId);
  });

  it('does not repeat the last artist back-to-back while another artist exists', () => {
    for (let seed = 1; seed <= 20; seed += 1) {
      const pick = pickNextSmart(pool, { lastArtist: 'Artist A' }, seededRandom(seed));
      expect(primaryArtistOf(pick as Track)).not.toBe('artist a');
    }
  });

  it('still picks when every candidate shares the last artist', () => {
    const sameArtist = [makeTrack('a1', 'Artist A'), makeTrack('a2', 'Artist A')];
    const pick = pickNextSmart(sameArtist, { lastArtist: 'Artist A' }, seededRandom(2));
    expect(pick).not.toBeNull();
  });

  it('weighs favorites up in the draw', () => {
    // One favorite among 4 candidates, weight 3 vs 1: over 200 seeded
    // draws the favorite must win clearly more than its 1-in-4 share.
    const weights: ShuffleWeights = { favoriteIds: new Set(['b1']), recentIds: [] };
    let favWins = 0;
    const draws = 200;
    for (let i = 0; i < draws; i += 1) {
      const pick = pickNextSmart(pool, { weights }, seededRandom(1000 + i));
      if (pick?.videoId === 'b1') favWins += 1;
    }
    expect(favWins).toBeGreaterThan(draws / 4);
  });

  it('chains a radio station without immediate repeats', () => {
    // Simulate a station: each step's "related" pool is fresh tracks
    // from a rotating cast; the pick must never repeat the song just
    // heard, and never repeat its artist back-to-back while the pool
    // offers another artist.
    const played = new Set<string>();
    let last: Track | null = null;
    const cast = ['Artist A', 'Artist B', 'Artist C', 'Artist D'];
    for (let step = 0; step < 20; step += 1) {
      const related = Array.from({ length: 6 }, (_, i) =>
        makeTrack(`s${step}-${i}`, cast[(step + i) % cast.length]),
      );
      const pick = pickRadioNext(
        related,
        { playedIds: played, lastArtist: last ? primaryArtistOf(last) : null },
        seededRandom(50 + step),
      );
      expect(pick).not.toBeNull();
      expect(played.has(pick?.videoId ?? '')).toBe(false);
      if (last) {
        expect(primaryArtistOf(pick as Track)).not.toBe(primaryArtistOf(last));
      }
      played.add(pick?.videoId as string);
      last = pick;
    }
  });
});

describe('restorePlainOrder', () => {
  it('restores the snapshot order, with tracks added while shuffled at the end', () => {
    const queue = [
      makeTrack('c', 'C'),
      makeTrack('a', 'A'),
      makeTrack('b', 'B'),
      makeTrack('new', 'N'),
    ];
    expect(restorePlainOrder(queue, ['a', 'b', 'c']).map((t) => t.videoId)).toEqual([
      'a',
      'b',
      'c',
      'new',
    ]);
  });

  it('drops tracks removed while shuffled', () => {
    const queue = [makeTrack('b', 'B'), makeTrack('a', 'A')];
    expect(restorePlainOrder(queue, ['a', 'b', 'gone']).map((t) => t.videoId)).toEqual([
      'a',
      'b',
    ]);
  });
});
