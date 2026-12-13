/**
 * Tests for the playing-from indicator mapping (`sourceLabel.ts`):
 * every source the player can be on maps to exactly one badge label,
 * the two `/stream` servers are told apart by host, and a full
 * fallback walk — primary server → retry → other server — produces
 * the labels in that order. Pure mapping only; no network, no audio
 * element.
 */
import { describe, expect, it } from 'vitest';

import type { AudioSource } from '../offline/source';
import {
  PLAYBACK_SOURCE_LABELS,
  playbackSourceForAudioSource,
  playbackSourceForStreamUrl,
  type PlaybackSourceId,
} from './sourceLabel';

const CARMEN_STREAM: AudioSource = {
  url: 'https://carmen-api.onrender.com/stream?vidId=abc',
  kind: 'stream',
};
const RELAY_STREAM: AudioSource = {
  url: 'https://carmen-api-eu.onrender.com/stream?vidId=abc',
  kind: 'stream',
};

describe('playbackSourceForStreamUrl', () => {
  it('names the Render server "carmen"', () => {
    expect(playbackSourceForStreamUrl(CARMEN_STREAM.url)).toBe('carmen');
  });

  it('names the demo host "relay"', () => {
    expect(playbackSourceForStreamUrl(RELAY_STREAM.url)).toBe('relay');
  });

  it('names a custom Settings override host "custom" (its own label)', () => {
    expect(
      playbackSourceForStreamUrl('https://my-server.example/stream?vidId=abc'),
    ).toBe('custom');
  });

  it('names the same-origin backup relay "invidious" (relative /api/stream)', () => {
    expect(playbackSourceForStreamUrl('/api/stream?vidId=abc')).toBe('invidious');
    expect(
      playbackSourceForStreamUrl(
        'https://yt.chocolatemoo53.com/latest_version?id=abc&itag=140&local=true',
      ),
    ).toBe('invidious');
  });

  it('treats an unparseable URL as the user\'s own server, never the relay', () => {
    expect(playbackSourceForStreamUrl('not a url')).toBe('carmen');
  });
});

describe('playbackSourceForAudioSource', () => {
  it('maps downloaded files (asset and blob) to "downloaded"', () => {
    expect(
      playbackSourceForAudioSource({ url: 'asset://localhost/song.m4a', kind: 'asset' }),
    ).toBe('downloaded');
    expect(
      playbackSourceForAudioSource({ url: 'blob:http://localhost/x', kind: 'blob' }),
    ).toBe('downloaded');
  });

  it('maps the primary and fallback streams to their servers', () => {
    expect(playbackSourceForAudioSource(CARMEN_STREAM)).toBe('carmen');
    expect(playbackSourceForAudioSource(RELAY_STREAM)).toBe('relay');
  });

  it('maps a podcast enclosure to "podcast", never to a music server', () => {
    expect(
      playbackSourceForAudioSource({
        url: 'https://cdn.example.com/ep.mp3',
        kind: 'podcast',
      }),
    ).toBe('podcast');
  });

  it('maps an audiobook chapter file to "audiobook", never to a music server', () => {
    expect(
      playbackSourceForAudioSource({
        url: 'https://archive.org/download/pride_and_prejudice_librivox/prideandprejudice_01-03_austen_64kb.mp3',
        kind: 'audiobook',
      }),
    ).toBe('audiobook');
  });

  it('returns null when there is no source', () => {
    expect(playbackSourceForAudioSource(null)).toBeNull();
  });

  it('maps a direct InnerTube URL to "direct"', () => {
    expect(
      playbackSourceForAudioSource({
        url: 'https://rr1---sn.googlevideo.com/videoplayback?expire=1',
        kind: 'innertube',
      }),
    ).toBe('direct');
  });

  it('walks the full fallback chain in order', () => {
    // Direct → primary server → retry on the same server → other server
    // (see PlayerContext).
    const chain: AudioSource[] = [
      {
        url: 'https://rr1---sn.googlevideo.com/videoplayback?expire=1',
        kind: 'innertube',
      },
      CARMEN_STREAM,
      { ...CARMEN_STREAM },
      RELAY_STREAM,
    ];
    expect(chain.map(playbackSourceForAudioSource)).toEqual([
      'direct',
      'carmen',
      'carmen',
      'relay',
    ]);
  });
});

describe('PLAYBACK_SOURCE_LABELS', () => {
  it('gives every source a short, non-empty label', () => {
    const ids: PlaybackSourceId[] = [
      'downloaded',
      'carmen',
      'relay',
      'direct',
      'custom',
      'podcast',
      'audiobook',
    ];
    for (const id of ids) {
      expect(PLAYBACK_SOURCE_LABELS[id]).toBeTruthy();
    }
    expect(PLAYBACK_SOURCE_LABELS).toEqual({
      downloaded: 'Downloaded',
      carmen: 'Render Relay',
      relay: 'Relay Server',
      direct: 'YouTube Music',
      custom: 'Carmen Server',
      invidious: 'Backup Server',
      podcast: 'Podcast',
      audiobook: 'Audiobook',
      musicVideo: 'Music Video',
      musicVideoEmbed: 'Music Video · YouTube',
    });
  });
});
