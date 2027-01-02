/**
 * Tests for the playback-source routing (`playbackSource.ts`): the
 * three modes route to the right remote legs, the web's documented
 * YouTube Music fallback (CORS blocks direct in browsers, so the
 * website falls back to Render Relay) is explicit, Render Relay mode
 * never touches a direct URL, and stored garbage normalizes to Auto.
 * Pure routing only — no network, no settings store, no audio element.
 */
import { describe, expect, it } from 'vitest';

import {
  normalizePlaybackSourceMode,
  pickSyncRemoteSource,
  PLAYBACK_SOURCE_MODE_LABELS,
  PLAYBACK_SOURCE_MODES,
  remoteLegsForMode,
  shouldAttemptDirectResolve,
  webRemoteLegsForMode,
  type PlaybackSourceMode,
} from './playbackSource';

const CACHED_DIRECT = 'https://rr1---sn.googlevideo.com/videoplayback?expire=1';
const RENDER_URL = 'https://carmen-api.onrender.com/stream?vidId=abc';
const BACKUP_URL = 'https://yt.chocolatemoo53.com/latest_version?id=abc&itag=140&local=true';

describe('normalizePlaybackSourceMode', () => {
  it('keeps the three known modes', () => {
    expect(PLAYBACK_SOURCE_MODES).toEqual(['auto', 'ytmusic', 'render']);
    for (const mode of PLAYBACK_SOURCE_MODES) {
      expect(normalizePlaybackSourceMode(mode)).toBe(mode);
    }
  });

  it('normalizes stored garbage, null and undefined to Auto', () => {
    expect(normalizePlaybackSourceMode('banana')).toBe('auto');
    expect(normalizePlaybackSourceMode('')).toBe('auto');
    expect(normalizePlaybackSourceMode(null)).toBe('auto');
    expect(normalizePlaybackSourceMode(undefined)).toBe('auto');
    expect(normalizePlaybackSourceMode(42)).toBe('auto');
  });

  it('labels the modes with the exact switcher names', () => {
    expect(PLAYBACK_SOURCE_MODE_LABELS).toEqual({
      auto: 'Auto',
      ytmusic: 'YouTube Music',
      render: 'Render Relay',
    });
  });
});

describe('remoteLegsForMode — the pure mode semantics', () => {
  it('Auto tries direct first, then the Render relay', () => {
    expect(remoteLegsForMode('auto')).toEqual(['backup', 'direct', 'render']);
  });

  it('YouTube Music is direct only', () => {
    expect(remoteLegsForMode('ytmusic')).toEqual(['direct']);
  });

  it('Render Relay never attempts a direct resolve', () => {
    expect(remoteLegsForMode('render')).toEqual(['render']);
  });
});

describe('webRemoteLegsForMode — the web deviation, documented', () => {
  it('keeps Auto and Render Relay unchanged', () => {
    expect(webRemoteLegsForMode('auto')).toEqual(['backup', 'direct', 'render']);
    expect(webRemoteLegsForMode('render')).toEqual(['render']);
  });

  it('adds the Render relay as the fallback for YouTube Music on the web', () => {
    // Browsers block direct InnerTube (CORS verdict 2026-12-06 RED), so
    // without this the option would fail every song on the website. The
    // Settings UI carries the honest note; the pure selector above stays
    // direct-only, and iOS (native, no CORS) uses it.
    expect(webRemoteLegsForMode('ytmusic')).toEqual(['backup', 'direct', 'render']);
  });
});

describe('shouldAttemptDirectResolve', () => {
  it('is true for Auto and YouTube Music, false for Render Relay', () => {
    expect(shouldAttemptDirectResolve('auto')).toBe(true);
    expect(shouldAttemptDirectResolve('ytmusic')).toBe(true);
    expect(shouldAttemptDirectResolve('render')).toBe(false);
  });
});

describe('pickSyncRemoteSource — the tap-gesture prime', () => {
  const withCache = { cachedDirectUrl: CACHED_DIRECT, renderUrl: RENDER_URL, backupUrl: BACKUP_URL };
  const withoutCache = { cachedDirectUrl: null, renderUrl: RENDER_URL, backupUrl: BACKUP_URL };

  it('Auto: Main Server (former Backup) wins first', () => {
    expect(pickSyncRemoteSource('auto', withCache)).toEqual({
      url: BACKUP_URL,
      kind: 'stream',
    });
    expect(pickSyncRemoteSource('auto', withoutCache)).toEqual({
      url: BACKUP_URL,
      kind: 'stream',
    });
  });

  it('YouTube Music: Main Server first on the web', () => {
    expect(pickSyncRemoteSource('ytmusic', withCache)).toEqual({
      url: BACKUP_URL,
      kind: 'stream',
    });
    expect(pickSyncRemoteSource('ytmusic', withoutCache)).toEqual({
      url: BACKUP_URL,
      kind: 'stream',
    });
  });

  it('Render Relay: always the relay, even with a cached direct URL', () => {
    expect(pickSyncRemoteSource('render', withCache)).toEqual({
      url: RENDER_URL,
      kind: 'stream',
    });
    expect(pickSyncRemoteSource('render', withoutCache)).toEqual({
      url: RENDER_URL,
      kind: 'stream',
    });
  });

  it('accepts every mode without crashing', () => {
    const modes: PlaybackSourceMode[] = ['auto', 'ytmusic', 'render'];
    for (const mode of modes) {
      expect(pickSyncRemoteSource(mode, withoutCache)).not.toBeNull();
    }
  });
});
