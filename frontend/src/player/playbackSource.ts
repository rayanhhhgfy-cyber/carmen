/**
 * Playback source — where the music comes from (Phase 2 + switcher,
 * Rayyan's order 2026-12-06).
 *
 * The setting names exactly three sources:
 *   - "Auto" — Main Server first, then YouTube Music / Render Relay fallbacks.
 *   - "YouTube Music" — direct InnerTube `/player` (no relay).
 *   - "Render Relay" — his Render backend (`/stream`).
 *
 * This module is the pure routing layer: given a mode it says which
 * remote legs to try, in order. It never touches the network, the
 * settings store or the `<audio>` element, so the routing is unit
 * testable (`playbackSource.test.ts`) and the player just follows it.
 *
 * The web adds one documented deviation from the pure mode semantics
 * (`webRemoteLegsForMode`): browsers block direct InnerTube playback
 * (CORS verdict 2026-12-06 RED — the probe page proved it), so the
 * "YouTube Music" option on the website falls back to Render Relay
 * instead of failing every song. The Settings UI says so next to the
 * option — direct is never presented as working on the web. The iOS
 * app is native (no CORS), so it uses the pure legs: YouTube Music
 * there is direct-only, with no relay fallback.
 *
 * Downloaded songs never reach this module: the player checks the
 * local asset / stream cache first, and the mode only ever decides
 * between the two network legs.
 */

import type { AudioSource } from '../offline/source';
import type { PlaybackSourceMode } from '../types/models';

/** The three playback-source choices (Settings → Playback) — see `types/models.ts`. */
export type { PlaybackSourceMode };

export const PLAYBACK_SOURCE_MODES: PlaybackSourceMode[] = ['auto', 'ytmusic', 'render'];

/** The exact words the Settings picker shows for each mode. */
export const PLAYBACK_SOURCE_MODE_LABELS: Record<PlaybackSourceMode, string> = {
  auto: 'Auto',
  ytmusic: 'YouTube Music',
  render: 'Render Relay',
};

/** Stored garbage (or an unknown future value) is Auto — the safe default. */
export function normalizePlaybackSourceMode(value: unknown): PlaybackSourceMode {
  if (value === 'ytmusic' || value === 'render' || value === 'auto') return value;
  return 'auto';
}

/** One network leg a mode may try: direct InnerTube, or the Render relay. */
export type RemoteLeg = 'backup' | 'direct' | 'render';

/**
 * The remote legs for a mode, in try order — the platform-independent
 * semantics: Auto tries direct first, then the relay; YouTube Music is
 * direct only; Render Relay never attempts a direct resolve.
 */
export function remoteLegsForMode(mode: PlaybackSourceMode): RemoteLeg[] {
  switch (mode) {
    case 'ytmusic':
      return ['direct'];
    case 'render':
      return ['render'];
    case 'auto':
    default:
      return ['backup', 'direct', 'render'];
  }
}

/**
 * The legs the WEB player actually tries. Identical to
 * `remoteLegsForMode` except YouTube Music, which gains the Render
 * relay as a fallback — a browser cannot play direct InnerTube at all
 * (CORS), so without it the option would fail every song on the
 * website. The Settings UI carries the honest note for it.
 */
export function webRemoteLegsForMode(mode: PlaybackSourceMode): RemoteLeg[] {
  if (mode === 'ytmusic') return ['backup', 'direct', 'render'];
  return remoteLegsForMode(mode);
}

/** Whether this mode ever attempts a direct InnerTube resolve. */
export function shouldAttemptDirectResolve(mode: PlaybackSourceMode): boolean {
  return webRemoteLegsForMode(mode).includes('direct');
}

/**
 * The synchronous remote source for a track — what the player primes
 * the element with inside the tap gesture (no await allowed there).
 * A cached direct URL wins whenever the mode has a direct leg; the
 * Render relay is the fallback leg. Render Relay mode never looks at
 * the direct cache, even when a URL from an earlier Auto session is
 * still sitting in it.
 *
 * Returns null only when the mode has no leg that can produce a URL —
 * never on the web (every web mode ends on the relay leg).
 */
export function pickSyncRemoteSource(
  mode: PlaybackSourceMode,
  resolve: { cachedDirectUrl: string | null; renderUrl: string; backupUrl?: string },
): AudioSource | null {
  const legs = webRemoteLegsForMode(mode);
  // Rayan's order 2027-01-01: the former Backup Server is the main
  // server now — the first Carmen leg does not work for him, and this
  // leg is the one that actually played. Explicit Render Relay mode
  // has no backup leg, so that choice is still honoured.
  if (legs.includes('backup') && resolve.backupUrl) {
    return { url: resolve.backupUrl, kind: 'stream' };
  }
  if (legs.includes('direct') && resolve.cachedDirectUrl) {
    return { url: resolve.cachedDirectUrl, kind: 'innertube' };
  }
  if (legs.includes('render')) {
    return { url: resolve.renderUrl, kind: 'stream' };
  }
  return null;
}
