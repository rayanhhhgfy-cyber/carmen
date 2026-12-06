import { describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_SPONSORBLOCK_CATEGORIES,
  fetchSegments,
  hashPrefix,
  parseSegments,
  skipAt,
} from './sponsorblock';

const PAYLOAD = [
  {
    videoID: 'other',
    segments: [
      { segment: [1.0, 50.0], category: 'sponsor', actionType: 'skip' },
    ],
  },
  {
    videoID: 'vid',
    segments: [
      { segment: [300.0, 360.5], category: 'sponsor', actionType: 'skip' },
      { segment: [10.0, 40.0], category: 'selfpromo', actionType: 'skip' },
      { segment: [500.0, 520.0], category: 'intro', actionType: 'skip' },
      { segment: [600.0, 600.4], category: 'sponsor', actionType: 'skip' },
      { segment: [700.0, 760.0], category: 'sponsor', actionType: 'mute' },
    ],
  },
];

describe('hashPrefix', () => {
  it('is 4 hex chars of sha256, stable per video', async () => {
    const prefix = await hashPrefix('dQw4w9WgXcQ');
    expect(prefix).toHaveLength(4);
    expect(prefix).toMatch(/^[0-9a-f]{4}$/);
    expect(await hashPrefix('dQw4w9WgXcQ')).toBe(prefix);
    expect(await hashPrefix('other')).not.toBe(prefix);
  });
});

describe('parseSegments', () => {
  it('keeps only this video, wanted categories, skip actions, >= 1s', () => {
    const segments = parseSegments(PAYLOAD, 'vid', [...DEFAULT_SPONSORBLOCK_CATEGORIES]);
    expect(segments).toHaveLength(2);
    expect(segments[0]!.category).toBe('selfpromo');
    expect(segments[1]!.end).toBe(360.5);
  });

  it('returns [] for non-arrays and other videos', () => {
    expect(parseSegments(null, 'vid', ['sponsor'])).toEqual([]);
    expect(parseSegments(PAYLOAD, 'nobody', ['sponsor'])).toEqual([]);
  });
});

describe('skipAt', () => {
  const segments = [
    { start: 10, end: 40, category: 'sponsor' },
    { start: 100, end: 130, category: 'sponsor' },
  ];
  it('skips each segment once, and never in its last half second', () => {
    const skipped = [false, false];
    expect(skipAt(segments, skipped, 5)).toBeNull();
    expect(skipAt(segments, skipped, 10.2)).toBe(0);
    skipped[0] = true;
    expect(skipAt(segments, skipped, 20)).toBeNull();
    expect(skipAt(segments, skipped, 129.6)).toBeNull();
    expect(skipAt(segments, skipped, 100)).toBe(1);
  });
});

describe('fetchSegments', () => {
  it('queries the hash prefix, not the video id', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(PAYLOAD), { status: 200 }),
    );
    const segments = await fetchSegments('vid', ['sponsor'], fetchImpl);
    const url = String(fetchImpl.mock.calls[0]![0]);
    expect(url).toContain('/api/skipSegments/');
    expect(url).not.toContain('vid');
    expect(segments).toHaveLength(1);
    expect(segments[0]!.start).toBe(300);
  });

  it('is [] on 404 and on network errors', async () => {
    const notFound = vi.fn().mockResolvedValue(new Response('[]', { status: 404 }));
    expect(await fetchSegments('vid', ['sponsor'], notFound)).toEqual([]);
    const failing = vi.fn().mockRejectedValue(new Error('down'));
    expect(await fetchSegments('vid', ['sponsor'], failing)).toEqual([]);
  });
});
