/**
 * Which source is actually playing, for the player indicator.
 *
 * The `<audio>` element only knows a URL, and `AudioSource.kind` alone
 * cannot tell the two servers apart (both are `'stream'`). This module
 * is the single place that maps an `AudioSource` to the short label the
 * UI shows — the player context sets its `playbackSource` state from it
 * everywhere it sets `sourceRef`, and the badge components only ever
 * read that state, so the label can never disagree with what the
 * element is playing.
 *
 * Labels are friendly names, never raw URLs or hostnames: the demo
 * server is the "Relay Server", the Render server is "Render Relay"
 * (the name the Settings playback-source picker uses), a custom
 * Settings-override host keeps the generic "Carmen Server", a local
 * file is "Downloaded", and a URL resolved directly from YouTube
 * Music's InnerTube (`services/innertube.ts`) is "YouTube Music" — no
 * Carmen server served it at all.
 */

import type { AudioSource } from '../offline/source';

/** Every source the indicator can name; `null` (in the context) = idle. */
export type PlaybackSourceId =
  | 'downloaded'
  | 'carmen'
  | 'relay'
  | 'direct'
  | 'custom'
  | 'invidious'
  | 'podcast'
  | 'audiobook'
  | 'musicVideo'
  | 'musicVideoEmbed';

/** The exact words the badge shows for each source. */
export const PLAYBACK_SOURCE_LABELS: Record<PlaybackSourceId, string> = {
  downloaded: 'Downloaded',
  carmen: 'Render Relay',
  relay: 'Relay Server',
  direct: 'YouTube Music',
  custom: 'Carmen Server',
  invidious: 'Backup Server',
  podcast: 'Podcast',
  audiobook: 'Audiobook',
  /**
   * Phase 5 — the picture is showing, so the badge names the picture,
   * not the audio leg underneath: "Music Video" for the native direct
   * video stream, "Music Video · YouTube" for the iframe embed
   * (YouTube's own player chrome — said so, not hidden).
   */
  musicVideo: 'Music Video',
  musicVideoEmbed: 'Music Video · YouTube',
};

/** Host of the Frankfurt regional relay server (see `api.ts`: `streamFallbackUrl`). */
export const DEMO_RELAY_HOST = 'carmen-api-eu.onrender.com';

/** Host of Rayyan's Render server (see `api.ts`: `streamUrl`). */
export const RENDER_HOST = 'carmen-api.onrender.com';

/**
 * Which server a `/stream` URL belongs to: the regional host is the relay,
 * the Render host is the user's own Carmen server, and any other host
 * is a custom Settings override ("Carmen Server"). An unparseable URL
 * is treated as the user's own server, never the relay.
 */
export function playbackSourceForStreamUrl(url: string): PlaybackSourceId {
  // The same-origin backup relay is a RELATIVE url — check it before
  // URL parsing, or it throws, lands in the catch, and the badge
  // dishonestly reads "Render Relay" for the backup leg.
  if (url.startsWith('/api/stream')) return 'invidious';
  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return 'carmen';
  }
  if (host === DEMO_RELAY_HOST) return 'relay';
  if (host.endsWith('chocolatemoo53.com')) return 'invidious';
  if (host === RENDER_HOST) return 'carmen';
  return 'custom';
}

/**
 * The indicator id for the source the element is on, or `null` when
 * there is no source. Asset/blob (downloaded file, stream cache) are
 * local, so both read "Downloaded" — the cache file is the song on the
 * device, not a server. A podcast enclosure reads "Podcast": the audio
 * comes from the publisher's feed, not from any Carmen server — and an audiobook chapter reads
 * "Audiobook": its file comes from archive.org, not from any Carmen server either.
 */
export function playbackSourceForAudioSource(
  source: AudioSource | null,
): PlaybackSourceId | null {
  if (!source) return null;
  switch (source.kind) {
    case 'asset':
    case 'blob':
      return 'downloaded';
    case 'innertube':
      return 'direct';
    case 'podcast':
      return 'podcast';
    case 'audiobook':
      return 'audiobook';
    case 'stream':
      return playbackSourceForStreamUrl(source.url);
  }
}
