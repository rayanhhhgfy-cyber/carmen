/**
 * Music videos (Phase 5) — the pure logic: which tracks have a video,
 * which transport plays it, and how the muted picture stays in step
 * with the audio master.
 *
 * The model (ported from Spotless, GPL-3.0 — same compliance situation
 * as the Phase 1 port, already flagged to Rayyan): a track's music video
 * is a *separate stream* from its audio. Spotless's player keeps the
 * video muted and staples its clock to mpv's position (`ui/src/lib/
 * components/VideoSurface.svelte` + `crates/player/src/video.rs`) —
 * rate does the work, seeking is the exception, because a mid-stream
 * seek costs ~1s of re-buffering while a playbackRate change is nearly
 * free. Carmen does the same with its `<audio>` element as the master:
 * the `<video>` is muted, the audio is what you hear, and the picture
 * is trimmed onto the audio clock.
 *
 * Availability is honest and three-valued (`VideoAvailability`): a
 * `/player` answer that carried a playable video format means the song
 * HAS a video; a `/player` OK answer with NO playable video format
 * (audio-only upload, live stream) means it has NOT — the Watch button
 * is then not offered at all, and the player says so. No answer yet
 * (audio came from the Render relay, or the proxy was bot-checked)
 * means UNKNOWN: the Watch button is offered, and tapping it tries the
 * native resolve first, then falls back to the YouTube embed (see
 * `selectVideoTransport`) — the embed is YouTube's own player, so if
 * there is no video YouTube itself says so inside the player.
 *
 * "Playable video format" means a plain-URL mp4 (`avc1`) adaptive
 * format. The InnerTube clients that answer without a PoToken
 * (VISIONOS — measured 2026-12-06 on q4Rz_DnoA-M, JGwWNGJdvx8,
 * RYUsdVmMxxc) return NO progressive formats at all, only adaptive
 * video-only + audio-only; VP9/WebM is excluded on purpose (Safari /
 * AVPlayer cannot decode it reliably), and ciphered formats are
 * excluded like the audio pick (no decipher step here).
 *
 * Transports, in try order:
 *   1. `native` — the direct video URL in a muted `<video>` element,
 *      synced to the `<audio>` master. This is the only transport with
 *      programmatic picture-in-picture (`requestPictureInPicture`).
 *   2. `embed` — the YouTube iframe embed (`youtube-nocookie.com`).
 *      It plays video + audio together (YouTube's player chrome, said
 *      so in the badge: "Music Video · YouTube"), so the `<audio>`
 *      element is MUTED while it shows — the element keeps playing
 *      underneath as the clock, which is why the queue, the sleep
 *      timer and the end-of-track advance all keep working, and why
 *      leaving the embed resumes audio-only exactly where it left off
 *      (just unmute). Programmatic PiP is impossible cross-origin, so
 *      in embed mode there is no PiP button — the YouTube player's own
 *      miniplayer button is the PiP there, and the UI says so.
 *
 * The proxy (`api/innertube/player.ts`) picks the video format with the
 * same rule as `pickDirectVideoFormat` below (its own copy — a Vercel
 * function cannot import from `frontend/src`); the service
 * (`services/innertube.ts`) carries the picked fields through.
 *
 * Unit tests: `player/musicVideo.test.ts` (pure functions only — no
 * network, no DOM beyond feature probes).
 */

/** A picked direct video stream: mp4, video-only, plain URL. */
export interface DirectVideoFormat {
  url: string;
  itag: number;
  /** e.g. 720 for itag 136. 0 when the response carried no height. */
  height: number;
  /** e.g. 1280 for itag 136. 0 when the response carried no width. */
  width: number;
}

/** The video a track may have: resolved, known-absent, or not yet known. */
export type VideoAvailability = 'available' | 'unavailable' | 'unknown';

/** Which surface actually shows the video right now. */
export type VideoMode = 'off' | 'native' | 'embed';

/** Which transport the player should use for this track. */
export type VideoTransport = 'native' | 'embed' | 'none';

/**
 * Sync decision for one tick (Spotless's bands, tightened for the
 * browser: a seek is expensive, a rate trim is nearly free).
 * A gap too big to trim in reasonable time is a seek; a small gap is a
 * rate trim; inside the dead band the video just runs at the audio rate.
 */
export const VIDEO_SYNC_SEEK_THRESHOLD_S = 1.0;
export const VIDEO_SYNC_TRIM_THRESHOLD_S = 0.15;
/** The trim never moves the rate more than 5% off the audio rate. */
export const VIDEO_SYNC_MAX_TRIM = 0.05;
/** How fast a trim closes the gap (fraction of the drift per second). */
export const VIDEO_SYNC_TRIM_GAIN = 0.25;
/** How often the sync tick runs while a video is showing. */
export const VIDEO_SYNC_INTERVAL_MS = 1000;

/** Preferred video quality: 720p itag 136 (mp4/avc1). */
export const PREFERRED_VIDEO_ITAG = 136;
/** The tallest picture the native player asks for (bandwidth cap). */
export const MAX_VIDEO_HEIGHT = 720;

interface PlayerFormat {
  itag?: unknown;
  mimeType?: unknown;
  url?: unknown;
  width?: unknown;
  height?: unknown;
  signatureCipher?: unknown;
  cipher?: unknown;
}

function asNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

/**
 * Best direct video URL in a `/player` response, or null — the video
 * twin of `pickDirectAudioFormat` (`services/innertube.ts`): only
 * formats carrying a plain `url` count, only mp4 (`avc1`) video-only
 * formats count (Safari / AVPlayer cannot decode VP9 reliably, and
 * progressive itag 18/22 simply do not come back from the clients that
 * answer without a PoToken). itag 136 (720p) wins; otherwise the
 * tallest format at or under 720p; otherwise the smallest mp4 video
 * format there is — a picture is better than no picture, and a small
 * one beats a 4K one on a phone connection.
 */
export function pickDirectVideoFormat(
  streamingData: unknown,
): DirectVideoFormat | null {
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
  const toPicked = (format: PlayerFormat): DirectVideoFormat => ({
    url: format.url as string,
    itag: asNumber(format.itag),
    height: asNumber(format.height),
    width: asNumber(format.width),
  });
  for (const format of video) {
    if (format.itag === PREFERRED_VIDEO_ITAG && typeof format.url === 'string') {
      return toPicked(format);
    }
  }
  const withHeight = video
    .map(toPicked)
    .filter((picked) => picked.height > 0)
    .sort((a, b) => a.height - b.height);
  if (withHeight.length) {
    const atOrUnder = withHeight.filter((picked) => picked.height <= MAX_VIDEO_HEIGHT);
    // Tallest at/under 720p, else the smallest there is.
    return atOrUnder[atOrUnder.length - 1] ?? withHeight[0] ?? null;
  }
  // No heights at all (a bare response): first mp4 video format wins.
  const first = video[0];
  return first ? toPicked(first) : null;
}

/**
 * Whether a `/player` response carries a playable video for the track:
 * playability OK, not a live stream (a live picture cannot be seeked
 * onto the audio clock), and a video format picked. A response with no
 * `streamingData` is not "unavailable" — it is no answer at all.
 */
export function hasVideoFormats(playerResponse: unknown): boolean {
  if (!playerResponse || typeof playerResponse !== 'object') return false;
  const response = playerResponse as {
    playabilityStatus?: { status?: unknown };
    videoDetails?: { isLiveContent?: unknown };
    streamingData?: unknown;
  };
  if (response.playabilityStatus?.status !== 'OK') return false;
  if (response.videoDetails?.isLiveContent === true) return false;
  return pickDirectVideoFormat(response.streamingData) !== null;
}

/**
 * The three-valued availability from what the player knows about a
 * track: a resolved video URL (or a picked format) is `available`; a
 * `/player` OK answer with no video format is `unavailable`; anything
 * else (never resolved, proxy bot-checked, audio from the relay) is
 * `unknown`.
 */
export function videoAvailabilityFromResolve(resolve: {
  videoUrl?: string | null;
  hasVideo?: boolean | null;
}): VideoAvailability {
  if (resolve.videoUrl) return 'available';
  if (resolve.hasVideo === false) return 'unavailable';
  if (resolve.hasVideo === true) return 'available';
  return 'unknown';
}

/**
 * Which transport plays the video: a direct video URL means the native
 * muted `<video>` (the only one with programmatic PiP); no URL but no
 * proof there is no video either means the YouTube embed; a proven
 * video-less track means nothing to play.
 */
export function selectVideoTransport(input: {
  videoUrl?: string | null;
  availability: VideoAvailability;
}): VideoTransport {
  if (input.videoUrl) return 'native';
  if (input.availability === 'unavailable') return 'none';
  return 'embed';
}

/** One sync tick's decision for the muted video element. */
export type VideoSyncAction =
  | { kind: 'seek'; to: number }
  | { kind: 'rate'; rate: number }
  | { kind: 'none' };

/**
 * Where the picture should be, given the audio master clock: seek when
 * the gap is too big to trim (a track change, a scrub, coming back
 * from the background), trim the rate when the gap is small, do
 * nothing inside the dead band. The rate is always relative to the
 * audio rate (speed setting included), so a 1.5× song keeps its
 * picture at 1.5× too.
 */
export function videoSyncAction(input: {
  audioTime: number;
  videoTime: number;
  audioRate: number;
}): VideoSyncAction {
  const drift = input.videoTime - input.audioTime;
  const gap = Math.abs(drift);
  if (gap > VIDEO_SYNC_SEEK_THRESHOLD_S) {
    return { kind: 'seek', to: Math.max(0, input.audioTime) };
  }
  if (gap > VIDEO_SYNC_TRIM_THRESHOLD_S) {
    // Behind the audio (drift < 0) runs fast to catch up, ahead runs
    // slow — capped at ±5% so the trim is never visible.
    const trim = Math.max(
      -VIDEO_SYNC_MAX_TRIM,
      Math.min(VIDEO_SYNC_MAX_TRIM, -drift * VIDEO_SYNC_TRIM_GAIN),
    );
    return { kind: 'rate', rate: input.audioRate * (1 + trim) };
  }
  return { kind: 'none' };
}

/** The YouTube embed for a video id — privacy-enhanced, autoplay, JS API on. */
export function youtubeEmbedUrl(videoId: string): string {
  return (
    `https://www.youtube-nocookie.com/embed/${encodeURIComponent(videoId)}` +
    '?rel=0&autoplay=1&playsinline=1&enablejsapi=1'
  );
}

/**
 * Whether this browser can put the native `<video>` into
 * picture-in-picture: the document-level switch plus the element API.
 * Guarded so unit tests (jsdom) and non-browser callers get `false`
 * instead of throwing on a missing `document`.
 */
export function isPictureInPictureAvailable(): boolean {
  if (typeof document === 'undefined') return false;
  if (!document.pictureInPictureEnabled) return false;
  if (typeof HTMLVideoElement === 'undefined') return false;
  return (
    typeof HTMLVideoElement.prototype.requestPictureInPicture === 'function'
  );
}
