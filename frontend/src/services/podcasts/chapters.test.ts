import { describe, expect, it } from 'vitest';

import {
  chapterAt,
  cleanChapters,
  parseDescriptionChapters,
  parseJsonChapters,
} from './chapters';
import type { PodcastChapter } from './types';

function chapter(startSecs: number, title: string): PodcastChapter {
  return {
    startSecs,
    endSecs: null,
    title,
    startLabel: '',
    durationLabel: '',
    img: null,
    url: null,
  };
}

describe('parseJsonChapters', () => {
  it('reads Podlove JSON, skips toc:false and untitled entries', () => {
    const body = JSON.stringify({
      version: '1.2.0',
      chapters: [
        { startTime: 0, title: 'Intro', img: 'https://x/i.jpg', url: 'https://x' },
        { startTime: 300, title: 'Main topic' },
        { startTime: 600, title: 'Hidden', toc: false },
        { startTime: 900, title: '' },
        { title: 'No start' },
      ],
    });
    const chapters = parseJsonChapters(body);
    expect(chapters).toHaveLength(2);
    expect(chapters[0]!.img).toBe('https://x/i.jpg');
    expect(chapters[1]!.startSecs).toBe(300);
    expect(parseJsonChapters('not json')).toEqual([]);
    expect(parseJsonChapters('{}')).toEqual([]);
  });
});

describe('parseDescriptionChapters', () => {
  it('reads HH:MM:SS and MM:SS timestamp lines', () => {
    const notes = [
      'Welcome to the show.',
      '00:00 Intro',
      '12:34 The main topic',
      '1:02:05 Deep dive — part two',
      'not a timestamp',
      '99:99 Nope, still a timestamp shape but huge',
    ].join('\n');
    const chapters = parseDescriptionChapters(notes);
    expect(chapters.map((c) => c.title)).toEqual([
      'Intro',
      'The main topic',
      'Deep dive — part two',
      'Nope, still a timestamp shape but huge',
    ]);
    expect(chapters[2]!.startSecs).toBe(3725);
    expect(parseDescriptionChapters(null)).toEqual([]);
  });
});

describe('cleanChapters', () => {
  it('sorts, dedupes near-identical starts, fills ends and labels', () => {
    const cleaned = cleanChapters(
      [chapter(300, 'B'), chapter(0, 'A'), chapter(300.4, 'B dup'), chapter(900, 'C')],
      1200,
    );
    expect(cleaned.map((c) => c.title)).toEqual(['A', 'B', 'C']);
    expect(cleaned[0]!.startLabel).toBe('0:00');
    expect(cleaned[0]!.endSecs).toBe(300);
    expect(cleaned[0]!.durationLabel).toBe('5min');
    expect(cleaned[2]!.endSecs).toBe(1200);
    expect(cleaned[2]!.durationLabel).toBe('5min');
  });

  it('fewer than two chapters is no chapters', () => {
    expect(cleanChapters([chapter(0, 'Only')], 600)).toEqual([]);
    expect(cleanChapters([], 600)).toEqual([]);
  });

  it('drops chapters past the end and untitled ones', () => {
    const cleaned = cleanChapters(
      [chapter(0, 'A'), chapter(599, 'Past end'), chapter(120, '')],
      600,
    );
    expect(cleaned).toEqual([]);
  });
});

describe('chapterAt', () => {
  const chapters = cleanChapters(
    [chapter(0, 'A'), chapter(300, 'B'), chapter(900, 'C')],
    1200,
  );
  it('returns the chapter playing at a position', () => {
    expect(chapterAt(chapters, 0)?.title).toBe('A');
    expect(chapterAt(chapters, 299)?.title).toBe('A');
    expect(chapterAt(chapters, 300)?.title).toBe('B');
    expect(chapterAt(chapters, 1199)?.title).toBe('C');
    expect(chapterAt([], 10)).toBeNull();
  });
});
