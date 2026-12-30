/**
 * Minimal API client for the FastAPI backend.
 */
import { getSettingsSnapshot } from './settings/store';
import type { LyricsProvider } from './types/models';

const ENV_BASE = import.meta.env.VITE_API_BASE || 'https://api-carmen-v1.syr.qzz.io';

function trimBase(value: unknown): string {
  return String(value || '').replace(/\/+$/, '');
}

/**
 * Base URL of the backend, without a trailing slash.
 *
 * Resolved per request so the "Server URL" override in Settings applies
 * without a restart (falls back to `VITE_API_BASE`, then the working Carmen server (Render servers suspended 2026-12-30)).
 */
export function apiBase(): string {
  const override = getSettingsSnapshot().apiBase;
  return trimBase(override) || trimBase(ENV_BASE);
}

/**
 * Friendly message shown when the configured server predates the import
 * & sharing endpoints (`/convert/*`, `/share/*`).
 *
 * An outdated server answers those routes in ways that look broken
 * rather than missing — its SPA catch-all serves `index.html` with
 * HTTP 200 for unknown GETs and a bare "Method Not Allowed" for unknown
 * POSTs — so the import/share services translate those answers into
 * this exact wording instead of showing a fake empty preview or leaking
 * the raw framework text. `feature` is the user-facing feature name
 * ("Playlist import", "Playlist sharing"); the host is the configured
 * API base with the protocol stripped.
 */
export function serverOutdatedMessage(feature: string): string {
  const base = apiBase();
  let host = base.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split('/')[0] ?? base;
  try {
    host = new URL(base).host || host;
  } catch {
    /* keep the stripped base */
  }
  return `${feature} isn't available on this Carmen server yet — ${host} is running an older Carmen build without the import & sharing endpoints. Update the server to the latest Carmen and try again. Browsing and playback are unaffected.`;
}

/** Whether `text` is a {@link serverOutdatedMessage} (surface it verbatim). */
export function isOutdatedServerMessage(text: unknown): boolean {
  return (
    typeof text === 'string' &&
    text.includes("isn't available on this Carmen server yet") &&
    text.includes('older Carmen build without the import & sharing endpoints')
  );
}

export class ApiError extends Error {
  status: number;
  payload: unknown;

  constructor(message: string, status: number, payload: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.payload = payload;
  }
}

export type QueryParams = Record<string, string | number | boolean | undefined | null>;

/**
 * GET a JSON payload from the backend.
 *
 * @param path e.g. "/browsing/home"
 * @param params query string parameters (empty values are skipped)
 * @param signal abort signal
 */
export async function apiGet(path: string, params: QueryParams = {}, signal?: AbortSignal): Promise<any> {
  const url = new URL(apiBase() + path, window.location.href);
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') {
      url.searchParams.set(key, String(value));
    }
  });

  let response: Response;
  try {
    response = await fetch(url, { signal });
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') throw error;
    throw new ApiError('Cannot reach the server', 0, null);
  }

  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const detail =
      (payload && (payload.detail || payload.message)) ||
      `Request failed (${response.status})`;
    throw new ApiError(String(detail), response.status, payload);
  }
  return payload;
}

/**
 * POST a JSON body to the backend and parse the JSON response.
 *
 * Same error plumbing as `apiGet`: network failures and non-2xx answers
 * surface as `ApiError` carrying the server's `detail` message.
 *
 * @param path e.g. "/share/playlists"
 * @param body JSON-serializable request body
 * @param signal abort signal
 */
export async function apiPostJson(path: string, body: unknown, signal?: AbortSignal): Promise<any> {
  let response: Response;
  try {
    response = await fetch(apiBase() + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
      signal,
    });
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') throw error;
    throw new ApiError('Cannot reach the server', 0, null);
  }

  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const detail =
      (payload && (payload.detail || payload.message)) ||
      `Request failed (${response.status})`;
    throw new ApiError(String(detail), response.status, payload);
  }
  return payload;
}

/** Absolute URL of the proxied audio stream for a video. */
export function streamUrl(videoId: string): string {
  // Streams default to the working Carmen server (Render suspended 2026-12-30, repointed):
  // it has the latest fixes (InnerTube tier, authenticated retry, warning
  // logs) and its own YouTube cookies. The demo server stays the automatic
  // fallback via streamFallbackUrl() when the primary fails. Set
  // VITE_STREAM_BASE to override, and the Settings "Server URL" override
  // still wins over both when it is set.
  const streamBase =
    import.meta.env.VITE_STREAM_BASE || 'https://api-carmen-v1.syr.qzz.io';
  const override = getSettingsSnapshot().apiBase;
  const base = trimBase(override) || trimBase(streamBase);
  return `${base}/stream?vidId=${encodeURIComponent(videoId)}`;
}

/**
 * The other stream server, tried when the primary stream fails.
 *
 * A track is playable when it is in EITHER server's cache, so the player
 * falls back to the other one instead of giving up: if the primary stream
 * is the regional relay, the fallback is our own server (its Telegram cache),
 * and if the primary is our own server (or a custom override), the
 * fallback is the Frankfurt regional server. (The old upstream demo
 * relay died with 502s and was not ours to fix, 2026-12-13.) Returns null when
 * both would be the same server, so there is nothing to fall back to.
 */
export function streamFallbackUrl(videoId: string): string | null {
  const demo = 'https://api-carmen-v1.syr.qzz.io';
  const primary = streamUrl(videoId);
  const primaryBase = primary.replace(/\/stream\?.*$/, '');
  if (primaryBase === trimBase(demo)) {
    const own = trimBase(apiBase());
    if (!own || own === trimBase(demo)) return null;
    return `${own}/stream?vidId=${encodeURIComponent(videoId)}`;
  }
  return `${demo}/stream?vidId=${encodeURIComponent(videoId)}`;
}

/**
 * Session memo of enriched track payloads (metadata **and** lyrics).
 *
 * `/browsing/track` already returns the lyrics alongside the rest of the track
 * data, so one call per song is enough; this cache makes flipping back to a
 * recently played song — or reopening the player — reuse that payload instead
 * of asking the server again. Keyed by video id + lyrics provider (a provider
 * change is a different answer), and failures are evicted so they retry.
 */
const trackMetaCache = new Map<string, Promise<any>>();

/** Enriched track metadata with the configured lyrics provider applied. */
export async function fetchTrackMeta(
  videoId: string,
  lyricsProvider: LyricsProvider,
  signal?: AbortSignal,
): Promise<any> {
  const key = `${videoId}:${lyricsProvider || 'auto'}`;
  const cached = trackMetaCache.get(key);
  if (cached) return cached;

  // `auto` is the server default — omit the query so cached entries shared
  // between "Auto" and unset clients stay identical.
  const request = apiGet(
    `/browsing/track/${videoId}`,
    lyricsProvider && lyricsProvider !== 'auto' ? { provider: lyricsProvider } : {},
    signal,
  ).catch((error) => {
    trackMetaCache.delete(key); // never memo a failure — let it retry
    throw error;
  });
  trackMetaCache.set(key, request);
  return request;
}

/**
 * Last-resort direct stream via a public Invidious instance (itag 140,
 * AAC/m4a, range-capable). Tried only after BOTH Carmen servers failed:
 * every datacenter IP we own is bot-checked by YouTube for uncached
 * tracks (proven live 2026-12-13), while the instance's companion
 * extractor still answers. The <audio> element plays it cross-origin
 * directly — no Carmen server in the path at all.
 */
export function invidiousStreamUrl(videoId: string): string {
  return `https://yt.chocolatemoo53.com/latest_version?id=${encodeURIComponent(videoId)}&itag=140&local=true`;
}
