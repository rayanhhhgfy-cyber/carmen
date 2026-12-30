/**
 * InnerTube stream resolution through the app's own same-origin proxy —
 * the browser NEVER calls YouTube cross-origin again.
 *
 * RE-ENABLED 2026-12-30 per Rayan: try the original YouTube Music
 * player route FIRST, then fall back to the backend /stream (Render
 * servers suspended that day, fallback repointed to the working
 * Carmen server). Live re-test 2026-12-30: proxy answered 502
 * bot-checked in ~1.7s with a 120s latch, so repeat plays fall
 * through fast; songs that do resolve play direct.
 *
 * PARKED 2026-12-06, RE-VERIFIED 2026-12-13 — the proxy is OUT of
 * the web playback chain. Live verdict (curled from the deployed
 * endpoint, Al-Mulk + Kifak Inta): Vercel's IPs are
 * bot-checked for anonymous /player calls GENERALLY, not just for one
 * song — Kifak Inta AND Nassam (which plays fine via Render) both fail
 * on all three clients, twice (VISIONOS UNPLAYABLE, TVHTML5_SIMPLY
 * UNPLAYABLE, WEB_REMIX LOGIN_REQUIRED). The proxy resolves nothing
 * anonymously, so calling it on every play only added ~1.6s of dead
 * latency before the Render fallback. `resolveDirectStreamUrl` below
 * therefore returns null immediately — the player goes straight to
 * Render `/stream`, and music videos fall back to the YouTube embed
 * (Phase 5's unknown-availability path). The proxy function
 * (`api/innertube/player.ts`) stays DEPLOYED and this module keeps the
 * client registry, the pure helpers and the cache/latch machinery, so
 * re-enabling it later is a small, deliberate change — but it must
 * never silently re-enter the default path. Re-enable only with a
 * fresh decision (non-datacenter egress, a logged-in path, or a
 * PO-token path). The probe page (`public/innertube-probe.html`)
 * stays as the diagnostic for the proxy itself.
 *
 * Why: the CORS verdict (2026-12-06, origin carmen-cyan.vercel.app) is
 * RED on every direct probe shape — the browser's preflight to
 * music.youtube.com is refused and the simple text/plain request is
 * unreadable. The earlier direct client (fetch to music.youtube.com
 * from the browser, with the JSON → text/plain fallback and the session
 * latch) is GONE, not just latched: every direct call was removed in
 * this rewrite. The browser now POSTs only to `/api/innertube/player`
 * on the app's own origin, and that Vercel serverless function makes
 * the InnerTube calls server-side — the role Spotless's Rust core plays
 * (its Svelte UI never calls YouTube directly either).
 *
 * The proxy (`api/innertube/player.ts`) carries the request
 * construction copied from Spotless (`crates/innertube/src/transport.rs`
 * + `crates/innertube/clients.json`, GPL-3.0 — same compliance
 * situation as the Phase 1 port, already flagged to Rayyan): the client
 * order VISIONOS → TVHTML5_SIMPLY → WEB_REMIX, the per-client headers,
 * the visitorData from sw.js_data (with a SEPARATE anonymous one for
 * loginSupported:false clients), retries on transient/5xx/bot-wall, and
 * one visitorData refresh when every client is bot-checked. This module
 * keeps the client registry and the pure helpers (`buildPlayerBody`,
 * `pickDirectAudioFormat`) as the documented shape the proxy mirrors.
 *
 * Client identities below are copied VERBATIM from Spotless's
 * `crates/innertube/clients.json` (themselves copied from Metrolist's
 * `YouTubeClient.kt`). Two clients the original plan named are NOT here,
 * on purpose — both are absent from Spotless's current `clients.json`,
 * and Spotless documents why each is unusable as a stream client:
 *   - `ANDROID_VR_1_43_32`: removed 2026-09-22 (issue #292, KNOWN-ISSUES
 *     KI-11) — its URLs are served only for ranges ending inside the
 *     first mebibyte, so a plain `<audio>` GET 403s.
 *   - `IOS`: deliberately excluded from `STREAM_FALLBACK_ORDER` — its
 *     googlevideo URLs serve ONLY bounded-Range requests; a plain GET, a
 *     HEAD, or `Range: bytes=0-` all 403, while `Range: bytes=0-2047`
 *     returns 206. An `<audio>` element opens with a plain GET, so an
 *     IOS URL would fail before the first byte.
 * The stream order used here is therefore the one Carmen's server tier
 * already runs live: VISIONOS → TVHTML5_SIMPLY → WEB_REMIX. WEB_REMIX
 * is last because web clients need a PoToken + signature timestamp,
 * which the proxy does not generate — it answers UNPLAYABLE without
 * them, and the ladder then falls back to `/stream`.
 *
 * Fallback order (PARKED 2026-12-06): this resolve used to be the
 * first remote source in the playback ladder, with the Render
 * `/stream` path as the fallback after it. The proxy is now parked
 * (see the note at the top of this file) — `resolveDirectStreamUrl`
 * returns null immediately, so Render `/stream` IS the first remote
 * source and there is no dead hop in the default path. A proxy 502
 * (bot-checked on Vercel's IPs) is a per-video refusal, NOT a
 * transport failure, so it never latched: the next song still tried
 * the proxy first — that behaviour is preserved in the code for the
 * day the proxy is re-enabled.
 *
 * Unit tests: `services/innertube.test.ts` (mocked fetch only — the live
 * network is never touched in tests). The real-browser check is
 * `public/innertube-probe.html`, run from the app's own origin.
 */

/** Client identity, verbatim from Spotless's `crates/innertube/clients.json`. */
export interface InnertubeClientIdentity {
  /** Registry key, e.g. "VISIONOS". */
  key: string;
  /** Goes in `context.client.clientName`. */
  clientName: string;
  clientVersion: string;
  /** Numeric id → `X-YouTube-Client-Name` header (as a string). */
  clientId: string;
  /**
   * The client's User-Agent. Recorded for parity with Spotless and the
   * server tier, and for diagnostics — the proxy sends it on the wire;
   * the browser never sets it (fetch forbids it). Never passed to fetch.
   */
  userAgent: string;
  /** Extra `context.client` fields (`osName`, `deviceModel`, …). */
  extra: Record<string, string>;
}

/**
 * The stream clients, in the order they are tried — the same order as
 * Carmen's server tier (`_INNERTUBE_CLIENTS` in `server/core.py`) and
 * the proxy (`api/innertube/player.ts`). WEB_REMIX is metadata-only in
 * Spotless; here it is the last stream attempt, exactly as on the
 * server (it needs PoToken + STS, so it usually answers UNPLAYABLE —
 * one cheap POST before `/stream`).
 */
export const INNERTUBE_STREAM_CLIENTS: InnertubeClientIdentity[] = [
  {
    key: 'VISIONOS',
    clientName: 'VISIONOS',
    clientVersion: '0.1',
    clientId: '101',
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
    extra: {
      osName: 'visionOS',
      osVersion: '1.3.21O771',
      deviceMake: 'Apple',
      deviceModel: 'RealityDevice14,1',
    },
  },
  {
    key: 'TVHTML5_SIMPLY',
    clientName: 'TVHTML5_SIMPLY',
    clientVersion: '1.0',
    clientId: '75',
    userAgent:
      'Mozilla/5.0 (ChromiumStylePlatform) Cobalt/25.lts.30.1034943-gold (unlike Gecko), Unknown_TV_Unknown_0/Unknown (Unknown, Unknown)',
    extra: {},
  },
  {
    key: 'WEB_REMIX',
    clientName: 'WEB_REMIX',
    clientVersion: '1.20260213.01.00',
    clientId: '67',
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0',
    extra: {},
  },
];

export const INNERTUBE_BASE = 'https://music.youtube.com/youtubei/v1/';
export const INNERTUBE_ORIGIN = 'https://music.youtube.com';

/**
 * Same-origin proxy endpoint — the ONLY URL this module fetches. A
 * relative URL on purpose: the browser calls the app's own origin, so
 * CORS can never block it, on any deployment of the site.
 */
export const INNERTUBE_PROXY_URL = '/api/innertube/player';

/** The proxy caps its own resolve at ~3.5s; the browser waits a little longer. */
export const INNERTUBE_PROXY_TIMEOUT_MS = 5000;

/**
 * PARKED 2026-12-06 — the same-origin proxy is out of the web playback
 * chain (live verdict: Vercel's IPs are bot-checked for anonymous
 * /player calls generally — Kifak Inta AND Nassam both fail on all
 * clients, twice). While this is true, `resolveDirectStreamUrl`
 * returns null without any network call and the player goes straight
 * to Render `/stream`. Flip it back to false only with a fresh
 * decision (non-datacenter egress, a logged-in path, or a PO-token
 * path) — the proxy function stays deployed and the whole resolve
 * below stays intact as the re-enable path.
 */
export const INNERTUBE_PROXY_PARKED = false;

/** One `/player` attempt, kept for diagnostics (mirrors the server tier's per-client log lines). */
export interface InnertubeAttempt {
  client: string;
  /** Which request shape was used: the proxy always sends JSON server-side. */
  contentType: 'application/json' | 'text/plain';
  httpStatus: number | null;
  /** `playabilityStatus.status` when the call answered, else null. */
  status: string | null;
  /** `playabilityStatus.reason`, or the transport error that killed the attempt. */
  reason: string | null;
  /** Milliseconds the attempt took. */
  ms: number;
}

/** A resolved direct stream URL, with the diagnostics of how it was won. */
export interface DirectStreamResult {
  url: string;
  itag: number;
  /** Registry key of the client that produced the URL. */
  client: string;
  attempts: InnertubeAttempt[];
  /**
   * Phase 5 — the same /player answer's video, picked by the proxy
   * (`pickDirectVideoFormat` in `api/innertube/player.ts`): the direct
   * mp4 video URL, or null when the answer carried no playable video
   * format. `hasVideo` is false only when a /player OK answer had no
   * video format (the track has no music video); null when the proxy
   * never answered (bot-checked, unreachable) — unknown, not absent.
   */
  videoUrl: string | null;
  videoItag: number | null;
  hasVideo: boolean | null;
}

/** Injectable dependencies — tests pass a mocked fetch. */
export interface InnertubeDeps {
  fetchImpl?: typeof fetch;
}

function resolveDeps(deps?: InnertubeDeps): Required<InnertubeDeps> {
  return {
    fetchImpl: deps?.fetchImpl ?? fetch,
  };
}

/** What a `fetch` failure looks like: a TypeError means network/CORS, anything else is the server answering. */
function isTransportError(error: unknown): boolean {
  return error instanceof TypeError;
}

// ── /player request body (the shape the proxy sends) ──────────────────────

/** The `/player` request body — the server tier's shape: context + videoId only. */
export function buildPlayerBody(
  client: InnertubeClientIdentity,
  videoId: string,
  visitorData: string | null,
): Record<string, unknown> {
  return {
    context: {
      client: {
        clientName: client.clientName,
        clientVersion: client.clientVersion,
        hl: 'en',
        gl: 'US',
        ...(visitorData ? { visitorData } : {}),
        ...client.extra,
      },
    },
    videoId,
  };
}

// ── format picking ────────────────────────────────────────────────────────

interface PlayerFormat {
  itag?: unknown;
  mimeType?: unknown;
  url?: unknown;
  bitrate?: unknown;
}

/**
 * Best direct audio URL in a `/player` response, or null — the server
 * tier's `_pick_innertube_audio`, verbatim in behaviour: only formats
 * carrying a plain `url` count (ciphered ones — `signatureCipher` —
 * need the player-JS decipher step, which this resolver deliberately
 * does not reimplement; that is yt-dlp's job, one tier down on the
 * server). itag 140 (m4a 128k) is preferred for player compatibility;
 * otherwise the highest-bitrate direct audio format wins.
 */
export function pickDirectAudioFormat(
  streamingData: unknown,
): { url: string; itag: number } | null {
  if (!streamingData || typeof streamingData !== 'object') return null;
  const data = streamingData as { adaptiveFormats?: unknown; formats?: unknown };
  const formats = [
    ...(Array.isArray(data.adaptiveFormats) ? data.adaptiveFormats : []),
    ...(Array.isArray(data.formats) ? data.formats : []),
  ] as PlayerFormat[];
  const audio = formats.filter(
    (format) =>
      typeof format.mimeType === 'string' &&
      format.mimeType.startsWith('audio/') &&
      typeof format.url === 'string' &&
      format.url.length > 0,
  );
  if (!audio.length) return null;
  for (const format of audio) {
    if (format.itag === 140 && typeof format.url === 'string') {
      return { url: format.url, itag: 140 };
    }
  }
  let best: PlayerFormat | null = null;
  let bestBitrate = -1;
  for (const format of audio) {
    const bitrate = typeof format.bitrate === 'number' ? format.bitrate : 0;
    if (bitrate > bestBitrate) {
      bestBitrate = bitrate;
      best = format;
    }
  }
  if (!best || typeof best.url !== 'string') return null;
  return { url: best.url, itag: typeof best.itag === 'number' ? best.itag : 0 };
}

// ── resolved-URL cache ────────────────────────────────────────────────────

/** Direct URLs expire (`expiresInSeconds`, ~6 h) — the cache honours that, capped at 6 h. */
const DIRECT_URL_TTL_CAP_MS = 6 * 60 * 60 * 1000;
const DIRECT_URL_DEFAULT_TTL_MS = 60 * 60 * 1000;
const DIRECT_URL_CACHE_LIMIT = 20;

interface CachedDirectUrl {
  url: string;
  itag: number;
  client: string;
  expiresAt: number;
  /** Phase 5: the same answer's video URL / itag / has-video flag. */
  videoUrl: string | null;
  videoItag: number | null;
  hasVideo: boolean | null;
}

const directUrlCache = new Map<string, CachedDirectUrl>();

function rememberDirectUrl(
  videoId: string,
  result: DirectStreamResult,
  expiresInSeconds: unknown,
): void {
  const seconds = typeof expiresInSeconds === 'string' ? Number.parseInt(expiresInSeconds, 10) : NaN;
  const ttl = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : DIRECT_URL_DEFAULT_TTL_MS;
  directUrlCache.set(videoId, {
    url: result.url,
    itag: result.itag,
    client: result.client,
    expiresAt: Date.now() + Math.min(ttl, DIRECT_URL_TTL_CAP_MS),
    videoUrl: result.videoUrl,
    videoItag: result.videoItag,
    hasVideo: result.hasVideo,
  });
  while (directUrlCache.size > DIRECT_URL_CACHE_LIMIT) {
    const oldest = directUrlCache.keys().next().value;
    if (oldest === undefined) break;
    directUrlCache.delete(oldest);
  }
}

/**
 * A fresh direct URL for *videoId* resolved earlier this session (by the
 * next-track preload, or a previous play) — the synchronous read the
 * player's tap-gesture prime uses. Null when nothing fresh is cached.
 * (While the proxy is parked — 2026-12-06 — no resolve ever fills the
 * cache, so this always returns null in practice; the cache stays for
 * the day the proxy is re-enabled.)
 */
export function getCachedDirectUrl(
  videoId: string,
): {
  url: string;
  itag: number;
  client: string;
  videoUrl: string | null;
  videoItag: number | null;
  hasVideo: boolean | null;
} | null {
  const cached = directUrlCache.get(videoId);
  if (!cached || cached.expiresAt <= Date.now()) {
    if (cached) directUrlCache.delete(videoId);
    return null;
  }
  return {
    url: cached.url,
    itag: cached.itag,
    client: cached.client,
    videoUrl: cached.videoUrl,
    videoItag: cached.videoItag,
    hasVideo: cached.hasVideo,
  };
}

// ── session latch ─────────────────────────────────────────────────────────

/**
 * True once a resolve has failed at the TRANSPORT layer (a network
 * TypeError reaching the proxy itself — the same-origin endpoint
 * unreachable). While latched, resolves return null immediately instead
 * of burning a failed fetch on every song; the player falls straight
 * through to `/stream`. A successful resolve clears the latch. A proxy
 * 502 (YouTube bot-checked the proxy's IP, or the video is unplayable)
 * is an HTTP answer, NOT a transport failure, so it never latches.
 */
let directUnavailable = false;

export function isDirectUnavailable(): boolean {
  return directUnavailable;
}

/** Diagnostics of the most recent resolve — per-client status/reason, for the player log / bug reports. */
let lastAttempts: InnertubeAttempt[] = [];

export function getLastInnertubeAttempts(): InnertubeAttempt[] {
  return [...lastAttempts];
}

/** Test hook: clears the URL cache and the latch. */
export function resetInnertubeState(): void {
  directUrlCache.clear();
  directUnavailable = false;
  lastAttempts = [];
}

// ── resolve ───────────────────────────────────────────────────────────────

interface ProxyResolveResponse {
  url?: unknown;
  itag?: unknown;
  client?: unknown;
  expiresInSeconds?: unknown;
  attempts?: unknown;
  error?: unknown;
  /** Phase 5: the same /player answer's video (see DirectStreamResult). */
  videoUrl?: unknown;
  videoItag?: unknown;
  hasVideo?: unknown;
}

function isAttemptArray(value: unknown): value is InnertubeAttempt[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        item !== null &&
        typeof item === 'object' &&
        typeof (item as { client?: unknown }).client === 'string',
    )
  );
}

/**
 * Resolve a direct CDN URL for *videoId* via the same-origin proxy —
 * the web twin of the server tier's `resolve_stream_url_innertube`,
 * with the client walk, the visitorData handling and the retries all
 * done inside the proxy. The browser sends one POST to its own origin
 * and reads back the resolved URL plus the per-client diagnostics.
 * Returns null when the proxy could not resolve a direct audio URL —
 * the caller falls back to the Render `/stream` path. Never throws for
 * a failed resolve (only for a caller bug, e.g. an empty videoId);
 * every failure reason is recorded in `getLastInnertubeAttempts()`.
 *
 * PARKED 2026-12-06 (live verdict: Vercel's IPs are bot-checked for
 * anonymous /player calls generally — Kifak Inta AND Nassam both fail
 * on all clients, twice): this function returns null immediately and
 * makes NO network call, so the player goes straight to Render
 * `/stream` with no dead hop. The whole proxy resolve below is kept
 * intact (unreachable while parked) so re-enabling it later is one
 * deliberate change, not a rewrite.
 */
export async function resolveDirectStreamUrl(
  videoId: string,
  deps?: InnertubeDeps,
): Promise<DirectStreamResult | null> {
  if (!videoId) throw new Error('resolveDirectStreamUrl: empty videoId');
  if (INNERTUBE_PROXY_PARKED) {
    // PARKED 2026-12-06: the proxy resolves nothing anonymously (see
    // the module header). Return null before any fetch — the caller
    // falls straight through to Render /stream. Flip the flag back to
    // false only with a fresh decision; the whole resolve below is the
    // re-enable path.
    return null;
  }
  if (directUnavailable) return null;
  const cached = getCachedDirectUrl(videoId);
  if (cached) {
    return {
      url: cached.url,
      itag: cached.itag,
      client: cached.client,
      attempts: [],
      videoUrl: cached.videoUrl,
      videoItag: cached.videoItag,
      hasVideo: cached.hasVideo,
    };
  }
  const { fetchImpl } = resolveDeps(deps);
  const startedAt = Date.now();
  let response: Response;
  try {
    response = await fetchImpl(INNERTUBE_PROXY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ videoId }),
      signal: AbortSignal.timeout(INNERTUBE_PROXY_TIMEOUT_MS),
    });
  } catch (error) {
    // The proxy itself is unreachable at the network layer: latch for
    // the session so the next song falls straight through to `/stream`.
    // (A timeout is not a latch — the proxy may just be slow this once.)
    const reason = error instanceof Error ? error.message : String(error);
    lastAttempts = [
      {
        client: 'proxy',
        contentType: 'application/json',
        httpStatus: null,
        status: null,
        reason,
        ms: Date.now() - startedAt,
      },
    ];
    if (isTransportError(error)) {
      directUnavailable = true;
      console.warn(
        '[innertube] same-origin proxy unreachable from this browser (network error) — falling back to /stream for this session',
      );
    } else {
      console.warn(`[innertube] proxy resolve failed for ${videoId}: ${reason}`);
    }
    return null;
  }
  const payload = (await response.json().catch(() => null)) as ProxyResolveResponse | null;
  const proxyAttempts = payload && isAttemptArray(payload.attempts) ? payload.attempts : [];
  lastAttempts = proxyAttempts;
  if (!response.ok || !payload || typeof payload.url !== 'string' || !payload.url) {
    // The proxy answered (502/400/…) but could not resolve — about the
    // video or the proxy's IP, never a reason to latch.
    const reason =
      typeof payload?.error === 'string' ? payload.error : `proxy HTTP ${response.status}`;
    console.warn(`[innertube] proxy could not resolve ${videoId}: ${reason}`);
    return null;
  }
  const result: DirectStreamResult = {
    url: payload.url,
    itag: typeof payload.itag === 'number' ? payload.itag : 0,
    client: typeof payload.client === 'string' ? payload.client : 'proxy',
    attempts: proxyAttempts,
    videoUrl:
      typeof payload.videoUrl === 'string' && payload.videoUrl ? payload.videoUrl : null,
    videoItag: typeof payload.videoItag === 'number' ? payload.videoItag : null,
    hasVideo: typeof payload.hasVideo === 'boolean' ? payload.hasVideo : null,
  };
  rememberDirectUrl(videoId, result, payload.expiresInSeconds);
  directUnavailable = false;
  console.info(
    `[innertube] resolved ${videoId} via proxy (${result.client}, itag ${result.itag})`,
  );
  return result;
}

// ── music video (Phase 5) ─────────────────────────────────────────────────

/**
 * The direct video URL for *videoId* (Phase 5), from the same proxy
 * resolve as the audio URL — one POST answers both, so this is a thin
 * wrapper over `resolveDirectStreamUrl`, not a second network call.
 * Returns the video URL + whether the track is known to have a video:
 * `{ videoUrl: null, hasVideo: false }` is the honest "no music video"
 * answer (a /player OK answer with no video format); `{ videoUrl:
 * null, hasVideo: null }` means the proxy never answered (bot-checked
 * or unreachable) — unknown, and the caller falls back to the YouTube
 * embed instead of claiming anything.
 *
 * PARKED 2026-12-06: with the proxy out of the playback chain this
 * always returns the all-null "unknown" answer, so the web player
 * falls back to the embed — exactly the transport that plays today.
 */
export async function resolveDirectVideoUrl(
  videoId: string,
  deps?: InnertubeDeps,
): Promise<{ videoUrl: string | null; videoItag: number | null; hasVideo: boolean | null }> {
  const resolved = await resolveDirectStreamUrl(videoId, deps);
  if (!resolved) return { videoUrl: null, videoItag: null, hasVideo: null };
  return {
    videoUrl: resolved.videoUrl,
    videoItag: resolved.videoItag,
    hasVideo: resolved.hasVideo,
  };
}
