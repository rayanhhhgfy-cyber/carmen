/**
 * Episode progress — mounted once inside `PlayerProvider` (see `App`).
 *
 * While a podcast episode plays:
 * - the playhead is saved every 5 s (Spotless's cadence) so a later
 *   session resumes where it stopped (`PlayerContext` reads it back in
 *   the load effect);
 * - a finished episode (95% or within 60 s of the end) has its progress
 *   cleared, so replaying starts from the top;
 * - SponsorBlock segments are skipped when the episode carries a
 *   YouTube id and the setting is on (RSS episodes never do — see
 *   `services/podcasts/sponsorblock.ts` — so this is dormant for them).
 *
 * Songs are untouched: this only ever runs for `PODURL:` tracks — and
 * for `ABOOK:` audiobook chapters, whose finish is additionally
 * recorded in the audiobook store (see below): the progress clear
 * alone cannot tell a finished chapter from a never-started one.
 */

import { useEffect, useRef } from 'react';

import { usePlayhead, usePlayer } from '../player/PlayerContext';
import { useSettings } from '../settings/store';
import {
  isAudiobookTrack,
  markChapterFinished,
  unmarkChapterFinished,
} from '../services/audiobooks';
import {
  clearEpisodeProgress,
  fetchSegments,
  isEpisodeFinished,
  isPodcastTrack,
  saveEpisodeProgress,
  skipAt,
  type SponsorBlockSegment,
} from '../services/podcasts';

const SAVE_INTERVAL_MS = 5_000;

export default function EpisodeProgressSaver() {
  const { current, seek } = usePlayer();
  const { currentTime, duration } = usePlayhead();
  const { podcastSponsorBlock } = useSettings();

  const lastSavedAtRef = useRef(0);
  const segmentsRef = useRef<{ episodeId: string; segments: SponsorBlockSegment[] } | null>(
    null,
  );
  const skippedRef = useRef<boolean[]>([]);
  /** Latest known position, so the unmount flush never uses a stale tick. */
  const latestRef = useRef<{ episodeId: string; position: number; duration: number | null } | null>(
    null,
  );

  const isEpisode = isPodcastTrack(current);
  const episodeId = isEpisode ? current!.videoId : null;

  useEffect(() => {
    if (!isEpisode || !episodeId) {
      latestRef.current = null;
      return;
    }
    latestRef.current = {
      episodeId,
      position: currentTime,
      duration: duration || current?.durationSeconds || null,
    };
  }, [isEpisode, episodeId, current, currentTime, duration]);

  // Fresh episode → reset the skip state; fetch SponsorBlock segments
  // only when this episode actually has a YouTube id to look up.
  useEffect(() => {
    segmentsRef.current = null;
    skippedRef.current = [];
    if (!episodeId || !current) return undefined;
    // The YouTube id only ever arrives from a source that pairs an
    // episode with its YouTube twin; no current source does, so this
    // stays dormant for RSS / iTunes episodes (by design, not by bug).
    const youtubeId = (current as unknown as { youtubeVideoId?: string }).youtubeVideoId;
    if (!youtubeId || !podcastSponsorBlock) return undefined;
    let alive = true;
    void fetchSegments(youtubeId).then((segments) => {
      if (!alive) return;
      segmentsRef.current = { episodeId, segments };
      skippedRef.current = segments.map(() => false);
    });
    return () => {
      alive = false;
    };
  }, [episodeId, current, podcastSponsorBlock]);

  // Per-tick: save progress (throttled) and skip sponsor segments.
  useEffect(() => {
    if (!isEpisode || !episodeId || !current) return;
    const segments = segmentsRef.current;
    if (segments && segments.episodeId === episodeId && podcastSponsorBlock) {
      const index = skipAt(segments.segments, skippedRef.current, currentTime);
      if (index !== null) {
        skippedRef.current[index] = true;
        seek(segments.segments[index]!.end);
        return;
      }
    }
    const now = Date.now();
    if (now - lastSavedAtRef.current < SAVE_INTERVAL_MS) return;
    lastSavedAtRef.current = now;
    if (isEpisodeFinished(currentTime, duration || current.durationSeconds)) {
      void clearEpisodeProgress(episodeId);
      // A finished chapter must stay finished: the progress clear
      // alone would make it look never-started (see `bookResume`).
      if (isAudiobookTrack(current)) void markChapterFinished(episodeId);
    } else if (currentTime > 0) {
      if (isAudiobookTrack(current)) void unmarkChapterFinished(episodeId);
      void saveEpisodeProgress({
        episodeId,
        positionSecs: currentTime,
        durationSecs: duration || current.durationSeconds,
        played: false,
        updatedAt: now,
      });
    }
  }, [isEpisode, episodeId, current, currentTime, duration, podcastSponsorBlock, seek]);

  // Flush on episode change / unmount: the seconds after the last
  // 5 s tick would otherwise be lost to a skip or a close.
  useEffect(() => {
    if (!episodeId) return undefined;
    return () => {
      const latest = latestRef.current;
      if (!latest || latest.episodeId !== episodeId || latest.position <= 0) return;
      if (isEpisodeFinished(latest.position, latest.duration)) {
        void clearEpisodeProgress(episodeId);
        if (episodeId.startsWith('ABOOK:')) void markChapterFinished(episodeId);
      } else {
        void saveEpisodeProgress({
          episodeId,
          positionSecs: latest.position,
          durationSecs: latest.duration,
          played: false,
          updatedAt: Date.now(),
        });
      }
    };
  }, [episodeId]);

  return null;
}
