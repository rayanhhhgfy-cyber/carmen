/**
 * Tests for the direct InnerTube client (`innertube.ts`): format picking,
 * client rotation, visitorData caching, the JSON → text/plain fallback,
 * and the session latch. Every fetch is mocked — the live network is
 * never touched here; the real-browser check is `public/innertube-probe.html`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildPlayerBody,
  createMemoryStorage,
  fetchVisitorData,
  getCachedDirectUrl,
  getLastInnertubeAttempts,
  getVisitorData,
  INNERTUBE_STREAM_CLIENTS,
  isDirectUnavailable,
  pickDirectAudioFormat,
  resetInnertubeState,
  resolveDirectStreamUrl,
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

function playerResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    playabilityStatus: { status: 'OK' },
    streamingData: {
      expiresInSeconds: '21540',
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
    },
    ...overrides,
  };
}

function depsFor(fetchMock: unknown): InnertubeDeps {
  return { fetchImpl: fetchMock as typeof fetch, storage: createMemoryStorage() };
}

beforeEach(() => {
  resetInnertubeState();
});

describe('pickDirectAudioFormat', () => {
  it('prefers itag 140 over a higher-bitrate opus format', () => {
    expect(pickDirectAudioFormat(playerResponse().streamingData)).toEqual({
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
});

describe('visitorData', () => {
  it('scrapes visitorData from the homepage and caches it for 30 minutes', async () => {
    const { fetchMock, calls } = createMockFetch(() =>
      mockResponse('<html>"visitorData":"CgtVISITOR123"</html>'),
    );
    const deps = depsFor(fetchMock);
    expect(await getVisitorData(false, deps)).toBe('CgtVISITOR123');
    expect(await getVisitorData(false, deps)).toBe('CgtVISITOR123');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://music.youtube.com/');
  });

  it('falls back to a WEB_REMIX search when the homepage carries no token', async () => {
    const { fetchMock, calls } = createMockFetch((url) => {
      if (url === 'https://music.youtube.com/') return mockResponse('<html>no token</html>');
      return mockResponse('{"responseContext":{"visitorData":"CgtSEARCH456"}}');
    });
    const deps = depsFor(fetchMock);
    expect(await fetchVisitorData(deps)).toBe('CgtSEARCH456');
    expect(calls).toHaveLength(2);
    expect(calls[1]!.url).toContain('/youtubei/v1/search');
  });

  it('returns null when neither the homepage nor the search answers', async () => {
    const { fetchMock } = createMockFetch(() => new TypeError('Failed to fetch'));
    expect(await fetchVisitorData(depsFor(fetchMock))).toBeNull();
  });

  it('force-refresh bypasses the cache', async () => {
    let n = 0;
    const { fetchMock, calls } = createMockFetch(() => {
      n += 1;
      return mockResponse(`<html>"visitorData":"CgtV${n}"</html>`);
    });
    const deps = depsFor(fetchMock);
    expect(await getVisitorData(false, deps)).toBe('CgtV1');
    expect(await getVisitorData(true, deps)).toBe('CgtV2');
    expect(calls).toHaveLength(2);
  });
});

describe('resolveDirectStreamUrl', () => {
  it('resolves via VISIONOS on the first client, preferring itag 140', async () => {
    const { fetchMock, calls } = createMockFetch((url) => {
      if (url === 'https://music.youtube.com/') {
        return mockResponse('<html>"visitorData":"CgtVD"</html>');
      }
      return mockResponse(playerResponse());
    });
    const result = await resolveDirectStreamUrl('RYUsdVmMxxc', depsFor(fetchMock));
    expect(result).not.toBeNull();
    expect(result!.url).toBe('https://googlevideo.example/m4a140');
    expect(result!.itag).toBe(140);
    expect(result!.client).toBe('VISIONOS');
    expect(result!.attempts).toHaveLength(1);
    expect(result!.attempts[0]!.status).toBe('OK');
    // The URL is cached for the player's synchronous prime.
    expect(getCachedDirectUrl('RYUsdVmMxxc')?.url).toBe('https://googlevideo.example/m4a140');
    // The JSON attempt carried the client headers (preflighted shape).
    const playerCall = calls.find((c) => c.url.includes('/player'));
    expect(playerCall!.init?.headers).toMatchObject({
      'Content-Type': 'application/json',
      'X-YouTube-Client-Name': '101',
    });
  });

  it('moves to the next client when one answers UNPLAYABLE (bot-check)', async () => {
    const { fetchMock } = createMockFetch((url, init) => {
      if (url === 'https://music.youtube.com/') {
        return mockResponse('<html>"visitorData":"CgtVD"</html>');
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { context: { client: { clientName: string } } };
      if (body.context.client.clientName === 'VISIONOS') {
        return mockResponse(
          playerResponse({
            playabilityStatus: {
              status: 'UNPLAYABLE',
              reason: "Sign in to confirm you're not a bot",
            },
            streamingData: undefined,
          }),
        );
      }
      return mockResponse(playerResponse());
    });
    const result = await resolveDirectStreamUrl('abc123', depsFor(fetchMock));
    expect(result?.client).toBe('TVHTML5_SIMPLY');
    expect(result?.url).toBe('https://googlevideo.example/m4a140');
    const attempts = getLastInnertubeAttempts();
    expect(attempts).toHaveLength(2);
    expect(attempts[0]!.client).toBe('VISIONOS');
    expect(attempts[0]!.status).toBe('UNPLAYABLE');
    expect(attempts[0]!.reason).toContain("Sign in to confirm");
    expect(attempts[1]!.client).toBe('TVHTML5_SIMPLY');
  });

  it('moves on when a client answers OK but has no direct audio format', async () => {
    const { fetchMock } = createMockFetch((url, init) => {
      if (url === 'https://music.youtube.com/') {
        return mockResponse('<html>"visitorData":"CgtVD"</html>');
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { context: { client: { clientName: string } } };
      if (body.context.client.clientName === 'VISIONOS') {
        return mockResponse(playerResponse({ streamingData: { adaptiveFormats: [] } }));
      }
      return mockResponse(playerResponse());
    });
    const result = await resolveDirectStreamUrl('abc123', depsFor(fetchMock));
    expect(result?.client).toBe('TVHTML5_SIMPLY');
  });

  it('refreshes visitorData once when every client fails, then gives up', async () => {
    let homepageGets = 0;
    const { fetchMock } = createMockFetch((url) => {
      if (url === 'https://music.youtube.com/') {
        homepageGets += 1;
        return mockResponse(`<html>"visitorData":"CgtVD${homepageGets}"</html>`);
      }
      return mockResponse(
        playerResponse({
          playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in' },
          streamingData: undefined,
        }),
      );
    });
    const result = await resolveDirectStreamUrl('abc123', depsFor(fetchMock));
    expect(result).toBeNull();
    expect(homepageGets).toBe(2);
    expect(getLastInnertubeAttempts()).toHaveLength(6);
  });

  it('retries a client as text/plain when the JSON attempt dies at the network layer', async () => {
    const { fetchMock, calls } = createMockFetch((url, init) => {
      if (url === 'https://music.youtube.com/') {
        return mockResponse('<html>"visitorData":"CgtVD"</html>');
      }
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (headers['Content-Type'] === 'application/json') {
        throw new TypeError('Failed to fetch');
      }
      return mockResponse(playerResponse());
    });
    const result = await resolveDirectStreamUrl('abc123', depsFor(fetchMock));
    expect(result?.client).toBe('VISIONOS');
    expect(result?.attempts[0]!.contentType).toBe('text/plain');
    const playerCalls = calls.filter((c) => c.url.includes('/player'));
    expect(playerCalls).toHaveLength(2);
    expect((playerCalls[1]!.init?.headers as Record<string, string>)['Content-Type']).toBe(
      'text/plain',
    );
    expect(playerCalls[1]!.init?.headers).not.toHaveProperty('X-YouTube-Client-Name');
  });

  it('latches "direct unavailable" when every attempt dies with a transport error', async () => {
    const { fetchMock, calls } = createMockFetch(() => new TypeError('Failed to fetch'));
    const deps = depsFor(fetchMock);
    expect(await resolveDirectStreamUrl('abc123', deps)).toBeNull();
    expect(isDirectUnavailable()).toBe(true);
    const callsAfterFirst = calls.length;
    // A latched resolve performs no network at all.
    expect(await resolveDirectStreamUrl('other456', deps)).toBeNull();
    expect(calls).toHaveLength(callsAfterFirst);
  });

  it('does NOT latch on per-video refusals (UNPLAYABLE is about the video)', async () => {
    const { fetchMock } = createMockFetch((url) => {
      if (url === 'https://music.youtube.com/') {
        return mockResponse('<html>"visitorData":"CgtVD"</html>');
      }
      return mockResponse(
        playerResponse({
          playabilityStatus: { status: 'UNPLAYABLE', reason: 'Video unavailable' },
          streamingData: undefined,
        }),
      );
    });
    expect(await resolveDirectStreamUrl('abc123', depsFor(fetchMock))).toBeNull();
    expect(isDirectUnavailable()).toBe(false);
  });

  it('returns the cached URL without any network on a repeat resolve', async () => {
    const { fetchMock, calls } = createMockFetch((url) => {
      if (url === 'https://music.youtube.com/') {
        return mockResponse('<html>"visitorData":"CgtVD"</html>');
      }
      return mockResponse(playerResponse());
    });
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
});
