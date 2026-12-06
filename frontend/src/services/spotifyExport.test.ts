/**
 * Spotify export parsing + resolving — Phase 8.
 *
 * The fixtures are small hand-written samples in the shape Spotify's
 * "Download your data" export uses (`Playlist*.json` / `YourLibrary.json`,
 * as read by Spotless's `spotify.rs`) — never Rayyan's real data. Parsing
 * is pure; resolving runs against an injected search function so no
 * network is involved.
 */
import { describe, expect, it } from 'vitest';

import type { Track } from '../types/models';
import {
  parseSpotifyExport,
  resolveExportPlaylist,
  resultMatchesSource,
  type ExportPlaylist,
  type ExportTrack,
} from './spotifyExport';

/** A tiny hand-written `Playlist1.json` sample: a real track, a local file, an episode row. */
const PLAYLIST_EXPORT = JSON.stringify({
  playlists: [
    {
      name: 'Fairuz mornings',
      lastModifiedDate: '2024-01-02',
      items: [
        {
          track: {
            trackName: 'Nassam Alayna El Hawa',
            artistName: 'Fairuz',
            albumName: 'Fairuz Classics',
            trackUri: 'spotify:track:7sample1',
          },
        },
        {
          track: {
            trackName: 'Kifak Inta',
            artistName: 'Fairuz',
            albumName: 'Kifak Inta',
            trackUri: 'spotify:track:7sample2',
          },
        },
        {
          localTrack: { uri: 'spotify:local:Marcel%20Khalife:Oud:Ya%20Bahriya:245' },
        },
        { episode: { episodeName: 'A podcast episode', episodeUri: 'spotify:episode:x' } },
        { track: { trackName: '', artistName: 'Nobody', albumName: '', trackUri: '' } },
      ],
    },
    {
      name: 'Empty list',
      items: [],
    },
  ],
});

/** A tiny hand-written `YourLibrary.json` sample. */
const LIBRARY_EXPORT = JSON.stringify({
  tracks: [
    { track: 'Shape of You', artist: 'Ed Sheeran', album: 'Divide', uri: 'spotify:track:7sample3' },
    { track: 'Blinding Lights', artist: 'The Weeknd', album: 'After Hours', uri: 'spotify:track:7sample4' },
  ],
  albums: [{ album: 'Divide', artist: 'Ed Sheeran' }],
  artists: [{ name: 'Fairuz' }, { name: 'Ed Sheeran' }],
});

function track(videoId: string, title: string, artist: string): Track {
  return {
    videoId,
    title,
    artists: [artist],
    artist,
    album: null,
    albumName: '',
    duration: null,
    durationSeconds: null,
    artwork: null,
    year: null,
    releaseDate: null,
    isExplicit: false,
    playlistId: null,
  };
}

describe('parseSpotifyExport', () => {
  it('reads a Playlist file: tracks, local files, and skipped rows', () => {
    const parsed = parseSpotifyExport(PLAYLIST_EXPORT);
    expect(parsed.lists).toHaveLength(2);
    const first = parsed.lists[0]!;
    expect(first.name).toBe('Fairuz mornings');
    expect(first.tracks).toEqual([
      { title: 'Nassam Alayna El Hawa', artists: ['Fairuz'], album: 'Fairuz Classics' },
      { title: 'Kifak Inta', artists: ['Fairuz'], album: 'Kifak Inta' },
      { title: 'Ya Bahriya', artists: ['Marcel Khalife'], album: 'Oud' },
    ]);
    // The episode row and the blank track row are counted, not invented.
    expect(first.skipped).toBe(2);
    expect(parsed.lists[1]).toEqual({ name: 'Empty list', tracks: [], skipped: 0 });
    expect(parsed.savedAlbums).toBe(0);
    expect(parsed.followedArtists).toBe(0);
  });

  it('reads YourLibrary.json as Liked Songs first, and counts what is not imported', () => {
    const parsed = parseSpotifyExport(LIBRARY_EXPORT);
    expect(parsed.lists).toHaveLength(1);
    expect(parsed.lists[0]!.name).toBe('Liked Songs');
    expect(parsed.lists[0]!.tracks).toEqual([
      { title: 'Shape of You', artists: ['Ed Sheeran'], album: 'Divide' },
      { title: 'Blinding Lights', artists: ['The Weeknd'], album: 'After Hours' },
    ]);
    expect(parsed.savedAlbums).toBe(1);
    expect(parsed.followedArtists).toBe(2);
  });

  it('rejects files that are not export files', () => {
    expect(() => parseSpotifyExport('not json at all')).toThrow(
      'not a Spotify export playlist file',
    );
    expect(() => parseSpotifyExport(JSON.stringify({ foo: 1 }))).toThrow(
      'not a Spotify export playlist file',
    );
    expect(() =>
      parseSpotifyExport(JSON.stringify([{ msPlayed: 1000, trackName: 'x' }])),
    ).toThrow('streaming-history file');
  });
});

describe('resultMatchesSource', () => {
  const source: ExportTrack = { title: 'Nassam Alayna El Hawa', artists: ['Fairuz'], album: null };

  it('accepts a title or artist overlap', () => {
    expect(resultMatchesSource(source, track('a', 'Nassam Alayna El Hawa', 'Fairuz'))).toBe(true);
    expect(resultMatchesSource(source, track('b', 'Nassam Alayna El Hawa (Live)', 'Fairuz'))).toBe(true);
    expect(resultMatchesSource(source, track('c', 'Some Other Song', 'Fairuz'))).toBe(true);
  });

  it('rejects a result with neither in common', () => {
    expect(resultMatchesSource(source, track('d', 'Shape of You', 'Ed Sheeran'))).toBe(false);
    expect(resultMatchesSource(source, track('e', 'Ya Ana Ya Ana', 'Unknown'))).toBe(false);
  });
});

describe('resolveExportPlaylist', () => {
  const list: ExportPlaylist = {
    name: 'Test',
    skipped: 0,
    tracks: [
      { title: 'Nassam Alayna El Hawa', artists: ['Fairuz'], album: null },
      { title: 'Kifak Inta', artists: ['Fairuz'], album: null },
      { title: 'No Such Song Anywhere', artists: ['Nobody'], album: null },
    ],
  };

  it('resolves in order and reports honest counts', async () => {
    const search = async (query: string) => {
      if (query.includes('Nassam')) return [track('v1', 'Nassam Alayna El Hawa', 'Fairuz')];
      if (query.includes('Kifak')) return [track('v2', 'Kifak Inta', 'Fairuz')];
      return [];
    };
    const seen: string[] = [];
    const outcome = await resolveExportPlaylist(list, (done, total, result) => {
      seen.push(`${done}/${total}:${result.status}`);
    }, search);
    expect(outcome.summary).toEqual({ total: 3, matched: 2, notFound: 1, error: 0 });
    expect(outcome.results.map((r) => r.status)).toEqual(['matched', 'matched', 'not_found']);
    expect(outcome.results[0]!.track!.videoId).toBe('v1');
    expect(outcome.results[2]!.track).toBeNull();
    expect(seen).toEqual(['1/3:matched', '2/3:matched', '3/3:not_found']);
  });

  it('skips an unrelated top hit for a later real match', async () => {
    const search = async () => [
      track('wrong', 'Shape of You', 'Ed Sheeran'),
      track('right', 'Kifak Inta', 'Fairuz'),
    ];
    const outcome = await resolveExportPlaylist(
      { name: 'One', skipped: 0, tracks: [list.tracks[1]!] },
      undefined,
      search,
    );
    expect(outcome.summary.matched).toBe(1);
    expect(outcome.results[0]!.track!.videoId).toBe('right');
  });

  it('counts a failed search as an error, not a miss', async () => {
    const search = async (query: string) => {
      if (query.includes('Kifak')) throw new Error('network down');
      return [track('v1', 'Nassam Alayna El Hawa', 'Fairuz')];
    };
    const outcome = await resolveExportPlaylist(list, undefined, search);
    expect(outcome.summary).toEqual({ total: 3, matched: 1, notFound: 1, error: 1 });
    expect(outcome.results[1]!.status).toBe('error');
  });
});
