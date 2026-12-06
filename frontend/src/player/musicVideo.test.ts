/**
 * Tests for the music-video pure logic (`player/musicVideo.ts`):
 * video-format picking, availability detection, transport selection,
 * the sync decision, the embed URL, and the PiP feature probe. No
 * network, no real media element — the fixtures are `/player`
 * `streamingData` shapes copied from live VISIONOS answers
 * (2026-12-06: q4Rz_DnoA-M, JGwWNGJdvx8, RYUsdVmMxxc).
 */
// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';

import {
  hasVideoFormats,
  isPictureInPictureAvailable,
  pickDirectVideoFormat,
  selectVideoTransport,
  videoAvailabilityFromResolve,
  videoSyncAction,
  youtubeEmbedUrl,
  VIDEO_SYNC_MAX_TRIM,
} from './musicVideo';

/** One adaptive format, in the shape a /player response carries. */
function format(overrides: Record<string, unknown> = {}) {
  return {
    itag: 136,
    mimeType: 'video/mp4; codecs="avc1.4D401F"',
    url: 'https://googlevideo.example/video136',
    width: 1280,
    height: 720,
    bitrate: 1000000,
    ...overrides,
  };
}

function streamingData(formats: unknown[]) {
  return { adaptiveFormats: formats, formats: [] };
}

function playerResponse(overrides: Record<string, unknown> = {}) {
  return {
    playabilityStatus: { status: 'OK' },
    videoDetails: { isLiveContent: false, title: 'Test' },
    streamingData: streamingData([format()]),
    ...overrides,
  };
}

describe('pickDirectVideoFormat', () => {
  it('prefers itag 136 (720p mp4) over higher formats', () => {
    const picked = pickDirectVideoFormat(
      streamingData([
        format({ itag: 137, width: 1920, height: 1080, url: 'https://googlevideo.example/video137' }),
        format(),
        format({ itag: 313, mimeType: 'video/webm; codecs="vp9"', width: 3840, height: 2160, url: 'https://googlevideo.example/video313' }),
      ]),
    );
    expect(picked).toEqual({
      url: 'https://googlevideo.example/video136',
      itag: 136,
      height: 720,
      width: 1280,
    });
  });

  it('takes the tallest mp4 at or under 720p when 136 is missing', () => {
    const picked = pickDirectVideoFormat(
      streamingData([
        format({ itag: 137, width: 1920, height: 1080, url: 'https://googlevideo.example/video137' }),
        format({ itag: 135, width: 854, height: 480, url: 'https://googlevideo.example/video135' }),
        format({ itag: 134, width: 640, height: 360, url: 'https://googlevideo.example/video134' }),
      ]),
    );
    expect(picked?.itag).toBe(135);
    expect(picked?.height).toBe(480);
  });

  it('takes the smallest mp4 when every format is above 720p', () => {
    const picked = pickDirectVideoFormat(
      streamingData([
        format({ itag: 137, width: 1920, height: 1080, url: 'https://googlevideo.example/video137' }),
        format({ itag: 313, mimeType: 'video/webm; codecs="vp9"', width: 3840, height: 2160, url: 'https://googlevideo.example/video313' }),
      ]),
    );
    // VP9 is excluded, so the only mp4 left is 1080p itag 137.
    expect(picked?.itag).toBe(137);
  });

  it('excludes VP9/WebM formats entirely', () => {
    expect(
      pickDirectVideoFormat(
        streamingData([
          format({ itag: 248, mimeType: 'video/webm; codecs="vp9"', url: 'https://googlevideo.example/video248' }),
        ]),
      ),
    ).toBeNull();
  });

  it('excludes ciphered formats (no decipher step here)', () => {
    expect(
      pickDirectVideoFormat(
        streamingData([
          format({ signatureCipher: 's=abc&url=https://googlevideo.example/x', url: undefined }),
        ]),
      ),
    ).toBeNull();
  });

  it('returns null when there is no video at all (audio-only track)', () => {
    expect(
      pickDirectVideoFormat(
        streamingData([
          { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', url: 'https://googlevideo.example/audio140', bitrate: 128000 },
        ]),
      ),
    ).toBeNull();
  });

  it('returns null for a missing or malformed streamingData', () => {
    expect(pickDirectVideoFormat(null)).toBeNull();
    expect(pickDirectVideoFormat(undefined)).toBeNull();
    expect(pickDirectVideoFormat({})).toBeNull();
    expect(pickDirectVideoFormat('nope')).toBeNull();
  });

  it('accepts string itag/height (VISIONOS sends numbers as strings)', () => {
    const picked = pickDirectVideoFormat(
      streamingData([format({ itag: '136', width: '1280', height: '720' })]),
    );
    expect(picked).toEqual({
      url: 'https://googlevideo.example/video136',
      itag: 136,
      height: 720,
      width: 1280,
    });
  });
});

describe('hasVideoFormats', () => {
  it('is true for a playable OK response with a video format', () => {
    expect(hasVideoFormats(playerResponse())).toBe(true);
  });

  it('is false when the response carries no video format', () => {
    expect(
      hasVideoFormats(
        playerResponse({
          streamingData: streamingData([
            { itag: 140, mimeType: 'audio/mp4', url: 'https://googlevideo.example/audio140' },
          ]),
        }),
      ),
    ).toBe(false);
  });

  it('is false for a live stream (cannot be seeked onto the audio clock)', () => {
    expect(
      hasVideoFormats(
        playerResponse({ videoDetails: { isLiveContent: true, title: 'Live' } }),
      ),
    ).toBe(false);
  });

  it('is false when playability is not OK', () => {
    expect(
      hasVideoFormats(playerResponse({ playabilityStatus: { status: 'UNPLAYABLE' } })),
    ).toBe(false);
    expect(hasVideoFormats(playerResponse({ playabilityStatus: { status: 'LOGIN_REQUIRED' } }))).toBe(
      false,
    );
  });

  it('is false without a response', () => {
    expect(hasVideoFormats(null)).toBe(false);
    expect(hasVideoFormats(undefined)).toBe(false);
  });
});

describe('videoAvailabilityFromResolve', () => {
  it('a video URL means available', () => {
    expect(
      videoAvailabilityFromResolve({ videoUrl: 'https://googlevideo.example/v', hasVideo: true }),
    ).toBe('available');
  });

  it('hasVideo true without a URL yet is still available', () => {
    expect(videoAvailabilityFromResolve({ hasVideo: true })).toBe('available');
  });

  it('hasVideo false means unavailable', () => {
    expect(videoAvailabilityFromResolve({ hasVideo: false })).toBe('unavailable');
  });

  it('no information at all means unknown', () => {
    expect(videoAvailabilityFromResolve({})).toBe('unknown');
    expect(videoAvailabilityFromResolve({ videoUrl: null, hasVideo: null })).toBe('unknown');
  });
});

describe('selectVideoTransport', () => {
  it('a video URL plays native', () => {
    expect(
      selectVideoTransport({ videoUrl: 'https://googlevideo.example/v', availability: 'available' }),
    ).toBe('native');
  });

  it('an unknown track falls back to the embed, never to nothing', () => {
    expect(selectVideoTransport({ availability: 'unknown' })).toBe('embed');
    expect(selectVideoTransport({ videoUrl: null, availability: 'unknown' })).toBe('embed');
  });

  it('a proven video-less track plays nothing', () => {
    expect(selectVideoTransport({ availability: 'unavailable' })).toBe('none');
  });
});

describe('videoSyncAction', () => {
  it('seeks when the gap is too big to trim', () => {
    expect(videoSyncAction({ audioTime: 30, videoTime: 28.4, audioRate: 1 })).toEqual({
      kind: 'seek',
      to: 30,
    });
    expect(videoSyncAction({ audioTime: 30, videoTime: 31.5, audioRate: 1 })).toEqual({
      kind: 'seek',
      to: 30,
    });
  });

  it('trims the rate when the gap is small — behind runs fast, ahead runs slow', () => {
    const behind = videoSyncAction({ audioTime: 30, videoTime: 29.6, audioRate: 1 });
    expect(behind.kind).toBe('rate');
    if (behind.kind === 'rate') expect(behind.rate).toBeGreaterThan(1);

    const ahead = videoSyncAction({ audioTime: 30, videoTime: 30.4, audioRate: 1 });
    expect(ahead.kind).toBe('rate');
    if (ahead.kind === 'rate') expect(ahead.rate).toBeLessThan(1);
  });

  it('never trims more than 5% off the audio rate', () => {
    const action = videoSyncAction({ audioTime: 30, videoTime: 29.05, audioRate: 1 });
    expect(action.kind).toBe('rate');
    if (action.kind === 'rate') {
      expect(action.rate).toBeLessThanOrEqual(1 + VIDEO_SYNC_MAX_TRIM);
    }
  });

  it('scales the trim around the audio rate (speed setting included)', () => {
    const action = videoSyncAction({ audioTime: 30, videoTime: 29.6, audioRate: 1.5 });
    expect(action.kind).toBe('rate');
    if (action.kind === 'rate') expect(action.rate).toBeGreaterThan(1.5);
  });

  it('does nothing inside the dead band', () => {
    expect(videoSyncAction({ audioTime: 30, videoTime: 30.1, audioRate: 1 })).toEqual({
      kind: 'none',
    });
  });
});

describe('youtubeEmbedUrl', () => {
  it('builds a privacy-enhanced embed URL for the video id', () => {
    expect(youtubeEmbedUrl('JGwWNGJdvx8')).toBe(
      'https://www.youtube-nocookie.com/embed/JGwWNGJdvx8?rel=0&autoplay=1&playsinline=1&enablejsapi=1',
    );
  });

  it('encodes the id', () => {
    expect(youtubeEmbedUrl('a/b?c')).toContain('a%2Fb%3Fc');
  });
});

describe('isPictureInPictureAvailable', () => {
  it('is false when the document switch is off', () => {
    Object.defineProperty(document, 'pictureInPictureEnabled', {
      value: false,
      configurable: true,
    });
    expect(isPictureInPictureAvailable()).toBe(false);
  });

  it('is true when the switch is on and the element API exists', () => {
    Object.defineProperty(document, 'pictureInPictureEnabled', {
      value: true,
      configurable: true,
    });
    vi.restoreAllMocks();
    // jsdom's prototype lacks the method by default; defining it on the
    // prototype is enough for the `typeof` check.
    Object.defineProperty(HTMLVideoElement.prototype, 'requestPictureInPicture', {
      value: () => Promise.resolve(),
      configurable: true,
    });
    expect(isPictureInPictureAvailable()).toBe(true);
  });
});
