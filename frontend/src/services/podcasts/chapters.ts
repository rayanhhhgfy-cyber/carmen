/**
 * Podcast chapters — Spotless's `podcasts::chapters` approach, ported:
 *
 * Sources, first hit wins:
 * 1. the feed's Podcasting 2.0 `<podcast:chapters>` JSON file;
 * 2. timestamps in the show notes (the lines creators write as
 *    `12:34 Topic` — the same lines YouTube derives chapters from).
 *
 * (Spotless also reads ID3 `CHAP` frames with Range requests and
 * YouTube's own markers; Carmen's episodes are RSS-only, so those two
 * sources do not apply here and are not shipped.)
 *
 * Every list goes through `cleanChapters`: sorted, one chapter per
 * start, nothing past the end, and fewer than two chapters is no
 * chapters — a single "chapter" is the episode.
 */

import { formatChapterLength, formatDuration, type PodcastChapter } from './types';

const TIMESTAMP_RE =
  /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\s*[-–—.)\s]*\s*(.+?)\s*$/;

function toChapter(startSecs: number, title: string): PodcastChapter {
  return {
    startSecs,
    endSecs: null,
    title: title.trim(),
    startLabel: '',
    durationLabel: '',
    img: null,
    url: null,
  };
}

/** The house rules for any source's list (Spotless's `clean`). */
export function cleanChapters(
  list: PodcastChapter[],
  durationSecs: number | null,
): PodcastChapter[] {
  const duration = durationSecs && durationSecs > 0 ? durationSecs : null;
  const cleaned = list
    .map((chapter) => ({ ...chapter, title: chapter.title.split(/\s+/).join(' ') }))
    .filter(
      (chapter) =>
        Number.isFinite(chapter.startSecs) &&
        chapter.startSecs >= 0 &&
        chapter.title.length > 0 &&
        !(duration !== null && chapter.startSecs >= duration - 1),
    )
    .sort((a, b) => a.startSecs - b.startSecs)
    .filter(
      (chapter, index, arr) =>
        index === 0 || chapter.startSecs - arr[index - 1]!.startSecs >= 1,
    );
  if (cleaned.length < 2) return [];
  const starts = cleaned.map((chapter) => chapter.startSecs);
  for (let i = 0; i < cleaned.length; i++) {
    const chapter = cleaned[i]!;
    chapter.endSecs = starts[i + 1] ?? duration;
    chapter.startLabel = formatDuration(chapter.startSecs);
    chapter.durationLabel =
      chapter.endSecs !== null ? formatChapterLength(chapter.endSecs - chapter.startSecs) : '';
  }
  return cleaned;
}

/** A Podcasting 2.0 chapters file (`application/json+chapters`). */
export function parseJsonChapters(body: string): PodcastChapter[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return [];
  }
  const chapters = (parsed as { chapters?: unknown })?.chapters;
  if (!Array.isArray(chapters)) return [];
  const out: PodcastChapter[] = [];
  for (const entry of chapters as Record<string, unknown>[]) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.toc === false) continue; // silent marker, not a TOC entry
    const start = entry.startTime;
    const title = entry.title;
    if (typeof start !== 'number' || typeof title !== 'string' || !title.trim()) continue;
    const chapter = toChapter(start, title);
    chapter.img = typeof entry.img === 'string' && entry.img ? entry.img : null;
    chapter.url = typeof entry.url === 'string' && entry.url ? entry.url : null;
    out.push(chapter);
  }
  return out;
}

/** `12:34 Topic` lines in show notes → chapters. */
export function parseDescriptionChapters(notes: string | null | undefined): PodcastChapter[] {
  if (!notes) return [];
  const out: PodcastChapter[] = [];
  for (const line of notes.split('\n')) {
    const match = TIMESTAMP_RE.exec(line.trim());
    if (!match) continue;
    const hours = match[1] ? Number(match[1]) : 0;
    const minutes = Number(match[2]);
    const seconds = Number(match[3]);
    const title = (match[4] ?? '').trim();
    if (!title || title.length > 120) continue;
    out.push(toChapter(hours * 3600 + minutes * 60 + seconds, title));
  }
  return out;
}

/** Fetch + parse a chapters JSON file (empty list on any error). */
export async function fetchJsonChapters(
  url: string,
  fetchImpl: typeof fetch = fetch,
): Promise<PodcastChapter[]> {
  try {
    const response = await fetchImpl(url, { headers: { Accept: 'application/json' } });
    if (!response.ok) return [];
    return parseJsonChapters(await response.text());
  } catch {
    return [];
  }
}

/** The chapter playing at `pos`, or null. */
export function chapterAt(
  chapters: readonly PodcastChapter[],
  pos: number,
): PodcastChapter | null {
  let current: PodcastChapter | null = null;
  for (const chapter of chapters) {
    if (pos >= chapter.startSecs) current = chapter;
    else break;
  }
  return current;
}
