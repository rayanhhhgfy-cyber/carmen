/**
 * Podcast playback — the bridge between episodes and the normal player.
 *
 * An episode becomes a `Track` whose `videoId` is its `PODURL:` id (see
 * `rss.ts`). The player resolves that id straight to the enclosure URL:
 *
 * - podcast audio comes from the publisher's feed, never from InnerTube
 *   or the Render relay — the Settings playback-source switcher (Auto /
 *   YouTube Music / Render Relay) does not apply to it, and the player
 *   must never send a `PODURL:` id to `/stream` (see `PlayerContext`:
 *   the podcast source sits above `remoteSourceFor` in the chain, and
 *   the direct-resolve / stream-cache legs are skipped for it);
 * - a downloaded episode plays from its local file through the same
 *   `localAssetSource` / `localBlobSource` chain as a downloaded song;
 * - speed, crossfade-skip, queue, history and the sleep timer are the
 *   player's own — episodes reuse them unchanged. Crossfade is skipped
 *   for episodes (speech should not overlap); the watchdog advances the
 *   queue at the episode's metadata duration, as for songs.
 *
 * Downloads reuse the download machinery (`insertDownload` + the job
 * store) but fetch the enclosure directly instead of `/stream`. The
 * folder is `pod-<hash>` — a `PODURL:` id contains an encoded URL and
 * must never become a filesystem path.
 */

import { insertDownload } from '../../db/repos/downloads';
import { isDownloaded, markDownloaded, type AudioSource } from '../../offline/source';
import { songFolder, writeBinary, writeText } from '../../offline/storage';
import type { Track } from '../../types/models';
import { patchJob, setNotice } from '../../utils/downloadsStore';
import { fetchFeed } from './rss';
import {
  getCachedEpisodes,
  getFollows,
  setCachedEpisodes,
  updateFollowValidators,
} from './store';
import type { PodcastEpisode } from './types';

export function isPodcastTrack(track: Track | null | undefined): boolean {
  // Direct-enclosure tracks: podcast episodes (`PODURL:`) and audiobook
  // chapters (`ABOOK:`) alike — both play their file straight from the
  // source, never from the music ladder. `isAudiobookTrack` (audiobooks
  // service) is the narrower check for chapters only.
  return (
    !!track?.videoId.startsWith('PODURL:') || !!track?.videoId.startsWith('ABOOK:')
  );
}

/** The enclosure URL behind a podcast Track (null for songs). */
export function episodeAudioUrl(track: Track | null | undefined): string | null {
  if (!track) return null;
  const id = track.videoId;
  const prefix = id.startsWith('PODURL:')
    ? 'PODURL:'
    : id.startsWith('ABOOK:')
      ? 'ABOOK:'
      : null;
  if (!prefix) return null;
  try {
    return decodeURIComponent(id.slice(prefix.length));
  } catch {
    return null;
  }
}

/** The direct source for an episode Track — above the music ladder. */
export function podcastSourceFor(track: Track): AudioSource | null {
  const url = episodeAudioUrl(track);
  return url ? { url, kind: 'podcast' } : null;
}

/** An episode as the player sees it: show = artist, episode = title. */
export function episodeToTrack(episode: PodcastEpisode): Track {
  return {
    videoId: episode.id,
    title: episode.title,
    artists: episode.showTitle ? [episode.showTitle] : [],
    artist: episode.showTitle || episode.showId,
    album: { name: episode.showTitle, id: null },
    albumName: episode.showTitle,
    duration: null,
    durationSeconds: episode.durationSecs,
    artwork: episode.thumbnail,
    year: null,
    releaseDate: episode.publishedAt
      ? new Date(episode.publishedAt * 1000).toISOString().slice(0, 10)
      : null,
    isExplicit: false,
    playlistId: null,
  };
}

/** Played when the playhead is past 95% or within 60 s of the end. */
export function isEpisodeFinished(positionSecs: number, durationSecs: number | null): boolean {
  if (durationSecs && durationSecs > 0) {
    return positionSecs >= durationSecs - 60 || positionSecs / durationSecs >= 0.95;
  }
  return false;
}

/** Short stable hash for the download folder (never the raw URL). */
export function episodeFolderId(episode: PodcastEpisode): string {
  let hash = 0;
  const url = episode.enclosureUrl;
  for (let i = 0; i < url.length; i++) {
    hash = (hash * 31 + url.charCodeAt(i)) | 0;
  }
  return `pod-${Math.abs(hash).toString(36)}`;
}

function audioExtension(contentType: string | null, url: string): string {
  const byType: Record<string, string> = {
    'audio/mpeg': 'mp3',
    'audio/mp4': 'm4a',
    'audio/x-m4a': 'm4a',
    'audio/ogg': 'ogg',
    'audio/opus': 'opus',
    'audio/webm': 'webm',
    'video/mp4': 'mp4',
    'video/webm': 'webm',
  };
  if (contentType) {
    const base = contentType.split(';')[0]!.trim().toLowerCase();
    if (byType[base]) return byType[base]!;
  }
  const ext = url.split('?')[0]!.split('.').pop()?.toLowerCase() ?? '';
  return ['mp3', 'm4a', 'ogg', 'opus', 'webm', 'mp4'].includes(ext) ? ext : 'mp3';
}

/**
 * Download one episode for offline listening: enclosure bytes +
 * artwork + an `episode.json` payload next to them, recorded through
 * the normal download catalogue so playback, the Downloads page and
 * deletion all work unchanged. Reports progress through the shared
 * download job store. Never throws — failures land in the job.
 */
export async function downloadEpisode(episode: PodcastEpisode): Promise<void> {
  const track = episodeToTrack(episode);
  const videoId = track.videoId;
  if (isDownloaded(videoId)) {
    patchJob(videoId, { title: track.title, status: 'done', step: 'Saved', progress: 1 });
    return;
  }
  patchJob(videoId, {
    title: track.title,
    track,
    status: 'running',
    step: 'Downloading episode',
    progress: 0,
    error: undefined,
  });
  try {
    const folderId = episodeFolderId(episode);
    const folder = await songFolder(folderId);
    if (!folder) throw new Error('Could not open the download folder');

    const response = await fetch(episode.enclosureUrl, { cache: 'no-store' });
    if (!response.ok) throw new Error(`episode request failed (${response.status})`);
    const total = Number(response.headers.get('content-length')) || 0;
    const chunks: Uint8Array[] = [];
    let loaded = 0;
    if (response.body && total) {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        loaded += value.length;
        patchJob(videoId, {
          step: 'Downloading episode',
          progress: Math.min(loaded / total, 1),
          loadedBytes: loaded,
          totalBytes: total,
        });
      }
    } else {
      const buffer = await response.arrayBuffer();
      chunks.push(new Uint8Array(buffer));
      loaded = buffer.byteLength;
    }
    const bytes = new Uint8Array(loaded);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    const ext = audioExtension(response.headers.get('content-type'), episode.enclosureUrl);
    const audioPath = `${folder}/audio.${ext}`;
    await writeBinary(audioPath, bytes);

    let artworkPath: string | null = null;
    if (episode.thumbnail) {
      try {
        const art = await fetch(episode.thumbnail, { cache: 'no-store' });
        if (art.ok) {
          const artBytes = new Uint8Array(await art.arrayBuffer());
          const artType = (art.headers.get('content-type') ?? '').toLowerCase();
          const artExt = artType.includes('png')
            ? 'png'
            : artType.includes('webp')
              ? 'webp'
              : 'jpg';
          artworkPath = `${folder}/artwork.${artExt}`;
          await writeBinary(artworkPath, artBytes);
        }
      } catch {
        artworkPath = null;
      }
    }
    await writeText(`${folder}/episode.json`, JSON.stringify(episode));

    await insertDownload({
      track,
      audioPath,
      artworkPath,
      lyricsPath: null,
      lyricsSynced: false,
      bytes: loaded,
    });
    markDownloaded({
      videoId,
      audioPath,
      artworkPath,
      lyricsPath: null,
      lyricsSynced: false,
      downloadedAt: Date.now(),
    });
    patchJob(videoId, { status: 'done', step: 'Saved', progress: 1 });
  } catch (cause) {
    const message = (cause as Error)?.message ?? 'Could not download the episode';
    patchJob(videoId, { status: 'error', step: 'Failed', error: message });
    setNotice('error', `Could not download “${episode.title}” — ${message}`);
  }
}

/**
 * Refresh every followed feed (conditional GET when validators exist)
 * and return the merged new-episodes list, newest first. Feeds that
 * answer 304 keep their cached episodes.
 */
export async function refreshFollowedFeeds(): Promise<PodcastEpisode[]> {
  const follows = await getFollows();
  const all: PodcastEpisode[] = [];
  for (const follow of follows) {
    try {
      const cached = await getCachedEpisodes(follow.feedUrl);
      const fetched = await fetchFeed(
        follow.feedUrl,
        { etag: follow.etag, lastModified: follow.lastModified },
      );
      if (!fetched) {
        if (cached) all.push(...cached);
        continue;
      }
      await setCachedEpisodes(follow.feedUrl, fetched.episodes);
      await updateFollowValidators(follow.feedUrl, fetched.etag, fetched.lastModified);
      all.push(...fetched.episodes);
    } catch {
      const cached = await getCachedEpisodes(follow.feedUrl).catch(() => null);
      if (cached) all.push(...cached);
    }
  }
  all.sort((a, b) => (b.publishedAt ?? 0) - (a.publishedAt ?? 0));
  return all;
}
