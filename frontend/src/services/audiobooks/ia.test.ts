import { describe, expect, it } from 'vitest';

import {
  applyLibrivox,
  dedupe,
  genreLabel,
  genresOf,
  languageName,
  parseLength,
  parseMetadata,
  parseSearch,
  plain,
  popularUrl,
  queryUrl,
  titleKey,
} from './ia';

/** Real IA advancedsearch shape (Pride and Prejudice, captured live 2026-12-06). */
const SEARCH_PAYLOAD = {
  response: {
    numFound: 7,
    docs: [
      {
        creator: 'Jane Austen',
        identifier: 'pride_and_prejudice_librivox',
        runtime: '13:06:44',
        title: 'Pride and Prejudice',
      },
      {
        creator: 'Jane Austen',
        identifier: 'solo_pride_librivox',
        runtime: '13:25:01',
        title: 'Pride and Prejudice (version 2)',
      },
      {
        creator: 'Jane Austen',
        identifier: 'prideandprejudice_1107_librivox',
        runtime: '11:57:51',
        title: 'Pride and Prejudice (version 6 dramatic reading)',
      },
    ],
  },
};

/** Real IA metadata shape, trimmed to the fields the parser reads. */
const METADATA_PAYLOAD = {
  metadata: {
    identifier: 'pride_and_prejudice_librivox',
    title: 'Pride and Prejudice',
    creator: 'Jane Austen',
    runtime: '13:06:44',
    language: 'eng',
    subject: ['fiction', 'romance', 'classic'],
    call_number: '253',
    description:
      '<em>Pride and Prejudice</em> is the most famous of Jane Austen\u2019s novels.<br />LibriVox recording of Pride and Prejudice.',
  },
  files: [
    { name: 'Pride_Prejudice_1104.jpg', format: 'JPEG' },
    {
      name: 'prideandprejudice_01-03_austen_64kb.mp3',
      format: '64Kbps MP3',
      title: 'Chapters 1-3',
      length: '18:52',
      track: '1/37',
    },
    {
      name: 'prideandprejudice_04-05_austen_64kb.mp3',
      format: '64Kbps MP3',
      title: 'Chapters 4-5',
      length: '22:10',
      track: '2/37',
    },
    {
      name: 'prideandprejudice_06_austen_64kb.mp3',
      format: '64Kbps MP3',
      title: 'Chapter 6',
      length: '15:03',
      track: '3/37',
    },
    {
      name: 'prideandprejudice_01-03_austen_128kb.mp3',
      format: '128Kbps MP3',
      title: 'Chapters 1-3',
      length: '18:52',
      track: '1/37',
    },
  ],
};

const LIBRIVOX_253 = {
  books: [
    {
      id: '253',
      title: 'Pride and Prejudice',
      description:
        '<em>Pride and Prejudice</em> is the most famous of Jane Austen\u2019s novels.<br />(Summary from Wikipedia)',
      url_librivox: 'https://librivox.org/pride-and-prejudice-by-jane-austen/',
      genres: [{ name: 'Romance' }],
      sections: [
        { readers: [{ display_name: 'Kara Shallenberg (1969-2023)' }] },
        { readers: [{ display_name: 'Kara Shallenberg (1969-2023)' }] },
        { readers: [{ display_name: 'Another Reader' }] },
        { readers: [{ display_name: 'Third Reader' }] },
      ],
    },
  ],
};

describe('parseSearch', () => {
  it('reads books most downloaded first, with runtime parsed', () => {
    const books = parseSearch(SEARCH_PAYLOAD);
    expect(books).toHaveLength(3);
    expect(books[0]).toMatchObject({
      id: 'pride_and_prejudice_librivox',
      title: 'Pride and Prejudice',
      author: 'Jane Austen',
      durationSecs: 13 * 3600 + 6 * 60 + 44,
      thumbnail: 'https://archive.org/services/img/pride_and_prejudice_librivox',
    });
  });

  it('dedupes to one card per title, keeping the most downloaded recording', () => {
    const books = parseSearch(SEARCH_PAYLOAD);
    const one = dedupe(books);
    expect(one.filter((b) => titleKey(b.title) === 'pride and prejudice')).toHaveLength(1);
    expect(one).toHaveLength(1);
    expect(one[0]!.id).toBe('pride_and_prejudice_librivox');
  });

  it('returns [] for a malformed payload', () => {
    expect(parseSearch({})).toEqual([]);
    expect(parseSearch(null)).toEqual([]);
  });
});

describe('parseMetadata', () => {
  it('gives chapters in order with the cover and the LibriVox id', () => {
    const parsed = parseMetadata(METADATA_PAYLOAD);
    expect(parsed).not.toBeNull();
    const { page, librivoxId } = parsed!;
    expect(librivoxId).toBe('253');
    expect(page.book.author).toBe('Jane Austen');
    expect(page.book.genres).toEqual(['Romance']);
    expect(page.book.language).toBe('English');
    expect(page.book.thumbnail).toBe(
      'https://archive.org/download/pride_and_prejudice_librivox/Pride_Prejudice_1104.jpg',
    );
    // The 128Kbps twin is NOT a second chapter: one file per chapter.
    expect(page.chapters).toHaveLength(3);
    expect(page.chapters[0]!.title).toBe('Chapters 1-3');
    expect(page.chapters[0]!.durationSecs).toBe(18 * 60 + 52);
    expect(page.chapters[2]!.title).toBe('Chapter 6');
    expect(page.chapters[0]!.id).toBe(
      'ABOOK:https%3A%2F%2Farchive.org%2Fdownload%2Fpride_and_prejudice_librivox%2Fprideandprejudice_01-03_austen_64kb.mp3',
    );
    expect(page.chapters[0]!.showId).toBe('abook:pride_and_prejudice_librivox');
    // Boilerplate is stripped from the description.
    expect(page.book.description).toBe(
      'Pride and Prejudice is the most famous of Jane Austen\u2019s novels.',
    );
    expect(page.book.description).not.toContain('LibriVox recording');
  });

  it('returns null when the item has no chapter files', () => {
    expect(
      parseMetadata({ metadata: { identifier: 'x' }, files: [] }),
    ).toBeNull();
    expect(parseMetadata({})).toBeNull();
  });
});

describe('applyLibrivox', () => {
  it('adds narrator, genres and the clean summary', () => {
    const parsed = parseMetadata(METADATA_PAYLOAD)!;
    applyLibrivox(parsed.page, LIBRIVOX_253);
    expect(parsed.page.book.narrator).toBe('Various narrators');
    expect(parsed.page.book.genres).toEqual(['Romance']);
    expect(parsed.page.book.description).toContain('(Summary from Wikipedia)');
    expect(parsed.page.librivoxUrl).toBe(
      'https://librivox.org/pride-and-prejudice-by-jane-austen/',
    );
  });
});

describe('helpers', () => {
  it('parseLength reads clocks and plain seconds', () => {
    expect(parseLength('13:06:44')).toBe(47204);
    expect(parseLength('18:52')).toBe(1132);
    expect(parseLength('1132.5')).toBe(1133);
    expect(parseLength('')).toBeNull();
    expect(parseLength('nope')).toBeNull();
  });

  it('plain strips tags and keeps line breaks', () => {
    expect(plain('<em>Pride</em> is great.<br />(Summary from Wikipedia)')).toBe(
      'Pride is great.\n(Summary from Wikipedia)',
    );
  });

  it('titleKey drops the version suffix', () => {
    expect(titleKey('Pride and Prejudice (version 3)')).toBe('pride and prejudice');
    expect(titleKey('Emma, by Jane Austen')).toBe('emma');
  });

  it('genreLabel / genresOf / languageName', () => {
    expect(genreLabel('Mystery')).toBe('Mystery');
    expect(genreLabel('nope')).toBeNull();
    expect(genresOf(['fiction', 'romance', 'poetry', 'history'])).toEqual([
      'Romance',
      'History',
      'Poetry',
    ]);
    expect(languageName('ara')).toBe('العربية');
    expect(languageName('eng')).toBe('English');
  });

  it('queryUrl escapes user text and rejects empty queries', () => {
    const url = queryUrl('pride "and" prejudice) OR x:', 20)!;
    // encodeURIComponent leaves ( ) unescaped; the quotes, operators
    // and colon are gone or escaped, so the query can't break out.
    expect(url).toContain('title%3A(pride%20and%20prejudice%20OR%20x)');
    expect(url).not.toContain('"');
    expect(url).not.toContain(') OR');
    expect(queryUrl('  ()  ', 20)).toBeNull();
    expect(popularUrl('science fiction', 12, 1)).toContain(
      'subject%3A%22science%20fiction%22',
    );
    expect(popularUrl(null, 12, 1, 'ara')).toContain('language%3A(ara)');
  });
});
