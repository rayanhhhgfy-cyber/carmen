/**
 * Direct InnerTube stream resolution — the web app calls YouTube Music's
 * InnerTube `/player` straight from the browser, no Carmen server in the
 * middle. Ported concepts from Spotless (GPL-3.0, fjenn/spotless-publik,
 * `crates/innertube`: `clients.rs` / `endpoints.rs` / `models/context.rs` /
 * `models/player.rs` / `examples/resolve.rs`) and from Carmen's own server
 * tier (`server/core.py` `resolve_stream_url_innertube`, same client set
 * and the same format-picking rule) — see the notes below for where the
 * port deliberately diverges.
 *
 * Why this exists: the Render server's datacenter IP gets bot-checked by
 * YouTube for some videos (Fairuz "Kifak Inta", RYUsdVmMxxc, 2026-12-06:
 * every InnerTube client + the whole yt-dlp ladder answered "Sign in to
 * confirm you're not a bot"), while the same song resolves fine from
 * other IPs. A browser calling InnerTube directly uses the user's own IP,
 * so it is the first remote source in the playback ladder; the Render
 * `/stream` path stays as the fallback, unchanged.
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
 * which this resolver does not generate — it answers UNPLAYABLE without
 * them, and the ladder then falls back to `/stream`.
 *
 * Browser limits (nothing to work around — the probe page measures them):
 * fetch CANNOT set `User-Agent`, `Origin` or `Referer` (forbidden
 * headers): the browser sends its own UA and the app's own Origin. The
 * `X-YouTube-Client-Name` / `X-YouTube-Client-Version` headers ARE
 * settable but make the request non-simple, which triggers a CORS
 * preflight; the client therefore tries `application/json` first and,
 * when that fails at the network layer (preflight refused / CORS), retries
 * the same client once as a simple `text/plain` request with no custom
 * headers. The client identity itself always travels in the request
 * body, exactly like the server tier's.
 *
 * CORS is the gate: none of this works unless music.youtube.com answers
 * the browser's origin. A session latch (`isDirectUnavailable`) records
 * a transport-level failure (every attempt dying with a network/CORS
 * TypeError) and skips further direct attempts for the rest of the
 * session, so a blocked browser falls back to `/stream` silently after
 * the first song. Per-video refusals (UNPLAYABLE, no direct format) do
 * NOT latch — they are about the video, not the transport.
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
   * server tier, and for diagnostics — fetch forbids setting it, so the
   * browser sends its own UA on the wire. Never passed to fetch.
   */
  userAgent: string;
  /** Extra `context.client` fields (`osName`, `deviceModel`, …). */
  extra: Record<string, string>;
}

/**
 * The stream clients, in the order they are tried — the same order as
 * Carmen's server tier (`_INNERTUBE_CLIENTS` in `server/core.py`).
 * WEB_REMIX is metadata-only in Spotless; here it is the last stream
 * attempt, exactly as on the server (it needs PoToken + STS, so it
 * usually answers UNPLAYABLE — one cheap POST before `/stream`).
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

/** The metadata client (WEB_REMIX) — used only for the visitorData search fallback. */
const METADATA_CLIENT = INNERTUBE_STREAM_CLIENTS[2]!;

export const INNERTUBE_BASE = 'https://music.youtube.com/youtubei/v1/';
export const INNERTUBE_ORIGIN = 'https://music.youtube.com';

/** visitorData lifetime, matching the server tier (30 minutes). */
export const VISITOR_DATA_TTL_MS = 30 * 60 * 1000;

/** localStorage key for the cached visitorData. */
export const VISITOR_DATA_STORAGE_KEY = 'carmen:innertube:visitorData:v1';

/** One `/player` attempt, kept for diagnostics (mirrors the server tier's per-client log lines). */
export interface InnertubeAttempt {
  client: string;
  /** Which request shape was used: the JSON one (preflighted) or the simple text/plain one. */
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
}

/** Minimal storage surface — injectable so tests never touch localStorage. */
export interface InnertubeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** In-memory storage, used when localStorage is unavailable (tests, private mode). */
export function createMemoryStorage(initial: Record<string, string> = {}): InnertubeStorage {
  const store = new Map(Object.entries(initial));
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
  };
}

let memoryFallback: InnertubeStorage | null = null;

/** The real storage when available, an in-memory stand-in otherwise. */
export function defaultInnertubeStorage(): InnertubeStorage {
  try {
    if (typeof localStorage !== 'undefined' && localStorage !== null) {
      return localStorage;
    }
  } catch {
    /* blocked storage falls through to memory */
  }
  if (!memoryFallback) memoryFallback = createMemoryStorage();
  return memoryFallback;
}

/** Injectable dependencies — tests pass a mocked fetch + memory storage. */
export interface InnertubeDeps {
  fetchImpl?: typeof fetch;
  storage?: InnertubeStorage;
}

function resolveDeps(deps?: InnertubeDeps): Required<InnertubeDeps> {
  return {
    fetchImpl: deps?.fetchImpl ?? fetch,
    storage: deps?.storage ?? defaultInnertubeStorage(),
  };
}

const VISITOR_DATA_RE = /"visitorData"\s*:\s*"([^"]+)"/;

/** What a `fetch` failure looks like: a TypeError means network/CORS, anything else is the server answering. */
function isTransportError(error: unknown): boolean {
  return error instanceof TypeError;
}

// ── visitorData ───────────────────────────────────────────────────────────

/** Cached visitorData + when it was fetched (in-memory; the localStorage copy survives reloads). */
let cachedVisitorData: { value: string; fetchedAt: number } | null = null;

function readStoredVisitorData(storage: InnertubeStorage): { value: string; fetchedAt: number } | null {
  try {
    const raw = storage.getItem(VISITOR_DATA_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { value?: unknown; fetchedAt?: unknown };
    if (typeof parsed.value !== 'string' || typeof parsed.fetchedAt !== 'number') return null;
    return { value: parsed.value, fetchedAt: parsed.fetchedAt };
  } catch {
    return null;
  }
}

function storeVisitorData(storage: InnertubeStorage, value: string): void {
  cachedVisitorData = { value, fetchedAt: Date.now() };
  try {
    storage.setItem(
      VISITOR_DATA_STORAGE_KEY,
      JSON.stringify({ value, fetchedAt: cachedVisitorData.fetchedAt }),
    );
  } catch {
    /* storage full / blocked — the in-memory copy still serves this session */
  }
}

/**
 * Fetch a fresh visitorData token from YouTube Music, mirroring the server
 * tier (`_fetch_visitor_data`): first a plain GET of the homepage (what
 * Spotless does — `fetch_visitor_data` in `transport.rs`); if the page
 * carries no token, a WEB_REMIX search call, whose JSON response always
 * embeds one. Returns null when neither answers — the player calls then
 * go out without visitorData (the field is optional in Spotless's
 * context model) and their own diagnostics say what happened.
 */
export async function fetchVisitorData(deps?: InnertubeDeps): Promise<string | null> {
  const { fetchImpl, storage } = resolveDeps(deps);
  try {
    const response = await fetchImpl(INNERTUBE_ORIGIN + '/', {
      headers: { Accept: 'text/html,application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (response.ok) {
      const page = await response.text();
      const match = VISITOR_DATA_RE.exec(page);
      if (match?.[1]) {
        storeVisitorData(storage, match[1]);
        return match[1];
      }
    }
  } catch (error) {
    console.warn('[innertube] visitorData homepage fetch failed:', error);
  }
  // Fallback: a search response embeds visitorData in its JSON.
  try {
    const body = JSON.stringify({
      context: {
        client: {
          clientName: METADATA_CLIENT.clientName,
          clientVersion: METADATA_CLIENT.clientVersion,
          hl: 'en',
          gl: 'US',
        },
      },
      query: 'music',
    });
    const response = await fetchImpl(`${INNERTUBE_BASE}search?prettyPrint=false`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body,
      signal: AbortSignal.timeout(8000),
    });
    if (response.ok) {
      const payload = await response.text();
      const match = VISITOR_DATA_RE.exec(payload);
      if (match?.[1]) {
        storeVisitorData(storage, match[1]);
        return match[1];
      }
    }
  } catch (error) {
    console.warn('[innertube] visitorData search fallback failed:', error);
  }
  return null;
}

/** Cached visitorData, refreshed when stale or on demand — the server tier's `_visitor_data`. */
export async function getVisitorData(
  forceRefresh = false,
  deps?: InnertubeDeps,
): Promise<string | null> {
  const { storage } = resolveDeps(deps);
  if (!forceRefresh) {
    const cached = cachedVisitorData ?? readStoredVisitorData(storage);
    if (cached && Date.now() - cached.fetchedAt < VISITOR_DATA_TTL_MS) {
      cachedVisitorData = cached;
      return cached.value;
    }
  }
  return fetchVisitorData(deps);
}

// ── /player ───────────────────────────────────────────────────────────────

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

interface PlayerAttemptOutcome {
  json: Record<string, unknown> | null;
  contentType: 'application/json' | 'text/plain';
  httpStatus: number | null;
  /** The transport error, when the attempt never got an answer. */
  error: unknown;
}

/**
 * One `/player` call for one client. The JSON attempt carries the
 * `X-YouTube-Client-*` headers (Spotless / the server tier send them)
 * and therefore a CORS preflight; when it dies at the network layer the
 * same client is retried once as a simple `text/plain` request with no
 * custom headers, which needs no preflight. A non-2xx HTTP answer is
 * still an answer (returned, not thrown) — only a transport failure
 * throws, so the caller can tell "CORS blocked" from "YouTube refused".
 */
async function playerAttempt(
  client: InnertubeClientIdentity,
  videoId: string,
  visitorData: string | null,
  fetchImpl: typeof fetch,
): Promise<PlayerAttemptOutcome> {
  const body = JSON.stringify(buildPlayerBody(client, videoId, visitorData));
  const url = `${INNERTUBE_BASE}player?prettyPrint=false`;
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-YouTube-Client-Name': client.clientId,
        'X-YouTube-Client-Version': client.clientVersion,
      },
      body,
      signal: AbortSignal.timeout(10000),
    });
    const json = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    return { json, contentType: 'application/json', httpStatus: response.status, error: null };
  } catch (error) {
    // A timeout is a timeout, not a CORS verdict — report it, don't retry.
    if (error instanceof Error && error.name === 'AbortError') {
      return { json: null, contentType: 'application/json', httpStatus: null, error };
    }
    if (!isTransportError(error)) throw error;
    // Preflight refused or CORS-blocked: retry as a simple request.
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body,
        signal: AbortSignal.timeout(10000),
      });
      const json = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      return { json, contentType: 'text/plain', httpStatus: response.status, error: null };
    } catch (retryError) {
      return { json: null, contentType: 'text/plain', httpStatus: null, error: retryError };
    }
  }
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
 * player's tap-gesture prime uses. Null when nothing fresh is cached:
 * the prime then goes to the Render stream and the load effect tries
 * the direct resolve in the background instead.
 */
export function getCachedDirectUrl(
  videoId: string,
): { url: string; itag: number; client: string } | null {
  const cached = directUrlCache.get(videoId);
  if (!cached || cached.expiresAt <= Date.now()) {
    if (cached) directUrlCache.delete(videoId);
    return null;
  }
  return { url: cached.url, itag: cached.itag, client: cached.client };
}

// ── session latch ─────────────────────────────────────────────────────────

/**
 * True once a resolve has failed at the TRANSPORT layer on every attempt
 * (network/CORS TypeErrors, no HTTP answer at all) — i.e. this browser
 * cannot reach music.youtube.com directly. While latched, resolves
 * return null immediately instead of burning a round of failed fetches
 * on every song; the player falls straight through to `/stream`. A
 * successful resolve clears the latch. Per-video refusals never latch.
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

/** Test hook: clears the URL cache, the visitorData cache and the latch. */
export function resetInnertubeState(): void {
  directUrlCache.clear();
  cachedVisitorData = null;
  directUnavailable = false;
  lastAttempts = [];
}

// ── resolve ───────────────────────────────────────────────────────────────

/**
 * Resolve a direct CDN URL for *videoId* via InnerTube — the web twin of
 * the server tier's `resolve_stream_url_innertube`. Walks the stream
 * clients in order with the cached visitorData and returns the first
 * playable response with a direct audio URL. A bot-checked answer
 * (UNPLAYABLE / no audio) moves to the next client; when every client
 * fails, the visitorData is refreshed once and the clients are retried,
 * because a stale token is the common cause. Returns null when no
 * client produced a direct audio URL — the caller falls back to the
 * Render `/stream` path. Never throws for a failed resolve (only for a
 * caller bug, e.g. an empty videoId); every failure reason is recorded
 * in the returned diagnostics and in `getLastInnertubeAttempts()`.
 */
export async function resolveDirectStreamUrl(
  videoId: string,
  deps?: InnertubeDeps,
): Promise<DirectStreamResult | null> {
  if (!videoId) throw new Error('resolveDirectStreamUrl: empty videoId');
  if (directUnavailable) return null;
  const cached = getCachedDirectUrl(videoId);
  if (cached) {
    return { url: cached.url, itag: cached.itag, client: cached.client, attempts: [] };
  }
  const { fetchImpl } = resolveDeps(deps);
  const attempts: InnertubeAttempt[] = [];
  let sawTransportOnlyFailure = true;

  const attemptClient = async (
    client: InnertubeClientIdentity,
    visitorData: string | null,
  ): Promise<DirectStreamResult | null> => {
    const startedAt = Date.now();
    let outcome: PlayerAttemptOutcome;
    try {
      outcome = await playerAttempt(client, videoId, visitorData, fetchImpl);
    } catch (error) {
      // A failure inside the attempt itself (not a transport error) must
      // not kill the whole resolve — record it and move to the next client.
      // It is also not a CORS verdict, so it must not arm the latch.
      sawTransportOnlyFailure = false;
      attempts.push({
        client: client.key,
        contentType: 'application/json',
        httpStatus: null,
        status: null,
        reason: error instanceof Error ? error.message : String(error),
        ms: Date.now() - startedAt,
      });
      return null;
    }
    const ms = Date.now() - startedAt;
    if (outcome.error !== null || outcome.json === null) {
      const reason =
        outcome.error instanceof Error ? outcome.error.message : 'unreadable response';
      attempts.push({
        client: client.key,
        contentType: outcome.contentType,
        httpStatus: outcome.httpStatus,
        status: null,
        reason,
        ms,
      });
      if (!isTransportError(outcome.error)) {
        // An HTTP answer, a timeout, or an unreadable body all prove the
        // network path exists — only a bare TypeError is a CORS verdict.
        sawTransportOnlyFailure = false;
      }
      console.warn(
        `[innertube] /player failed for ${videoId} via ${client.key}: ${reason}`,
      );
      return null;
    }
    const playability = outcome.json.playabilityStatus as
      | { status?: unknown; reason?: unknown }
      | undefined;
    const status = typeof playability?.status === 'string' ? playability.status : null;
    const reason =
      typeof playability?.reason === 'string' ? playability.reason : status;
    attempts.push({
      client: client.key,
      contentType: outcome.contentType,
      httpStatus: outcome.httpStatus,
      status,
      reason,
      ms,
    });
    sawTransportOnlyFailure = false;
    if (status !== 'OK') {
      console.warn(
        `[innertube] /player not playable for ${videoId} via ${client.key}: ${reason ?? status}`,
      );
      return null;
    }
    const picked = pickDirectAudioFormat(outcome.json.streamingData);
    if (!picked) {
      console.warn(
        `[innertube] ${client.key} answered OK for ${videoId} but has no direct audio format`,
      );
      return null;
    }
    const result: DirectStreamResult = {
      url: picked.url,
      itag: picked.itag,
      client: client.key,
      attempts: [...attempts],
    };
    const streamingData = outcome.json.streamingData as { expiresInSeconds?: unknown } | undefined;
    rememberDirectUrl(videoId, result, streamingData?.expiresInSeconds);
    console.info(
      `[innertube] resolved ${videoId} via ${client.key} (itag ${picked.itag})`,
    );
    return result;
  };

  for (const refresh of [false, true]) {
    const visitorData = await getVisitorData(refresh, deps);
    for (const client of INNERTUBE_STREAM_CLIENTS) {
      const result = await attemptClient(client, visitorData);
      if (result) {
        directUnavailable = false;
        lastAttempts = attempts;
        return result;
      }
    }
    if (refresh) break;
    console.warn(`[innertube] all clients failed for ${videoId}, refreshing visitorData`);
  }

  lastAttempts = attempts;
  // Every attempt died without an HTTP answer: this browser cannot reach
  // music.youtube.com at all (CORS / network) — latch for the session so
  // the next song falls straight through to `/stream`.
  if (sawTransportOnlyFailure && attempts.length > 0) {
    directUnavailable = true;
    console.warn(
      '[innertube] direct InnerTube unreachable from this browser (all attempts failed at the network layer) — falling back to /stream for this session',
    );
  }
  return null;
}
