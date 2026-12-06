import { describe, expect, it } from 'vitest';

import { saveEpisodeProgress } from '../podcasts/store';
import type { PodcastEpisode } from '../podcasts/types';
import {
  bookProgress,
  bookResume,
  chapterToTrack,
  isAudiobookTrack,
  isBookFinished,
} from './playback';
import { markChapterFinished } from './store';
import type { AudiobookPage } from './types';

let counter = 0;

function chapter(
  n: number,
  durationSecs: number,
  title = `Chapter ${n}`,
): PodcastEpisode {
  counter += 1;
  const url = `https://archive.org/download/test_book_${counter}/ch${n}.mp3`;
  return {
    id: `ABOOK:${encodeURIComponent(url)}`,
    showId: 'abook:test_book',
    showTitle: 'Test Book',
    title,
    description: null,
    publishedAt: null,
    durationSecs,
    enclosureUrl: url,
    isVideo: false,
    thumbnail: null,
    guid: null,
    chaptersUrl: null,
    youtubeVideoId: null,
  };
}

function page(chapters: PodcastEpisode[]): AudiobookPage {
  return {
    book: {
      id: 'test_book',
      title: 'Test Book',
      author: 'Author',
      narrator: null,
      description: null,
      thumbnail: null,
      durationSecs: null,
      chapterCount: chapters.length,
      language: 'English',
      genres: [],
      librivoxId: null,
      librivoxUrl: null,
      saved: false,
      progress: null,
    },
    chapters,
    librivoxUrl: null,
    resume: null,
  };
}

describe('chapterToTrack / isAudiobookTrack', () => {
  it('maps a chapter to a Track the player badges as Audiobook', () => {
    const track = chapterToTrack(chapter(1, 600));
    expect(track.videoId.startsWith('ABOOK:')).toBe(true);
    expect(isAudiobookTrack(track)).toBe(true);
    expect(track.artist).toBe('Test Book');
    expect(track.title).toBe('Chapter 1');
    expect(isAudiobookTrack({ videoId: 'PODURL:abc' } as never)).toBe(false);
    expect(isAudiobookTrack(null)).toBe(false);
  });
});

describe('bookResume', () => {
  it('resumes mid-chapter at the saved position', async () => {
    const chapters = [chapter(1, 600), chapter(2, 600), chapter(3, 600)];
    await saveEpisodeProgress({
      episodeId: chapters[1]!.id,
      positionSecs: 123,
      durationSecs: 600,
      played: false,
      updatedAt: Date.now(),
    });
    const resume = bookResume(page(chapters));
    expect(resume?.chapter.id).toBe(chapters[1]!.id);
    expect(resume?.positionSecs).toBe(123);
  });

  it('starts at the first unfinished chapter when nothing is in progress', async () => {
    const chapters = [chapter(1, 600), chapter(2, 600)];
    await markChapterFinished(chapters[0]!.id);
    const resume = bookResume(page(chapters));
    expect(resume?.chapter.id).toBe(chapters[1]!.id);
    expect(resume?.positionSecs).toBe(0);
  });

  it('returns null once the whole book is finished', async () => {
    const chapters = [chapter(1, 600), chapter(2, 600)];
    await markChapterFinished(chapters[0]!.id);
    await markChapterFinished(chapters[1]!.id);
    expect(bookResume(page(chapters))).toBeNull();
    expect(isBookFinished(page(chapters))).toBe(true);
  });

  it('a fresh book resumes at chapter 1 and is not finished', () => {
    const chapters = [chapter(1, 600), chapter(2, 600)];
    expect(bookResume(page(chapters))?.chapter.id).toBe(chapters[0]!.id);
    expect(isBookFinished(page(chapters))).toBe(false);
  });
});

describe('bookProgress', () => {
  it('counts finished chapters whole and mid-chapter positions in part', async () => {
    const chapters = [chapter(1, 600), chapter(2, 600), chapter(3, 600)];
    await markChapterFinished(chapters[0]!.id);
    await saveEpisodeProgress({
      episodeId: chapters[1]!.id,
      positionSecs: 300,
      durationSecs: 600,
      played: false,
      updatedAt: Date.now(),
    });
    expect(bookProgress(page(chapters))).toBeCloseTo(0.5, 5);
  });

  it('returns null when nothing is started yet', () => {
    expect(bookProgress(page([chapter(1, 600)]))).toBeNull();
  });
});
