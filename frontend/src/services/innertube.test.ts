/**
 * Tests for the same-origin InnerTube proxy client (`innertube.ts`):
 * format picking, the client registry, the player-body shape, and the
 * proxy resolve. PARKED 2026-12-06: the live verdict is that Vercel's
 * IPs are bot-checked for anonymous /player calls generally, so the
 * proxy is out of the web playback chain — `resolveDirectStreamUrl`
 * returns null without any network call and the player goes straight
 * to Render /stream. The pure helpers below still document the exact
 * shape the proxy (still deployed, still probed by
 * `public/innertube-probe.html`) mirrors, so re-enabling it later is
 * a deliberate change, not a rewrite. Every fetch is mocked — the live
 * network is never touched here.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildPlayerBody,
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

describe('resolveDirectStreamUrl (proxy — PARKED 2026-12-06)', () => {
  it('returns null without any network call while the proxy is parked', async () => {
    // Even a fetch that WOULD have resolved is never called: the
    // parked resolve must not add a dead hop before the /stream
    // fallback. Live verdict 2026-12-06: Vercel's IPs are bot-checked
    // for anonymous /player calls generally, so the proxy resolves
    // nothing and calling it only cost ~1.6s of latency per play.
    const { fetchMock, calls } = createMockFetch(() =>
      mockResponse({
        url: 'https://googlevideo.example/m4a140',
        itag: 140,
        client: 'VISIONOS',
        attempts: [],
      }),
    );
    const result = await resolveDirectStreamUrl('RYUsdVmMxxc', depsFor(fetchMock));
    expect(result).toBeNull();
    expect(calls).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
    // Parked is not a latch: nothing is recorded as a failure.
    expect(isDirectUnavailable()).toBe(false);
    expect(getLastInnertubeAttempts()).toHaveLength(0);
  });

  it('returns null on a repeat resolve, still without any network call', async () => {
    const { fetchMock, calls } = createMockFetch(() =>
      mockResponse({ url: 'https://googlevideo.example/m4a140' }),
    );
    expect(await resolveDirectStreamUrl('abc123', depsFor(fetchMock))).toBeNull();
    expect(await resolveDirectStreamUrl('abc123', depsFor(fetchMock))).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('throws only for a caller bug (empty videoId), never for a failed resolve', async () => {
    const { fetchMock } = createMockFetch(() => new TypeError('Failed to fetch'));
    await expect(resolveDirectStreamUrl('', depsFor(fetchMock))).rejects.toThrow('empty videoId');
  });
});

describe('resolveDirectVideoUrl (Phase 5 — PARKED)', () => {
  it('returns all-null without any network call while the proxy is parked (unknown, not absent)', async () => {
    // The caller falls back to the YouTube embed on this answer —
    // the transport that actually plays on the web today.
    const { fetchMock, calls } = createMockFetch(() => mockResponse({}));
    expect(await resolveDirectVideoUrl('RYUsdVmMxxc', depsFor(fetchMock))).toEqual({
      videoUrl: null,
      videoItag: null,
      hasVideo: null,
    });
    expect(calls).toHaveLength(0);
  });

  it('throws only for a caller bug (empty videoId)', async () => {
    const { fetchMock } = createMockFetch(() => new TypeError('Failed to fetch'));
    await expect(resolveDirectVideoUrl('', depsFor(fetchMock))).rejects.toThrow('empty videoId');
  });
});
