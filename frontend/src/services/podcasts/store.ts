/**
 * Podcast persistence — follows, per-episode resume positions, and the
 * cached episode lists of followed shows.
 *
 * One mechanism on both backends: the `settings` key/value repo (SQLite
 * in Tauri, IndexedDB in the browser — see `db/repos/settings`), so no
 * migration is needed. Values are JSON blobs under `podcasts.*` keys;
 * the settings store itself only ever reads its own typed keys, so these
 * never collide with it.
 *
 * A synchronous in-memory cache sits in front: the player needs the
 * resume position synchronously inside the load effect (see
 * `player/PlayerContext`), so `hydratePodcastStore()` runs during boot
 * in `main.tsx` before React renders, exactly like `hydrateSettings`.
 */

import { getSetting, setSetting } from '../../db/repos/settings';
import type { EpisodeProgress, PodcastEpisode, PodcastFollow, PodcastShow } from './types';

const FOLLOWS_KEY = 'podcasts.follows.v1';
const PROGRESS_KEY = 'podcasts.progress.v1';
const FEED_CACHE_PREFIX = 'podcasts.feed.v1.';

function feedCacheKey(feedUrl: string): string {
  let hash = 0;
  for (let i = 0; i < feedUrl.length; i++) {
    hash = (hash * 31 + feedUrl.charCodeAt(i)) | 0;
  }
  return `${FEED_CACHE_PREFIX}${Math.abs(hash).toString(36)}`;
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as T;
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

// ── In-memory cache (hydrated at boot, written through on every change) ──

let followsCache: PodcastFollow[] = [];
let progressCache: Record<string, EpisodeProgress> = {};
let hydrated = false;

export function isPodcastStoreHydrated(): boolean {
  return hydrated;
}

export async function hydratePodcastStore(): Promise<void> {
  if (hydrated) return;
  hydrated = true;
  const [followsRaw, progressRaw] = await Promise.all([
    getSetting(FOLLOWS_KEY).catch(() => null),
    getSetting(PROGRESS_KEY).catch(() => null),
  ]);
  followsCache = parseJson<PodcastFollow[]>(followsRaw, []);
  progressCache = parseJson<Record<string, EpisodeProgress>>(progressRaw, {});
}

/** Synchronous read for the player — valid after boot hydration. */
export function getFollowsSync(): PodcastFollow[] {
  return followsCache;
}

export function isFollowed(feedUrl: string): boolean {
  return followsCache.some((follow) => follow.feedUrl === feedUrl);
}

export function getEpisodeProgressSync(episodeId: string): EpisodeProgress | null {
  return progressCache[episodeId] ?? null;
}

// ── Follows ────────────────────────────────────────────────────────────────

export async function getFollows(): Promise<PodcastFollow[]> {
  await hydratePodcastStore();
  return followsCache;
}

export async function followShow(show: PodcastShow): Promise<PodcastFollow[]> {
  await hydratePodcastStore();
  if (!followsCache.some((follow) => follow.feedUrl === show.feedUrl)) {
    followsCache = [
      ...followsCache,
      {
        feedUrl: show.feedUrl,
        title: show.title,
        author: show.author,
        thumbnail: show.thumbnail,
        followedAt: Date.now(),
        etag: null,
        lastModified: null,
      },
    ];
    await setSetting(FOLLOWS_KEY, JSON.stringify(followsCache)).catch(() => {});
  }
  return followsCache;
}

export async function unfollowShow(feedUrl: string): Promise<PodcastFollow[]> {
  await hydratePodcastStore();
  followsCache = followsCache.filter((follow) => follow.feedUrl !== feedUrl);
  await Promise.all([
    setSetting(FOLLOWS_KEY, JSON.stringify(followsCache)).catch(() => {}),
    setSetting(feedCacheKey(feedUrl), '').catch(() => {}),
  ]);
  return followsCache;
}

export async function updateFollowValidators(
  feedUrl: string,
  etag: string | null,
  lastModified: string | null,
): Promise<void> {
  await hydratePodcastStore();
  followsCache = followsCache.map((follow) =>
    follow.feedUrl === feedUrl ? { ...follow, etag, lastModified } : follow,
  );
  await setSetting(FOLLOWS_KEY, JSON.stringify(followsCache)).catch(() => {});
}

// ── Episode cache (per followed feed) ──────────────────────────────────────

export async function getCachedEpisodes(feedUrl: string): Promise<PodcastEpisode[] | null> {
  const raw = await getSetting(feedCacheKey(feedUrl)).catch(() => null);
  const episodes = parseJson<PodcastEpisode[] | null>(raw, null);
  return Array.isArray(episodes) ? episodes : null;
}

export async function setCachedEpisodes(
  feedUrl: string,
  episodes: PodcastEpisode[],
): Promise<void> {
  await setSetting(feedCacheKey(feedUrl), JSON.stringify(episodes)).catch(() => {});
}

// ── Resume positions ───────────────────────────────────────────────────────

export async function saveEpisodeProgress(progress: EpisodeProgress): Promise<void> {
  progressCache = { ...progressCache, [progress.episodeId]: progress };
  await setSetting(PROGRESS_KEY, JSON.stringify(progressCache)).catch(() => {});
}

export async function clearEpisodeProgress(episodeId: string): Promise<void> {
  if (!progressCache[episodeId]) return;
  const next = { ...progressCache };
  delete next[episodeId];
  progressCache = next;
  await setSetting(PROGRESS_KEY, JSON.stringify(progressCache)).catch(() => {});
}
