import { afterEach, describe, expect, it, vi } from 'vitest';

import { archiveIdFromLibrivoxBook, searchLibrivoxExactTitle } from './librivox';
import { librivoxUrl } from './ia';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('archiveIdFromLibrivoxBook', () => {
  it('reads the IA identifier out of url_iarchive', () => {
    expect(
      archiveIdFromLibrivoxBook({
        url_iarchive: 'https://www.archive.org/details/pride_and_prejudice_librivox',
      }),
    ).toBe('pride_and_prejudice_librivox');
    expect(archiveIdFromLibrivoxBook({ url_iarchive: '' })).toBeNull();
    expect(archiveIdFromLibrivoxBook({})).toBeNull();
    expect(archiveIdFromLibrivoxBook(null)).toBeNull();
  });
});

describe('librivoxUrl', () => {
  it('points at the by-id feed with extended fields', () => {
    expect(librivoxUrl('253')).toBe(
      'https://librivox.org/api/feed/audiobooks?id=253&extended=1&format=json',
    );
  });
});

describe('searchLibrivoxExactTitle', () => {
  it('maps a LibriVox book to an Audiobook keyed by its IA identifier', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          books: [
            {
              id: '253',
              title: 'Pride and Prejudice',
              description: '<em>Pride and Prejudice</em> is famous.',
              url_iarchive:
                'https://www.archive.org/details/pride_and_prejudice_librivox',
              url_librivox: 'https://librivox.org/pride-and-prejudice-by-jane-austen/',
              totaltimesecs: 47204,
              num_sections: '37',
              language: 'English',
              authors: [{ first_name: 'Jane', last_name: 'Austen' }],
            },
          ],
        }),
      })),
    );
    const books = await searchLibrivoxExactTitle('Pride and Prejudice');
    expect(books).toHaveLength(1);
    expect(books[0]).toMatchObject({
      id: 'pride_and_prejudice_librivox',
      title: 'Pride and Prejudice',
      author: 'Jane Austen',
      durationSecs: 47204,
      chapterCount: 37,
      librivoxId: '253',
    });
  });

  it('treats the "could not be found" error as an empty miss, not a throw', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ error: 'Audiobooks could not be found' }),
      })),
    );
    await expect(searchLibrivoxExactTitle('pride')).resolves.toEqual([]);
  });

  it('returns [] when the network fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('down');
    }));
    await expect(searchLibrivoxExactTitle('Pride and Prejudice')).resolves.toEqual(
      [],
    );
  });

  it('returns [] for a blank query without fetching', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('must not fetch');
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(searchLibrivoxExactTitle('   ')).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
