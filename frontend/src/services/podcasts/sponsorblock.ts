/**
 * SponsorBlock — skip host-read sponsor spots on YouTube-backed episodes.
 *
 * Port of Spotless's `podcasts::sponsorblock`: the privacy-preserving
 * lookup — only the first 4 hex characters of `sha256(videoId)` leave
 * the device; the API answers every video under that prefix and the
 * match happens here. Answers (including "no segments") are cached for
 * a day. Data: sponsor.ajay.app, CC BY-NC-SA 4.0.
 *
 * **Scope limit, stated plainly:** the SponsorBlock database is keyed
 * by YouTube video id. RSS / iTunes episodes have no YouTube id, so for
 * them there is nothing to look up — the player only ever calls this
 * for an episode that carries a `youtubeVideoId` (a YouTube twin), which
 * no current Carmen source produces. The module, the toggle (off by
 * default) and the skip wiring are all shipped and tested, so the day a
 * YouTube-backed episode exists the skip works; until then it is dormant
 * rather than faked.
 *
 * Settings: `podcastSponsorBlock` (off by default) and the fixed default
 * categories sponsor / selfpromo / interaction.
 */

import type { SponsorBlockSegment } from './types';

export const SPONSORBLOCK_API = 'https://sponsor.ajay.app/api/skipSegments';
export const DEFAULT_SPONSORBLOCK_CATEGORIES = ['sponsor', 'selfpromo', 'interaction'] as const;
/** Segments shorter than this aren't worth a seek (usually mis-submissions). */
export const MIN_SEGMENT_SECS = 1.0;
export const SPONSORBLOCK_CACHE_TTL_MS = 24 * 3600 * 1000;

/** First 4 hex chars of sha256(videoId) — the API's hash-prefix lookup. */
export async function hashPrefix(videoId: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(videoId),
  );
  return Array.from(new Uint8Array(digest).slice(0, 2))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

export interface SponsorBlockResponseEntry {
  videoID?: string;
  segments?: {
    segment?: [number, number];
    category?: string;
    actionType?: string;
  }[];
}

/**
 * The answer for a hash prefix → this video's skippable segments, sorted,
 * in `categories`. Only `skip` actions count; `mute` and `chapter` never
 * skip (chapters are parsed separately in `chapters.ts`).
 */
export function parseSegments(
  payload: unknown,
  videoId: string,
  categories: readonly string[],
): SponsorBlockSegment[] {
  if (!Array.isArray(payload)) return [];
  const out: SponsorBlockSegment[] = [];
  for (const entry of payload as SponsorBlockResponseEntry[]) {
    if (!entry || entry.videoID !== videoId || !Array.isArray(entry.segments)) continue;
    for (const segment of entry.segments) {
      if (!segment || segment.actionType !== 'skip') continue;
      const category = segment.category;
      if (!category || !categories.includes(category)) continue;
      const [start, end] = segment.segment ?? [];
      if (typeof start !== 'number' || typeof end !== 'number') continue;
      if (end - start < MIN_SEGMENT_SECS) continue;
      out.push({ start, end, category });
    }
  }
  out.sort((a, b) => a.start - b.start);
  return out;
}

/**
 * The segment to skip at `pos`: one that `pos` is inside (not in its last
 * half second, so a seek landing exactly on `end` doesn't trigger again)
 * and that hasn't been skipped this play.
 */
export function skipAt(
  segments: readonly SponsorBlockSegment[],
  skipped: readonly boolean[],
  pos: number,
): number | null {
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    if (skipped[i]) continue;
    if (pos >= segment.start && pos < segment.end - 0.5) return i;
  }
  return null;
}

/** Fetch this video's segments (empty list on any error — never blocks playback). */
export async function fetchSegments(
  videoId: string,
  categories: readonly string[] = DEFAULT_SPONSORBLOCK_CATEGORIES,
  fetchImpl: typeof fetch = fetch,
): Promise<SponsorBlockSegment[]> {
  const prefix = await hashPrefix(videoId);
  const allCategories = [
    'sponsor',
    'selfpromo',
    'interaction',
    'intro',
    'outro',
    'preview',
    'music_offtopic',
    'filler',
    'chapter',
  ];
  const url =
    `${SPONSORBLOCK_API}/${prefix}` +
    `?categories=${encodeURIComponent(JSON.stringify(allCategories))}` +
    `&actionTypes=${encodeURIComponent(JSON.stringify(['skip', 'mute', 'chapter']))}`;
  let response: Response;
  try {
    response = await fetchImpl(url, { headers: { Accept: 'application/json' } });
  } catch {
    return [];
  }
  if (response.status === 404) return [];
  if (!response.ok) return [];
  try {
    return parseSegments(await response.json(), videoId, categories);
  } catch {
    return [];
  }
}
