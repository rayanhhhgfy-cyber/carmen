/**
 * Podcast domain model (Phase 3 — Spotless stream E, ported, not copied:
 * the approach is Spotless's — RSS shows keyed by feed URL, episodes as
 * `PODURL:` ids, iTunes Search for discovery, OPML for subscriptions,
 * SponsorBlock for YouTube-backed episodes, Podlove JSON chapters — the
 * code here is Carmen's own).
 *
 * A podcast episode plays through the normal player as a `Track` whose
 * `videoId` is `PODURL:` + the percent-encoded enclosure URL (see
 * `playback.ts`). The player resolves that id straight to the enclosure —
 * podcast audio comes from the publisher's feed, never from InnerTube or
 * the Render relay, so the Settings playback-source switcher does not
 * apply to it (see `playback.ts`).
 */

export interface PodcastShow {
  /** The feed URL — the show's stable id. */
  id: string;
  title: string;
  author: string;
  description: string | null;
  thumbnail: string | null;
  feedUrl: string;
  itunesId: number | null;
  episodeCount: number | null;
  /** `<itunes:type>serial</itunes:type>` — oldest-first listening order. */
  serial: boolean;
}

export interface PodcastEpisode {
  /** `PODURL:` + percent-encoded enclosure URL — also the player's Track id. */
  id: string;
  showId: string;
  showTitle: string;
  title: string;
  description: string | null;
  /** Unix seconds. */
  publishedAt: number | null;
  durationSecs: number | null;
  enclosureUrl: string;
  isVideo: boolean;
  thumbnail: string | null;
  guid: string | null;
  /** Podcasting 2.0 `<podcast:chapters>` JSON URL, when the feed gives one. */
  chaptersUrl: string | null;
  /** YouTube video id when the episode is a YouTube twin (SponsorBlock key). */
  youtubeVideoId: string | null;
}

export interface PodcastChapter {
  startSecs: number;
  endSecs: number | null;
  title: string;
  startLabel: string;
  durationLabel: string;
  img: string | null;
  url: string | null;
}

export interface SponsorBlockSegment {
  start: number;
  end: number;
  category: string;
}

/** One follow, as stored (the show snapshot is refreshed on feed fetch). */
export interface PodcastFollow {
  feedUrl: string;
  title: string;
  author: string;
  thumbnail: string | null;
  followedAt: number;
  /** Validators from the last fetch, so refreshes are cheap 304s. */
  etag: string | null;
  lastModified: string | null;
}

/** Resume state for one episode. */
export interface EpisodeProgress {
  episodeId: string;
  positionSecs: number;
  durationSecs: number | null;
  played: boolean;
  updatedAt: number;
}

/** `HH:MM:SS` / `MM:SS` for chapter rows and episode durations. */
export function formatDuration(totalSecs: number): string {
  const secs = Math.max(0, Math.floor(totalSecs));
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** "2min", "1hr", "1hr 5min" — the chapter length label (Spotless's sheet). */
export function formatChapterLength(secs: number): string {
  const mins = Math.max(1, Math.round(Math.max(0, secs) / 60));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h === 0) return `${m}min`;
  if (m === 0) return `${h}hr`;
  return `${h}hr ${m}min`;
}

/** Short relative date for episode rows ("12 Dec 2026"). */
export function formatEpisodeDate(publishedAt: number | null): string {
  if (!publishedAt) return '';
  try {
    return new Date(publishedAt * 1000).toLocaleDateString(undefined, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
  } catch {
    return '';
  }
}
