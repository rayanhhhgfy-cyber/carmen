/**
 * Audiobook domain model (Phase 4 — Spotless audiobooks, ported, not
 * copied: the approach is Spotless's — free public-domain books from
 * LibriVox / Internet Archive, IA advancedsearch for discovery, IA
 * metadata for the chapter files, LibriVox's API for narrator/genres —
 * the code here is Carmen's own).
 *
 * A chapter is a `PodcastEpisode` (see `playback.ts`): its id is
 * `ABOOK:` + the percent-encoded chapter file URL, so it plays through
 * the normal player as a direct enclosure — audiobook audio comes from
 * archive.org, never from InnerTube or the Render relay — and resume
 * positions, downloads and speed control all come from the podcast
 * machinery unchanged. The `ABOOK:` prefix (vs the podcast `PODURL:`)
 * is what lets the player badge read "Audiobook" instead of "Podcast".
 */

import type { PodcastEpisode } from '../podcasts/types';

export interface Audiobook {
  /** Internet Archive identifier — the book's stable id. */
  id: string;
  title: string;
  author: string;
  narrator: string | null;
  description: string | null;
  thumbnail: string | null;
  /** Total runtime in seconds, when the catalog gives one. */
  durationSecs: number | null;
  chapterCount: number | null;
  language: string | null;
  genres: string[];
  /** LibriVox project id, when the Archive item names one. */
  librivoxId: string | null;
  librivoxUrl: string | null;
  saved: boolean;
  /** 0..1 listened fraction across all chapters (live, from progress). */
  progress: number | null;
}

export interface AudiobookPage {
  book: Audiobook;
  chapters: PodcastEpisode[];
  librivoxUrl: string | null;
  /** Where Play continues: chapter + position, or null to start at 1. */
  resume: { chapter: PodcastEpisode; positionSecs: number } | null;
}

/** One saved book, as stored (the snapshot is refreshed on page fetch). */
export interface AudiobookSaved {
  id: string;
  title: string;
  author: string;
  thumbnail: string | null;
  savedAt: number;
}

/** The book's show id for its chapters (`abook:<identifier>`). */
export function audiobookShowId(bookId: string): string {
  return `abook:${bookId}`;
}

/** `https://archive.org/details/<id>` — the book's page on the Archive. */
export function audiobookArchiveUrl(bookId: string): string {
  return `https://archive.org/details/${encodeURIComponent(bookId)}`;
}
