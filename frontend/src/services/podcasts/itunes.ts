/**
 * Directory search — the public Apple Podcasts directory through the
 * keyless iTunes Search API (`media=podcast`), exactly as Spotless's
 * `podcasts::itunes` does it. No key, no account, ~20 calls/min per IP.
 *
 * Only shows with a feed URL are returned: without one there is nothing
 * Carmen can play. Episode search returns episodes playing their
 * enclosure straight from the iTunes payload.
 */

import { rssId } from './rss';
import type { PodcastEpisode, PodcastShow } from './types';

const ITUNES_SEARCH_URL = 'https://itunes.apple.com/search';

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function parseShow(result: Record<string, unknown>): PodcastShow | null {
  const feedUrl = str(result.feedUrl);
  const title = str(result.collectionName);
  if (!feedUrl || !title) return null;
  return {
    id: feedUrl,
    title,
    author: str(result.artistName) ?? '',
    description: null,
    thumbnail: str(result.artworkUrl600) ?? str(result.artworkUrl100) ?? null,
    feedUrl,
    itunesId: num(result.collectionId),
    episodeCount: num(result.trackCount),
    serial: false,
  };
}

function parseEpisode(result: Record<string, unknown>): PodcastEpisode | null {
  if (result.wrapperType !== 'podcastEpisode') return null;
  const url = str(result.episodeUrl);
  const title = str(result.trackName);
  if (!url || !title) return null;
  const releaseDate = str(result.releaseDate);
  const publishedAt = releaseDate ? Date.parse(releaseDate) : NaN;
  const trackTime = num(result.trackTimeMillis);
  return {
    id: rssId(url),
    showId: str(result.feedUrl) ?? '',
    showTitle: str(result.collectionName) ?? '',
    title,
    description: str(result.description) ?? null,
    publishedAt: Number.isFinite(publishedAt) ? Math.floor(publishedAt / 1000) : null,
    durationSecs: trackTime && trackTime > 0 ? Math.floor(trackTime / 1000) : null,
    enclosureUrl: url,
    isVideo: result.episodeContentType === 'video',
    thumbnail: str(result.artworkUrl600) ?? str(result.artworkUrl160) ?? null,
    guid: str(result.episodeGuid),
    chaptersUrl: null,
    youtubeVideoId: null,
  };
}

async function searchItunes(
  params: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<Record<string, unknown>[]> {
  const url = `${ITUNES_SEARCH_URL}?${new URLSearchParams(params).toString()}`;
  const response = await fetchImpl(url, { headers: { Accept: 'application/json' } });
  if (!response.ok) throw new Error(`podcast search failed: HTTP ${response.status}`);
  const payload = (await response.json()) as { results?: unknown };
  const results = Array.isArray(payload?.results) ? payload.results : [];
  return results.filter(
    (entry): entry is Record<string, unknown> =>
      typeof entry === 'object' && entry !== null,
  );
}

/** Search shows by name. Empty query → no request, no results. */
export async function searchShows(
  term: string,
  limit = 25,
  fetchImpl: typeof fetch = fetch,
): Promise<PodcastShow[]> {
  const query = term.trim();
  if (!query) return [];
  const results = await searchItunes(
    { media: 'podcast', entity: 'podcast', term: query, limit: String(limit) },
    fetchImpl,
  );
  const seen = new Set<string>();
  const shows: PodcastShow[] = [];
  for (const result of results) {
    const show = parseShow(result);
    if (show && !seen.has(show.feedUrl)) {
      seen.add(show.feedUrl);
      shows.push(show);
    }
  }
  return shows;
}

/** Search episodes by name — each carries its enclosure URL. */
export async function searchEpisodes(
  term: string,
  limit = 25,
  fetchImpl: typeof fetch = fetch,
): Promise<PodcastEpisode[]> {
  const query = term.trim();
  if (!query) return [];
  const results = await searchItunes(
    { media: 'podcast', entity: 'podcastEpisode', term: query, limit: String(limit) },
    fetchImpl,
  );
  const seen = new Set<string>();
  const episodes: PodcastEpisode[] = [];
  for (const result of results) {
    const episode = parseEpisode(result);
    if (episode && !seen.has(episode.id)) {
      seen.add(episode.id);
      episodes.push(episode);
    }
  }
  return episodes;
}
