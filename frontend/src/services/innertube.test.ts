/**
 * Tests for the same-origin InnerTube proxy client (`innertube.ts`):
 * format picking, the client registry, the player-body shape, and the
 * proxy resolve (one POST to the app's own origin — the browser never
 * touches music.youtube.com). Every fetch is mocked — the live network
 * is never touched here; the real-browser check is
 * `public/innertube-probe.html`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildPlayerBody,
  getCachedDirectUrl,
  getLastInnertubeAttempts,
  INNERTUBE_PROXY_URL,
  INNERTUBE_STREAM_CLIENTS,
  isDirectUnavailable,
  pickDirectAudioFormat,
  resetInnertubeState,
  resolveDirectStreamUrl,
  resolveDirectVideoUrl,
  type InnertubeDeps,
} from './innertube';

type MockResponse = {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  text: () => Promise<string>;
};

function mockResponse(
  body: unknown,
  opts: { ok?: boolean; status?: number; asText?: boolean } = {},
): MockResponse {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: opts.ok ?? true,
    status: opts.status ?? 200,
    json: async () => {
      if (opts.asText) throw new Error('not json');
      return typeof body === 'string' ? JSON.parse(body) : body;
    },
    text: async () => text,
  };
}

/** A fetch mock driven by a handler; every call is recorded. */
function createMockFetch(
  handler: (url: string, init?: RequestInit) => MockResponse | Error | Promise<MockResponse>,
) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const result = await handler(url, init);
    if (result instanceof Error) throw result;
    return result as unknown as Response;
  });
  return { fetchMock, calls };
}

/** A proxy 200 body for a VISIONOS resolve (itag 140). */
function proxySuccess(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    url: 'https://googlevideo.example/m4a140',
    itag: 140,
    client: 'VISIONOS',
    expiresInSeconds: '21540',
    attempts: [
      {
        client: 'VISIONOS',
        contentType: 'application/json',
        httpStatus: 200,
        status: 'OK',
        reason: 'OK',
        ms: 420,
      },
    ],
    visitorDataRefreshed: false,
    ...overrides,
  };
}

/** A proxy 502 body: every client bot-checked. */
function proxyFailure(): Record<string, unknown> {
  return {
    error: "InnerTube could not resolve a stream URL: Sign in to confirm you're not a bot",
    attempts: [
      {
        client: 'VISIONOS',
        contentType: 'application/json',
        httpStatus: 200,
        status: 'UNPLAYABLE',
        reason: "Sign in to confirm you're not a bot",
        ms: 380,
      },
      {
        client: 'TVHTML5_SIMPLY',
        contentType: 'application/json',
        httpStatus: 200,
        status: 'UNPLAYABLE',
        reason: "Sign in to confirm you're not a bot",
        ms: 410,
      },
      {
        client: 'WEB_REMIX',
        contentType: 'application/json',
        httpStatus: 200,
        status: 'UNPLAYABLE',
        reason: "Sign in to confirm you're not a bot",
        ms: 390,
      },
    ],
  };
}

function depsFor(fetchMock: unknown): InnertubeDeps {
  return { fetchImpl: fetchMock as typeof fetch };
}

beforeEach(() => {
  resetInnertubeState();
});

describe('pickDirectAudioFormat', () => {
  it('prefers itag 140 over a higher-bitrate opus format', () => {
    const data = {
      adaptiveFormats: [
        {
          itag: 251,
          mimeType: 'audio/webm; codecs="opus"',
          url: 'https://googlevideo.example/opus251',
          bitrate: 160000,
        },
        {
          itag: 140,
          mimeType: 'audio/mp4; codecs="mp4a.40.2"',
          url: 'https://googlevideo.example/m4a140',
          bitrate: 128000,
        },
      ],
    };
    expect(pickDirectAudioFormat(data)).toEqual({
      url: 'https://googlevideo.example/m4a140',
      itag: 140,
    });
  });

  it('takes the highest-bitrate direct audio format when there is no itag 140', () => {
    const data = {
      adaptiveFormats: [
        { itag: 249, mimeType: 'audio/webm', url: 'https://x/249', bitrate: 50000 },
        { itag: 251, mimeType: 'audio/webm', url: 'https://x/251', bitrate: 160000 },
      ],
    };
    expect(pickDirectAudioFormat(data)).toEqual({ url: 'https://x/251', itag: 251 });
  });

  it('ignores ciphered-only formats (signatureCipher, no plain url)', () => {
    const data = {
      adaptiveFormats: [
        {
          itag: 140,
          mimeType: 'audio/mp4',
          signatureCipher: 's=abc&url=https://x/ciphered',
          bitrate: 128000,
        },
      ],
    };
    expect(pickDirectAudioFormat(data)).toBeNull();
  });

  it('ignores video formats and falls back to progressive `formats`', () => {
    const data = {
      adaptiveFormats: [{ itag: 137, mimeType: 'video/mp4', url: 'https://x/v', bitrate: 8000000 }],
      formats: [{ itag: 18, mimeType: 'video/mp4', url: 'https://x/18', bitrate: 500000 }],
    };
    expect(pickDirectAudioFormat(data)).toBeNull();
    const audioProgressive = {
      formats: [{ itag: 140, mimeType: 'audio/mp4', url: 'https://x/a140', bitrate: 128000 }],
    };
    expect(pickDirectAudioFormat(audioProgressive)).toEqual({
      url: 'https://x/a140',
      itag: 140,
    });
  });

  it('returns null for missing / empty streaming data', () => {
    expect(pickDirectAudioFormat(null)).toBeNull();
    expect(pickDirectAudioFormat({})).toBeNull();
    expect(pickDirectAudioFormat({ adaptiveFormats: [] })).toBeNull();
  });
});

describe('buildPlayerBody', () => {
  it('carries the client identity, locale and visitorData', () => {
    const body = buildPlayerBody(INNERTUBE_STREAM_CLIENTS[0]!, 'abc123', 'CgtABC123');
    expect(body).toEqual({
      context: {
        client: {
          clientName: 'VISIONOS',
          clientVersion: '0.1',
          hl: 'en',
          gl: 'US',
          visitorData: 'CgtABC123',
          osName: 'visionOS',
          osVersion: '1.3.21O771',
          deviceMake: 'Apple',
          deviceModel: 'RealityDevice14,1',
        },
      },
      videoId: 'abc123',
    });
  });

  it('omits visitorData when there is none', () => {
    const body = buildPlayerBody(INNERTUBE_STREAM_CLIENTS[1]!, 'abc123', null);
    const client = (body.context as { client: Record<string, unknown> }).client;
    expect(client).not.toHaveProperty('visitorData');
    expect(client.clientName).toBe('TVHTML5_SIMPLY');
  });
});

describe('client registry', () => {
  it('ships VISIONOS → TVHTML5_SIMPLY → WEB_REMIX, with the exact Spotless identities', () => {
    expect(INNERTUBE_STREAM_CLIENTS.map((c) => c.key)).toEqual([
      'VISIONOS',
      'TVHTML5_SIMPLY',
      'WEB_REMIX',
    ]);
    const visionos = INNERTUBE_STREAM_CLIENTS[0]!;
    expect(visionos.clientId).toBe('101');
    expect(visionos.clientVersion).toBe('0.1');
    expect(visionos.userAgent).toContain('Version/18.0 Safari');
    expect(INNERTUBE_STREAM_CLIENTS[1]!.clientId).toBe('75');
    expect(INNERTUBE_STREAM_CLIENTS[2]!.clientId).toBe('67');
    expect(INNERTUBE_STREAM_CLIENTS[2]!.clientVersion).toBe('1.20260213.01.00');
  });

  it('points at the same-origin proxy, never at music.youtube.com', () => {
    expect(INNERTUBE_PROXY_URL).toBe('/api/innertube/player');
    expect(INNERTUBE_PROXY_URL).not.toContain('youtube.com');
  });
});

describe('resolveDirectStreamUrl (proxy)', () => {
  it('resolves with one POST to the same-origin proxy', async () => {
    const { fetchMock, calls } = createMockFetch(() => mockResponse(proxySuccess()));
    const result = await resolveDirectStreamUrl('RYUsdVmMxxc', depsFor(fetchMock));
    expect(result).not.toBeNull();
    expect(result!.url).toBe('https://googlevideo.example/m4a140');
    expect(result!.itag).toBe(140);
    expect(result!.client).toBe('VISIONOS');
    expect(result!.attempts).toHaveLength(1);
    expect(result!.attempts[0]!.status).toBe('OK');
    // Exactly one call, to the proxy — no direct YouTube call anywhere.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('/api/innertube/player');
    expect(calls[0]!.init?.method).toBe('POST');
    expect(JSON.parse(String(calls[0]!.init?.body ?? '{}'))).toEqual({
      videoId: 'RYUsdVmMxxc',
    });
    expect(calls.every((c) => !c.url.includes('youtube.com'))).toBe(true);
    // The URL is cached for the player's synchronous prime.
    expect(getCachedDirectUrl('RYUsdVmMxxc')?.url).toBe('https://googlevideo.example/m4a140');
    // The proxy's per-client attempts surface in the diagnostics.
    expect(getLastInnertubeAttempts()).toHaveLength(1);
    expect(getLastInnertubeAttempts()[0]!.client).toBe('VISIONOS');
  });

  it('returns null on a proxy 502 and surfaces the proxy attempts — without latching', async () => {
    const { fetchMock } = createMockFetch(() =>
      mockResponse(proxyFailure(), { ok: false, status: 502 }),
    );
    const result = await resolveDirectStreamUrl('abc123', depsFor(fetchMock));
    expect(result).toBeNull();
    expect(isDirectUnavailable()).toBe(false);
    const attempts = getLastInnertubeAttempts();
    expect(attempts).toHaveLength(3);
    expect(attempts.map((a) => a.client)).toEqual([
      'VISIONOS',
      'TVHTML5_SIMPLY',
      'WEB_REMIX',
    ]);
    expect(attempts[0]!.reason).toContain("Sign in to confirm");
  });

  it('returns null on a proxy 400 (bad videoId) without latching', async () => {
    const { fetchMock } = createMockFetch(() =>
      mockResponse({ error: 'missing or invalid videoId' }, { ok: false, status: 400 }),
    );
    expect(await resolveDirectStreamUrl('abc123', depsFor(fetchMock))).toBeNull();
    expect(isDirectUnavailable()).toBe(false);
  });

  it('latches "direct unavailable" when the proxy itself is unreachable (transport error)', async () => {
    const { fetchMock, calls } = createMockFetch(() => new TypeError('Failed to fetch'));
    const deps = depsFor(fetchMock);
    expect(await resolveDirectStreamUrl('abc123', deps)).toBeNull();
    expect(isDirectUnavailable()).toBe(true);
    const callsAfterFirst = calls.length;
    // A latched resolve performs no network at all.
    expect(await resolveDirectStreamUrl('other456', deps)).toBeNull();
    expect(calls).toHaveLength(callsAfterFirst);
  });

  it('does NOT latch on a proxy timeout (AbortError) — the proxy may just be slow once', async () => {
    const { fetchMock } = createMockFetch(() => {
      const error = new Error('The operation timed out.');
      error.name = 'AbortError';
      return error;
    });
    expect(await resolveDirectStreamUrl('abc123', depsFor(fetchMock))).toBeNull();
    expect(isDirectUnavailable()).toBe(false);
  });

  it('returns the cached URL without any network on a repeat resolve', async () => {
    const { fetchMock, calls } = createMockFetch(() => mockResponse(proxySuccess()));
    const deps = depsFor(fetchMock);
    const first = await resolveDirectStreamUrl('abc123', deps);
    expect(first).not.toBeNull();
    const callsAfterFirst = calls.length;
    const second = await resolveDirectStreamUrl('abc123', deps);
    expect(second?.url).toBe(first!.url);
    expect(calls).toHaveLength(callsAfterFirst);
  });

  it('throws only for a caller bug (empty videoId), never for a failed resolve', async () => {
    const { fetchMock } = createMockFetch(() => new TypeError('Failed to fetch'));
    await expect(resolveDirectStreamUrl('', depsFor(fetchMock))).rejects.toThrow('empty videoId');
  });

  it('carries the Phase 5 video fields through and caches them', async () => {
    const { fetchMock } = createMockFetch(() =>
      mockResponse(
        proxySuccess({
          videoUrl: 'https://googlevideo.example/video136',
          videoItag: 136,
          hasVideo: true,
        }),
      ),
    );
    const result = await resolveDirectStreamUrl('RYUsdVmMxxc', depsFor(fetchMock));
    expect(result!.videoUrl).toBe('https://googlevideo.example/video136');
    expect(result!.videoItag).toBe(136);
    expect(result!.hasVideo).toBe(true);
    // The cached entry carries the video fields too (the player's
    // synchronous prime reads them without a second resolve).
    const cached = getCachedDirectUrl('RYUsdVmMxxc');
    expect(cached?.videoUrl).toBe('https://googlevideo.example/video136');
    expect(cached?.videoItag).toBe(136);
    expect(cached?.hasVideo).toBe(true);
  });

  it('parses hasVideo false (a /player OK answer with no video format)', async () => {
    const { fetchMock } = createMockFetch(() =>
      mockResponse(proxySuccess({ videoUrl: null, videoItag: null, hasVideo: false })),
    );
    const result = await resolveDirectStreamUrl('abc123', depsFor(fetchMock));
    expect(result!.videoUrl).toBeNull();
    expect(result!.videoItag).toBeNull();
    expect(result!.hasVideo).toBe(false);
  });

  it('treats missing video fields as unknown, not absent', async () => {
    const { fetchMock } = createMockFetch(() => mockResponse(proxySuccess()));
    const result = await resolveDirectStreamUrl('abc123', depsFor(fetchMock));
    expect(result!.videoUrl).toBeNull();
    expect(result!.videoItag).toBeNull();
    expect(result!.hasVideo).toBeNull();
  });
});

describe('resolveDirectVideoUrl (Phase 5)', () => {
  it('returns the video URL + hasVideo from the same proxy resolve', async () => {
    const { fetchMock, calls } = createMockFetch(() =>
      mockResponse(
        proxySuccess({
          videoUrl: 'https://googlevideo.example/video136',
          videoItag: 136,
          hasVideo: true,
        }),
      ),
    );
    const video = await resolveDirectVideoUrl('RYUsdVmMxxc', depsFor(fetchMock));
    expect(video).toEqual({
      videoUrl: 'https://googlevideo.example/video136',
      videoItag: 136,
      hasVideo: true,
    });
    // One POST total — the video rides the audio resolve, never a second call.
    expect(calls).toHaveLength(1);
  });

  it('returns hasVideo false when the proxy says the track has no video', async () => {
    const { fetchMock } = createMockFetch(() =>
      mockResponse(proxySuccess({ videoUrl: null, videoItag: null, hasVideo: false })),
    );
    expect(await resolveDirectVideoUrl('abc123', depsFor(fetchMock))).toEqual({
      videoUrl: null,
      videoItag: null,
      hasVideo: false,
    });
  });

  it('returns all-null when the proxy never answers (unknown, not absent)', async () => {
    const { fetchMock } = createMockFetch(() =>
      mockResponse(proxyFailure(), { ok: false, status: 502 }),
    );
    expect(await resolveDirectVideoUrl('abc123', depsFor(fetchMock))).toEqual({
      videoUrl: null,
      videoItag: null,
      hasVideo: null,
    });
  });
});
