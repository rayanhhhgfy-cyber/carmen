/**
 * POST /api/innertube/player — same-origin InnerTube proxy (Phase 1, 2026-12-06).
 *
 * The web app's browser CANNOT call music.youtube.com directly: the CORS
 * verdict (2026-12-06, origin carmen-cyan.vercel.app) is RED on every
 * probe shape — the browser's preflight is refused and the simple
 * text/plain request is unreadable. So the browser calls only this
 * endpoint on the app's own origin, and this function makes the
 * InnerTube calls server-side, the role Spotless's Rust core plays
 * (its Svelte UI never calls YouTube directly either — Tauri IPC only).
 *
 * Request construction is copied from Spotless
 * (`crates/innertube/src/transport.rs` + `crates/innertube/clients.json`,
 * GPL-3.0 — same compliance situation as the Phase 1 port, already
 * flagged to Rayyan): POST https://music.youtube.com/youtubei/v1/player
 * with the per-client headers, the visitorData from sw.js_data, and the
 * client order VISIONOS → TVHTML5_SIMPLY → WEB_REMIX. Anonymous only —
 * no login, no cookie, no SAPISIDHASH: the proxy holds no session.
 *
 * visitorData: fetched from https://music.youtube.com/sw.js_data (NOT the
 * homepage — Spotless's `fetch_web_config`), with `SOCS=CAI` (EU consent,
 * as yt-dlp sends it). Two SEPARATE caches: the session one for
 * loginSupported clients (WEB_REMIX) and the anonymous one for
 * loginSupported:false clients (VISIONOS, TVHTML5_SIMPLY) — Spotless's
 * `set_anon_visitor_data`: VISIONOS bot-checks "Topic" tracks when its
 * visitorData is missing or the signed-in account's, and plays with a
 * fresh anonymous one (measured 2026-11-17). The live WEB_REMIX client
 * version is read from the same sw.js_data and used instead of the
 * bundled one (Spotless's `set_client_version`).
 *
 * Retry: transient failures (network error, timeout, 5xx, 429, or the
 * HTML bot-wall 403) are retried per client (2 attempts, ~500ms
 * backoff, Spotless's `RetryPolicy` shape); a 200 with UNPLAYABLE moves
 * to the next client. When every client is bot-checked, both visitorData
 * tokens are refreshed once and the clients are retried. A soft 3.5s
 * deadline stops starting new attempts, so a bot-checked resolve
 * answers (502 + attempts) fast enough for the client to fall through
 * to the next server immediately instead of stalling the tap.
 *
 * HONEST RISK: this runs on Vercel's IPs. YouTube may bot-check them for
 * a video exactly like it bot-checks Render's (Fairuz "Kifak Inta",
 * RYUsdVmMxxc, is the proof case). The Render /stream path stays the
 * fallback after this proxy — do not remove it until Kifak Inta plays
 * through here live.
 *
 * RE-VERIFIED 2026-12-13 (live, both proof tracks): Vercel answers 502
 * in 1.4–2.1s — every client UNPLAYABLE/LOGIN_REQUIRED "Sign in to
 * confirm you're not a bot", twice (visitor refresh included). The same
 * requests from a clean IP answer OK: VISIONOS itag 140 plain `url`
 * (no signatureCipher, no PoToken) serving full ranges. So the block
 * is the datacenter IP's reputation, not the client, version or
 * visitorData — and a PoToken would not lift it (PoToken gates format
 * access/SABR for web/TV clients, which answer "The page needs to be
 * reloaded" without one; it does not clear an IP bot-check, and
 * minting one needs BotGuard attestation, not feasible secret-free in
 * a serverless function). Clients deliberately NOT added, measured
 * 2026-12-13 from a clean IP: ANDROID_VR and IOS answer OK with itag
 * 140 but their URLs serve only the first 1 MiB (plain GET, `bytes=0-`
 * and any range starting ≥1 MiB all 403) — adding them would report a
 * false success that dies ~1 minute in; TVHTML5_SIMPLY_EMBEDDED_PLAYER
 * is dead ("no longer supported"), WEB_EMBEDDED_PLAYER/MWEB/TVHTML5
 * need a PoToken, IOS_MUSIC/ANDROID_MUSIC demand sign-in. VISIONOS
 * stays the only anonymous full-range client. What this proxy CAN do
 * is degrade instantly: clients race in parallel, the whole resolve
 * is capped at 3.5s, and an all-clients bot-check latches for 2 min
 * (module scope) so repeat plays get an immediate, explicit 502
 * `{ botChecked: true, retryAfterSeconds }` and fall through at once.
 *
 * Request:  POST { "videoId": "<11-char id>" }  (GET ?videoId=… also works,
 *           for the probe page and curl checks.)
 * Response: 200 { url, itag, client, expiresInSeconds, attempts,
 *                   visitorDataRefreshed, videoUrl, videoItag, hasVideo }
 *           (Phase 5: `videoUrl` is the direct mp4 video URL for the
 *           same /player answer, `hasVideo` false means the answer
 *           carried no playable video format — the track has no music
 *           video. A 502 carries no video information either way.)
 *           400 bad videoId · 405 wrong method · 502 no client resolved
 *           (body: { error, attempts } — the attempts array is the
 *           diagnostics the player log and bug reports need).
 *
 * No dependencies: Node's global fetch only. No state is written to
 * disk; the visitorData caches live in module scope (warm invocations
 * reuse them, cold ones re-fetch — a few hundred ms, once per 30 min).
 */

// ── Spotless identities (crates/innertube/clients.json, verbatim) ─────────

interface InnertubeClient {
  key: string;
  clientName: string;
  clientVersion: string;
  /** Numeric id → `X-YouTube-Client-Name`. */
  clientId: string;
  userAgent: string;
  /** Extra `context.client` fields. */
  extra: Record<string, string>;
  /** Absent in clients.json means false (VISIONOS, TVHTML5_SIMPLY). */
  loginSupported: boolean;
}

const CLIENTS: InnertubeClient[] = [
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
    loginSupported: false,
  },
  {
    key: 'TVHTML5_SIMPLY',
    clientName: 'TVHTML5_SIMPLY',
    clientVersion: '1.0',
    clientId: '75',
    userAgent:
      'Mozilla/5.0 (ChromiumStylePlatform) Cobalt/25.lts.30.1034943-gold (unlike Gecko), Unknown_TV_Unknown_0/Unknown (Unknown, Unknown)',
    extra: {},
    loginSupported: false,
  },
  {
    key: 'WEB_REMIX',
    clientName: 'WEB_REMIX',
    clientVersion: '1.20260213.01.00',
    clientId: '67',
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0',
    extra: {},
    loginSupported: true,
  },
];

const SW_JS_DATA_URL = 'https://music.youtube.com/sw.js_data';
const PLAYER_URL = 'https://music.youtube.com/youtubei/v1/player?prettyPrint=false';
const ORIGIN = 'https://music.youtube.com';
const REFERER = 'https://music.youtube.com/';
const WEB_UA = CLIENTS[2]!.userAgent;

/** visitorData lifetime, matching the server tier (30 minutes). */
const VISITOR_DATA_TTL_MS = 30 * 60 * 1000;
/** Per-request timeout for the sw.js_data fetch. */
const WEB_CONFIG_TIMEOUT_MS = 2500;
/** Per-attempt timeout for a /player POST. */
const PLAYER_TIMEOUT_MS = 2000;
/** Attempts per client on transient failures (Spotless retries 3×; 2 here bounds dead latency). */
const MAX_ATTEMPTS_PER_CLIENT = 2;
/** Backoff between retries, ~500ms (Spotless's 500ms × 2). */
const RETRY_BACKOFF_MS = 500;
/** Soft deadline for the whole resolve — degrade fast, never stall the tap. */
const RESOLVE_DEADLINE_MS = 3500;
/** After an all-clients bot-check, answer instantly for this long. */
const BOT_LATCH_MS = 120 * 1000;

// ── request/response types (no @vercel/node dependency) ───────────────────

interface ProxyRequest {
  method?: string;
  query?: Record<string, string | string[] | undefined>;
  body?: unknown;
}

interface ProxyResponse {
  status(code: number): ProxyResponse;
  json(body: unknown): void;
  setHeader(name: string, value: string): void;
}

// ── visitorData (sw.js_data) ─────────────────────────────────────────────

interface CachedVisitorData {
  value: string;
  fetchedAt: number;
}

let sessionVisitor: CachedVisitorData | null = null;
let anonVisitor: CachedVisitorData | null = null;
/** Live WEB_REMIX version from sw.js_data, over the bundled one. */
let liveWebRemixVersion: string | null = null;

/** `1.20261110.04.00`: four dot-separated numbers, the second a date. */
function isVersionLike(value: string): boolean {
  const parts = value.split('.');
  return (
    parts.length === 4 &&
    parts.every((p) => p.length > 0 && p.length <= 8 && /^\d+$/.test(p)) &&
    parts[1]!.length === 8
  );
}

/**
 * Parse sw.js_data: strip the `)]}'` guard, take the `[0][2]` string
 * starting Cgt/Cgs as visitorData (Spotless `parse_visitor_data`), and
 * the first version-shaped `1.YYYYMMDD.NN.NN` string as the live
 * WEB_REMIX version (Spotless `parse_web_remix_version`).
 */
function parseWebConfig(text: string): { visitorData: string; webRemixVersion: string | null } {
  const jsonStart = text.indexOf('[');
  if (jsonStart === -1) throw new Error('sw.js_data: no JSON array found');
  const value: unknown = JSON.parse(text.slice(jsonStart));
  const bucket = (value as unknown[] | null)?.[0] as unknown[] | null;
  const strings = Array.isArray(bucket?.[2]) ? (bucket[2] as unknown[]) : [];
  const visitorData = strings.find(
    (s): s is string =>
      typeof s === 'string' && (s.startsWith('Cgt') || s.startsWith('Cgs')),
  );
  if (!visitorData) throw new Error('sw.js_data: no visitorData in [0][2]');
  let webRemixVersion: string | null = null;
  const walk = (node: unknown): void => {
    if (webRemixVersion !== null) return;
    if (typeof node === 'string') {
      if (node.startsWith('1.') && isVersionLike(node)) webRemixVersion = node;
      return;
    }
    if (Array.isArray(node)) node.forEach(walk);
  };
  walk(value);
  return { visitorData, webRemixVersion };
}

let webConfigInFlight: Promise<{ visitorData: string; webRemixVersion: string | null }> | null =
  null;

function fetchWebConfig(): Promise<{ visitorData: string; webRemixVersion: string | null }> {
  // The parallel client walk asks for the anon + session tokens at
  // once; share one sw.js_data round trip between them.
  webConfigInFlight ??= fetchWebConfigOnce().finally(() => {
    webConfigInFlight = null;
  });
  return webConfigInFlight;
}

async function fetchWebConfigOnce(): Promise<{ visitorData: string; webRemixVersion: string | null }> {
  const response = await fetch(SW_JS_DATA_URL, {
    headers: {
      'User-Agent': WEB_UA,
      Accept: 'text/html,application/json',
      // The EU consent choice ("reject all"), as yt-dlp sends it.
      Cookie: 'SOCS=CAI',
    },
    signal: AbortSignal.timeout(WEB_CONFIG_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`sw.js_data fetch failed: HTTP ${response.status}`);
  }
  return parseWebConfig(await response.text());
}

/**
 * Cached visitorData — the session one for loginSupported clients, the
 * SEPARATE anonymous one for loginSupported:false clients (Spotless's
 * `visitor_for`: anon wins for those clients when set). Each cache is
 * fetched independently, so a refresh of one never disturbs the other.
 */
async function getVisitorData(anon: boolean, forceRefresh = false): Promise<string> {
  const cached = anon ? anonVisitor : sessionVisitor;
  if (!forceRefresh && cached && Date.now() - cached.fetchedAt < VISITOR_DATA_TTL_MS) {
    return cached.value;
  }
  const fresh = await fetchWebConfig();
  if (fresh.webRemixVersion) liveWebRemixVersion = fresh.webRemixVersion;
  const entry = { value: fresh.visitorData, fetchedAt: Date.now() };
  if (anon) anonVisitor = entry;
  else sessionVisitor = entry;
  return entry.value;
}

/** The version actually sent for a client (live over bundled). */
function clientVersion(client: InnertubeClient): string {
  if (client.clientName === 'WEB_REMIX' && liveWebRemixVersion) {
    return liveWebRemixVersion;
  }
  return client.clientVersion;
}

// ── /player ───────────────────────────────────────────────────────────────

export interface ProxyAttempt {
  client: string;
  contentType: 'application/json';
  httpStatus: number | null;
  /** `playabilityStatus.status` when the call answered, else null. */
  status: string | null;
  /** `playabilityStatus.reason`, or the transport error that killed it. */
  reason: string | null;
  /** Milliseconds the attempt took. */
  ms: number;
}

interface PlayerAttemptOutcome {
  json: Record<string, unknown> | null;
  httpStatus: number | null;
  /** True when the answer was the HTML bot wall (403 + text/html). */
  botWall: boolean;
  error: unknown;
}

/** One /player POST for one client (single attempt, no retry). */
async function playerAttemptOnce(
  client: InnertubeClient,
  videoId: string,
  visitorData: string,
): Promise<PlayerAttemptOutcome> {
  const body = JSON.stringify({
    context: {
      client: {
        clientName: client.clientName,
        clientVersion: clientVersion(client),
        hl: 'en',
        gl: 'US',
        visitorData,
        ...client.extra,
      },
    },
    videoId,
  });
  try {
    const response = await fetch(PLAYER_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Goog-Api-Format-Version': '1',
        'X-YouTube-Client-Name': client.clientId,
        'X-YouTube-Client-Version': clientVersion(client),
        'X-Origin': ORIGIN,
        Referer: REFERER,
        'User-Agent': client.userAgent,
        'Accept-Language': 'en-US,en;q=0.9',
        'X-Goog-Visitor-Id': visitorData,
      },
      body,
      signal: AbortSignal.timeout(PLAYER_TIMEOUT_MS),
    });
    const contentType = response.headers.get('content-type') ?? '';
    const botWall = response.status === 403 && contentType.startsWith('text/html');
    const json = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    return { json, httpStatus: response.status, botWall, error: null };
  } catch (error) {
    return { json: null, httpStatus: null, botWall: false, error };
  }
}

function isTransient(outcome: PlayerAttemptOutcome): boolean {
  if (outcome.error !== null) return true; // network error / timeout
  if (outcome.httpStatus === null) return true;
  if (outcome.botWall) return true;
  return (
    outcome.httpStatus === 429 ||
    (outcome.httpStatus >= 500 && outcome.httpStatus <= 599)
  );
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One client, with retries on transient failures (2 attempts, ~500ms
 * backoff — Spotless's `post_inner` shape). A 200 (even UNPLAYABLE) is
 * final: the answer is about the video, not the transport.
 */
async function playerAttempt(
  client: InnertubeClient,
  videoId: string,
  visitorData: string,
  deadlineAt: number,
): Promise<{ attempt: ProxyAttempt; json: Record<string, unknown> | null }> {
  let lastOutcome: PlayerAttemptOutcome | null = null;
  let lastMs = 0;
  for (let n = 1; n <= MAX_ATTEMPTS_PER_CLIENT; n += 1) {
    if (n > 1 && Date.now() >= deadlineAt) break;
    const startedAt = Date.now();
    const outcome = await playerAttemptOnce(client, videoId, visitorData);
    lastOutcome = outcome;
    lastMs = Date.now() - startedAt;
    if (!isTransient(outcome)) break;
    if (n < MAX_ATTEMPTS_PER_CLIENT && Date.now() + RETRY_BACKOFF_MS < deadlineAt) {
      await sleep(RETRY_BACKOFF_MS);
    }
  }
  const outcome = lastOutcome!;
  let status: string | null = null;
  let reason: string | null = null;
  if (outcome.json) {
    const playability = outcome.json.playabilityStatus as
      | { status?: unknown; reason?: unknown }
      | undefined;
    status = typeof playability?.status === 'string' ? playability.status : null;
    reason =
      typeof playability?.reason === 'string' ? playability.reason : status;
  } else if (outcome.botWall) {
    reason = 'bot wall (HTTP 403, text/html)';
  } else if (outcome.error !== null) {
    reason = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
  } else if (outcome.httpStatus !== null) {
    reason = `HTTP ${outcome.httpStatus}`;
  }
  return {
    attempt: {
      client: client.key,
      contentType: 'application/json',
      httpStatus: outcome.httpStatus,
      status,
      reason,
      ms: lastMs,
    },
    json: outcome.json,
  };
}

// ── format picking (server tier's `_pick_innertube_audio`, verbatim) ─────

interface PlayerFormat {
  itag?: unknown;
  mimeType?: unknown;
  url?: unknown;
  bitrate?: unknown;
  width?: unknown;
  height?: unknown;
  signatureCipher?: unknown;
  cipher?: unknown;
}

function pickDirectAudioFormat(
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
      // audio/mp4 (AAC) only: opus/webm is unplayable in iOS Safari.
      format.mimeType.startsWith('audio/mp4') &&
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

// ── video format picking (Phase 5: music videos) ─────────────────────────

/**
 * Best direct VIDEO URL in a `/player` response, or null — the video
 * twin of `pickDirectAudioFormat`, same rule as the web client's
 * `pickDirectVideoFormat` (`frontend/src/player/musicVideo.ts`, kept in
 * sync by hand: a Vercel function cannot import from `frontend/src`).
 * Only mp4 (`avc1`) video-only formats with a plain `url` count:
 * the clients that answer without a PoToken return NO progressive
 * formats at all (measured 2026-12-06 — VISIONOS answers for
 * q4Rz_DnoA-M, JGwWNGJdvx8, RYUsdVmMxxc carry adaptive video-only +
 * audio-only only), VP9/WebM is excluded (Safari / AVPlayer cannot
 * decode it reliably), and ciphered formats are excluded like the
 * audio pick. itag 136 (720p) wins; otherwise the tallest format at
 * or under 720p; otherwise the smallest mp4 video format there is.
 */
function pickDirectVideoFormat(
  streamingData: unknown,
): { url: string; itag: number; width: number; height: number } | null {
  if (!streamingData || typeof streamingData !== 'object') return null;
  const data = streamingData as { adaptiveFormats?: unknown; formats?: unknown };
  const formats = [
    ...(Array.isArray(data.adaptiveFormats) ? data.adaptiveFormats : []),
    ...(Array.isArray(data.formats) ? data.formats : []),
  ] as PlayerFormat[];
  const video = formats.filter(
    (format) =>
      typeof format.mimeType === 'string' &&
      format.mimeType.startsWith('video/mp4') &&
      typeof format.url === 'string' &&
      format.url.length > 0 &&
      typeof format.signatureCipher !== 'string' &&
      typeof format.cipher !== 'string',
  );
  if (!video.length) return null;
  const asNumber = (value: unknown): number => {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string') {
      const parsed = Number.parseInt(value, 10);
      return Number.isFinite(parsed) ? parsed : 0;
    }
    return 0;
  };
  const toPicked = (format: (typeof video)[number]) => ({
    url: format.url as string,
    itag: asNumber(format.itag),
    width: asNumber(format.width),
    height: asNumber(format.height),
  });
  for (const format of video) {
    if (format.itag === 136 && typeof format.url === 'string') return toPicked(format);
  }
  const withHeight = video
    .map(toPicked)
    .filter((picked) => picked.height > 0)
    .sort((a, b) => a.height - b.height);
  if (withHeight.length) {
    const atOrUnder = withHeight.filter((picked) => picked.height <= 720);
    return atOrUnder[atOrUnder.length - 1] ?? withHeight[0] ?? null;
  }
  const first = video[0];
  return first ? toPicked(first) : null;
}

/**
 * Whether a `/player` OK answer carries a playable video: not a live
 * stream (a live picture cannot be seeked onto the audio clock) and a
 * video format picked. This is the honest "has a music video" signal
 * the web player shows — a track whose /player answer has no video
 * format gets no Watch button at all.
 */
function hasVideoInResponse(json: Record<string, unknown>): boolean {
  const playability = json.playabilityStatus as { status?: unknown } | undefined;
  if (playability?.status !== 'OK') return false;
  const details = json.videoDetails as { isLiveContent?: unknown } | undefined;
  if (details?.isLiveContent === true) return false;
  return pickDirectVideoFormat(json.streamingData) !== null;
}

// ── resolve ───────────────────────────────────────────────────────────────

interface ResolveResult {
  url: string;
  itag: number;
  client: string;
  expiresInSeconds: string | null;
  attempts: ProxyAttempt[];
  visitorDataRefreshed: boolean;
  /**
   * Phase 5 — the track's music video, resolved from the SAME /player
   * answer as the audio (no extra round trip): the direct mp4 video
   * URL, or null when the answer carried no playable video format.
   * `hasVideo` is false only when a /player OK answer had no video
   * format — the honest "this song has no music video" signal; null
   * never occurs here (a resolve only returns after an OK answer).
   */
  videoUrl: string | null;
  videoItag: number | null;
  hasVideo: boolean;
}

function isBotCheck(attempt: ProxyAttempt): boolean {
  if (attempt.reason?.includes('Sign in to confirm')) return true;
  if (attempt.reason === 'bot wall (HTTP 403, text/html)') return true;
  return false;
}

/** Module-scope bot-check latch (warm invocations only). */
let botLatchedUntil = 0;

async function resolveDirectStreamUrl(videoId: string): Promise<ResolveResult> {
  const startedAt = Date.now();
  const deadlineAt = startedAt + RESOLVE_DEADLINE_MS;
  const attempts: ProxyAttempt[] = [];
  let visitorDataRefreshed = false;

  if (Date.now() < botLatchedUntil) {
    const retryAfterSeconds = Math.ceil((botLatchedUntil - Date.now()) / 1000);
    throw Object.assign(
      new Error(
        "InnerTube bot-checked this deployment's IP (latched); falling through immediately",
      ),
      {
        attempts: [
          {
            client: 'latch',
            contentType: 'application/json' as const,
            httpStatus: null,
            status: 'LOGIN_REQUIRED',
            reason: "Sign in to confirm you're not a bot (latched)",
            ms: 0,
          },
        ],
        botChecked: true,
        retryAfterSeconds,
      },
    );
  }

  const tryClients = async (
    forceRefresh: boolean,
  ): Promise<{ result: ResolveResult | null; walk: ProxyAttempt[] }> => {
    // Race the clients in parallel — the bot-check answer is ~60–100ms
    // per client, so a sequential walk only multiplies dead latency.
    // The winner is still picked in registry order (VISIONOS first).
    const settled = await Promise.all(
      CLIENTS.map(async (client) => {
        if (Date.now() >= deadlineAt) return null;
        const visitorData = await getVisitorData(!client.loginSupported, forceRefresh).catch(
          () => null,
        );
        if (visitorData === null) {
          return {
            client,
            attempt: {
              client: client.key,
              contentType: 'application/json' as const,
              httpStatus: null,
              status: null,
              reason: 'no visitorData (sw.js_data fetch failed)',
              ms: 0,
            },
            json: null,
          };
        }
        const { attempt, json } = await playerAttempt(client, videoId, visitorData, deadlineAt);
        return { client, attempt, json };
      }),
    );
    const walk: ProxyAttempt[] = [];
    for (const entry of settled) {
      if (!entry) continue;
      walk.push(entry.attempt);
      attempts.push(entry.attempt);
    }
    for (const entry of settled) {
      if (!entry || entry.attempt.status !== 'OK' || !entry.json) continue;
      const picked = pickDirectAudioFormat(entry.json.streamingData);
      if (!picked) continue;
      const streamingData = entry.json.streamingData as
        | { expiresInSeconds?: unknown }
        | undefined;
      const video = pickDirectVideoFormat(entry.json.streamingData);
      return {
        walk,
        result: {
          url: picked.url,
          itag: picked.itag,
          client: entry.client.key,
          expiresInSeconds:
            typeof streamingData?.expiresInSeconds === 'string'
              ? streamingData.expiresInSeconds
              : null,
          attempts: [...attempts],
          visitorDataRefreshed,
          videoUrl: video?.url ?? null,
          videoItag: video?.itag ?? null,
          hasVideo: hasVideoInResponse(entry.json),
        },
      };
    }
    return { result: null, walk };
  };

  const first = await tryClients(false);
  if (first.result) return first.result;
  let lastWalk = first.walk;
  // Every client bot-checked: the visitorData may be stale — refresh
  // both tokens once and retry (Spotless refreshes the anon token on
  // exactly this signal).
  if (attempts.some(isBotCheck) && Date.now() < deadlineAt) {
    visitorDataRefreshed = true;
    const second = await tryClients(true);
    if (second.result) return second.result;
    lastWalk = second.walk;
  }
  // All clients bot-checked even after a visitor refresh: this is the
  // deployment IP, not the video. Latch it so the next plays degrade
  // instantly instead of re-asking YouTube the same question.
  const botChecked =
    lastWalk.length === CLIENTS.length && lastWalk.every(isBotCheck);
  if (botChecked) botLatchedUntil = Date.now() + BOT_LATCH_MS;
  const lastReason = attempts[attempts.length - 1]?.reason ?? 'no client resolved';
  throw Object.assign(new Error(`InnerTube could not resolve a stream URL: ${lastReason}`), {
    attempts,
    botChecked,
    ...(botChecked ? { retryAfterSeconds: BOT_LATCH_MS / 1000 } : {}),
  });
}

// ── handler ───────────────────────────────────────────────────────────────

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;

function readVideoId(req: ProxyRequest): string | null {
  if (req.method === 'POST' && req.body && typeof req.body === 'object') {
    const videoId = (req.body as Record<string, unknown>).videoId;
    if (typeof videoId === 'string' && VIDEO_ID_RE.test(videoId)) return videoId;
    return null;
  }
  if (req.method === 'GET') {
    const raw = req.query?.videoId;
    const videoId = Array.isArray(raw) ? raw[0] : raw;
    if (typeof videoId === 'string' && VIDEO_ID_RE.test(videoId)) return videoId;
    return null;
  }
  return null;
}

export default async function handler(req: ProxyRequest, res: ProxyResponse): Promise<void> {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.status(405).json({ error: 'method not allowed (GET or POST)' });
    return;
  }
  const videoId = readVideoId(req);
  if (!videoId) {
    res.status(400).json({ error: 'missing or invalid videoId' });
    return;
  }
  try {
    const result = await resolveDirectStreamUrl(videoId);
    res.status(200).json(result);
  } catch (error) {
    const attempts =
      (error as { attempts?: ProxyAttempt[] }).attempts ?? [];
    const botChecked = (error as { botChecked?: boolean }).botChecked === true;
    const retryAfterSeconds = (error as { retryAfterSeconds?: number }).retryAfterSeconds;
    if (botChecked && retryAfterSeconds) {
      res.setHeader('Retry-After', String(retryAfterSeconds));
    }
    res.status(502).json({
      error: error instanceof Error ? error.message : 'InnerTube resolve failed',
      attempts,
      botChecked,
      ...(retryAfterSeconds ? { retryAfterSeconds } : {}),
    });
  }
}
