/**
 * Audiobook playback — the bridge between chapters and the normal player.
 *
 * A chapter is a `PodcastEpisode` (see `ia.ts`: `parseMetadata` builds
 * them with show id `abook:<identifier>`), and its Track id is `ABOOK:`
 * + the percent-encoded chapter file URL. The player resolves that id
 * straight to the archive.org file:
 *
 * - audiobook audio comes from the source's own file URLs, never from
 *   InnerTube or the Render relay — the Settings playback-source
 *   switcher does not apply to it, and the player must never send an
 *   `ABOOK:` id to `/stream` (see `PlayerContext`: the audiobook source
 *   sits above `remoteSourceFor` in the chain, next to the podcast one);
 * - the `ABOOK:` prefix (vs the podcast `PODURL:`) is what makes the
 *   badge read "Audiobook" — `audiobookSourceFor` returns kind
 *   `'audiobook'`, mapped in `player/sourceLabel.ts`;
 * - resume positions are the podcast store's per-episode positions
 *   (`EpisodeProgressSaver` saves every 5 s for `PODURL:` *and* `ABOOK:`
 *   tracks; `PlayerContext` resumes them the same way), so reopening a
 *   book continues where it stopped — a finished chapter was already
 *   cleared by the saver, so this never replays the end;
 * - speed, queue, history and the sleep timer are the player's own —
 *   chapters reuse them unchanged. Crossfade is skipped for chapters
 *   (speech should not overlap), exactly like podcast episodes.
 *
 * Downloads reuse the episode-download machinery (`downloadEpisode`):
 * the chapter file bytes + artwork + an `episode.json` payload, recorded
 * through the normal download catalogue. The folder is `pod-<hash>` —
 * an `ABOOK:` id contains an encoded URL and must never become a
 * filesystem path.
 */

import { isDownloaded, type AudioSource } from '../../offline/source';
import { downloadEpisode, episodeToTrack, isEpisodeFinished } from '../podcasts';
import { getEpisodeProgressSync } from '../podcasts/store';
import { isChapterFinishedSync } from './store';
import type { EpisodeProgress, PodcastEpisode } from '../podcasts/types';
import type { Track } from '../../types/models';
import type { AudiobookPage } from './types';

export function isAudiobookTrack(track: Track | null | undefined): boolean {
  return !!track?.videoId.startsWith('ABOOK:');
}

/** The chapter file URL behind an audiobook Track (null for anything else). */
export function chapterAudioUrl(track: Track | null | undefined): string | null {
  if (!track) return null;
  const id = track.videoId;
  if (!id.startsWith('ABOOK:')) return null;
  try {
    return decodeURIComponent(id.slice('ABOOK:'.length));
  } catch {
    return null;
  }
}

/** The direct source for a chapter Track — above the music ladder. */
export function audiobookSourceFor(track: Track): AudioSource | null {
  const url = chapterAudioUrl(track);
  return url ? { url, kind: 'audiobook' } : null;
}

/** A chapter as the player sees it: book = artist, chapter = title. */
export function chapterToTrack(chapter: PodcastEpisode): Track {
  return episodeToTrack(chapter);
}

/** All of a book's chapters as a queue, in reading order. */
export function bookToTracks(page: AudiobookPage): Track[] {
  return page.chapters.map((chapter) => chapterToTrack(chapter));
}

/** The saved position of one chapter (null when never started / finished). */
export function chapterProgress(chapter: PodcastEpisode): EpisodeProgress | null {
  return getEpisodeProgressSync(chapter.id);
}

/**
 * The book's listened fraction, 0..1, from its chapters' saved
 * positions (a finished chapter counts whole; an unfinished one counts
 * its position over its duration). Null when nothing is started yet.
 */
export function bookProgress(page: AudiobookPage): number | null {
  let listened = 0;
  let total = 0;
  let started = false;
  for (const chapter of page.chapters) {
    const duration = chapter.durationSecs ?? 0;
    if (duration <= 0) continue;
    total += duration;
    if (isChapterFinishedSync(chapter.id)) {
      started = true;
      listened += duration;
      continue;
    }
    const saved = getEpisodeProgressSync(chapter.id);
    if (saved && saved.positionSecs > 0) {
      started = true;
      listened += Math.min(saved.positionSecs, duration);
    }
  }
  if (!started || total <= 0) return null;
  return Math.min(1, listened / total);
}

/** True once every chapter with a known duration is finished. */
export function isBookFinished(page: AudiobookPage): boolean {
  const withDuration = page.chapters.filter(
    (c) => (c.durationSecs ?? 0) > 0,
  );
  if (!withDuration.length) return false;
  return withDuration.every((chapter) => isChapterFinishedSync(chapter.id));
}

/**
 * Where Play continues: the first unfinished chapter with a saved
 * position (resume mid-chapter), else the first unfinished chapter
 * with no saved position at all, else null (the whole book is finished
 * — start over from chapter 1 by hand). Finished chapters are read
 * from the finished set, not from missing progress: a cleared
 * position means "finished", never "never started".
 */
export function bookResume(
  page: AudiobookPage,
): { chapter: PodcastEpisode; positionSecs: number } | null {
  let firstUnstarted: PodcastEpisode | null = null;
  for (const chapter of page.chapters) {
    if (isChapterFinishedSync(chapter.id)) continue;
    const saved = getEpisodeProgressSync(chapter.id);
    if (saved && saved.positionSecs > 10) {
      if (!isEpisodeFinished(saved.positionSecs, saved.durationSecs)) {
        return { chapter, positionSecs: saved.positionSecs };
      }
      continue;
    }
    if (!saved && !firstUnstarted) firstUnstarted = chapter;
  }
  if (firstUnstarted) return { chapter: firstUnstarted, positionSecs: 0 };
  return null;
}

/** Download one chapter for offline listening (never throws — failures land in the job). */
export async function downloadChapter(chapter: PodcastEpisode): Promise<void> {
  await downloadEpisode(chapter);
}

/**
 * Download the whole book, chapter by chapter, skipping chapters that
 * are already on the device. Sequential on purpose: a book is dozens of
 * files, and parallel chapter downloads would fight the song downloads
 * for bandwidth and storage writes.
 */
export async function downloadBook(page: AudiobookPage): Promise<void> {
  for (const chapter of page.chapters) {
    if (!isDownloaded(chapter.id)) {
      await downloadChapter(chapter);
    }
  }
}
