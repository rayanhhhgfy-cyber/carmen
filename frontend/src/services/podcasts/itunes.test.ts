import { describe, expect, it, vi } from 'vitest';

import { searchEpisodes, searchShows } from './itunes';

function itunesResponse(results: unknown[]): Response {
  return new Response(JSON.stringify({ resultCount: results.length, results }), {
    status: 200,
  });
}

describe('searchShows', () => {
  it('maps iTunes results, keeps only shows with a feed URL', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      itunesResponse([
        {
          wrapperType: 'track',
          kind: 'podcast',
          collectionId: 1434243584,
          artistName: 'Lex Fridman',
          collectionName: 'Lex Fridman Podcast',
          feedUrl: 'https://lexfridman.com/feed/podcast/',
          artworkUrl600: 'https://example.com/art600.jpg',
          trackCount: 506,
        },
        { collectionName: 'No feed here' },
        {
          collectionName: 'Dup',
          feedUrl: 'https://lexfridman.com/feed/podcast/',
          artistName: 'Lex',
        },
      ]),
    );
    const shows = await searchShows('lex fridman', 25, fetchImpl);
    expect(shows).toHaveLength(1);
    expect(shows[0]!.title).toBe('Lex Fridman Podcast');
    expect(shows[0]!.author).toBe('Lex Fridman');
    expect(shows[0]!.thumbnail).toBe('https://example.com/art600.jpg');
    expect(shows[0]!.itunesId).toBe(1434243584);
    expect(shows[0]!.episodeCount).toBe(506);
    expect(String(fetchImpl.mock.calls[0]![0])).toContain('entity=podcast');
  });

  it('empty query makes no request', async () => {
    const fetchImpl = vi.fn();
    expect(await searchShows('   ', 25, fetchImpl)).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('throws on HTTP errors', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('x', { status: 500 }));
    await expect(searchShows('x', 25, fetchImpl)).rejects.toThrow(/HTTP 500/);
  });
});

describe('searchEpisodes', () => {
  it('maps podcastEpisode results to playable episodes', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      itunesResponse([
        {
          wrapperType: 'podcastEpisode',
          trackName: '#506 – AI and the Future',
          collectionName: 'Lex Fridman Podcast',
          feedUrl: 'https://lexfridman.com/feed/podcast/',
          episodeUrl: 'https://example.com/ep506.mp3',
          releaseDate: '2026-12-01T10:00:00Z',
          trackTimeMillis: 3723000,
          episodeGuid: 'ep-506',
          artworkUrl600: 'https://example.com/ep.jpg',
        },
        { wrapperType: 'track', trackName: 'Not an episode' },
      ]),
    );
    const episodes = await searchEpisodes('ai', 25, fetchImpl);
    expect(episodes).toHaveLength(1);
    const episode = episodes[0]!;
    expect(episode.title).toBe('#506 – AI and the Future');
    expect(episode.enclosureUrl).toBe('https://example.com/ep506.mp3');
    expect(episode.durationSecs).toBe(3723);
    expect(episode.guid).toBe('ep-506');
    expect(episode.id.startsWith('PODURL:')).toBe(true);
  });
});
