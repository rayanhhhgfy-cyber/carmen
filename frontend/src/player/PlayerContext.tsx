import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
} from 'react';

import { apiGet, fetchTrackMeta, invidiousStreamUrl, streamFallbackUrl, streamUrl } from '../api';
import { getFlagsSnapshot } from '../db/flags';
import { loadPlayback } from '../db/repos/playback';
import {
  isDownloaded,
  localAssetSource,
  localArtworkDataUrl,
  localBlobSource,
  localLyrics,
  type AudioSource,
} from '../offline/source';
import { emitTrayState, isTauri, onTrayAction } from '../platform/env';
import { getSettingsSnapshot, useSettings } from '../settings/store';
import type {
  LyricsProvider,
  RadioStation,
  RepeatMode,
  ShuffleMode,
  Track,
  TrackLyrics,
  TrackMeta,
} from '../types/models';
import { addSuggestions, getLibrarySnapshot, recordPlay } from '../utils/library';
import { moveItem } from '../utils/reorder';
import {
  advanceSleepTimer,
  fadeVolumeAt,
  IDLE_SLEEP_TIMER,
  onSleepTrackEnded,
  remainingMs as sleepTimerRemainingMs,
  SLEEP_TIMER_FADE_DURATION_MS,
  SLEEP_TIMER_FADE_STEP_MS,
  startSleepTimer,
  type SleepTimerOption,
  type SleepTimerState,
} from '../utils/sleepTimer';
import { cachedStreamSource, fillStreamCache } from '../utils/streamCache';
import { normalizeList, normalizeTrack } from '../utils/track';
import { usePlaybackPersistence } from './persistence';
import {
  nextShuffleMode,
  pickNextSmart,
  pickRadioNext,
  primaryArtistOf,
  restorePlainOrder,
  smartShuffleOrder,
  type ShuffleWeights,
} from './smartShuffle';
import { useMediaSession } from '../services/mediaSession';
import { getCachedDirectUrl, resolveDirectStreamUrl, resolveDirectVideoUrl } from '../services/innertube';
import {
  episodeAudioUrl,
  getEpisodeProgressSync,
  isEpisodeFinished,
  isPodcastTrack,
  podcastSourceFor,
} from '../services/podcasts';
import { audiobookSourceFor } from '../services/audiobooks';
import { playbackSourceForAudioSource, type PlaybackSourceId } from './sourceLabel';
import {
  labelForAudioSource,
  labelForStreamUrl,
  loadFailureMessage,
  playRejectionMessage,
} from './playbackErrors';
import {
  pickSyncRemoteSource,
  shouldAttemptDirectResolve,
} from './playbackSource';
import { isStalledLoad } from './stallWatchdog';
import {
  clearLegLatch,
  isBackupStreamUrl,
  isLegLatched,
  isServerStreamUrl,
  recordLegFailure,
  uploadFetchedAudioToCache,
  watchdogMsForSource,
} from './clientCache';
import {
  VIDEO_SYNC_INTERVAL_MS,
  isPictureInPictureAvailable,
  selectVideoTransport,
  videoAvailabilityFromResolve,
  videoSyncAction,
  type VideoAvailability,
  type VideoMode,
} from './musicVideo';
import { useAdaptiveAccent } from '../theme/adaptiveAccent';
import { AudioEngine, type GraphStatus } from './audioEngine';
import {
  clampCrossfade,
  clampEqGain,
  clampReverbAmount,
  clampSpeed,
  crossfadeGains,
  eqGainsForPreset,
  loadAudioSettings,
  presetMatchingGains,
  saveAudioSettings,
  type AudioSettings,
  type EqGains,
  type EqPresetId,
} from './audioSettings';

/**
 * The best REMOTE source for a song, synchronously: a fresh direct
 * InnerTube URL resolved earlier this session (by the next-track
 * preload, or a previous play) wins over the Render relay — it is the
 * first remote source in the ladder. When nothing is cached, the
 * Render `/stream` URL is the source, exactly as before; the load
 * effect below then tries the direct resolve in the background and
 * swaps to it when it wins before playback starts.
 *
 * The Settings playback-source mode gates it (`playbackSource.ts`):
 * Render Relay mode never looks at the direct cache, and YouTube
 * Music mode falls back to the relay on the web (browsers block
 * direct) — the mode is read fresh here, so a change applies from
 * the next song without restarting anything.
 *
 * Local sources (downloaded asset / Tauri stream cache) always sit
 * above this — callers check those first, so this only ever decides
 * between the two network legs.
 */
function remoteSourceFor(videoId: string): AudioSource {
  // A Carmen server leg that just failed is latched for ten minutes:
  // start on the next leg instead of paying its stall again per song.
  // Both latched → straight to the Backup leg (the phone's own IP).
  const primary = streamUrl(videoId);
  const fallback = streamFallbackUrl(videoId);
  if (isLegLatched(primary)) {
    if (fallback && !isLegLatched(fallback)) return { url: fallback, kind: 'stream' };
    return { url: invidiousStreamUrl(videoId), kind: 'stream' };
  }
  const source = pickSyncRemoteSource(getSettingsSnapshot().playbackSourceMode, {
    cachedDirectUrl: getCachedDirectUrl(videoId)?.url ?? null,
    renderUrl: primary,
    backupUrl: invidiousStreamUrl(videoId),
  });
  // Every web mode ends on the relay leg, so the pick is never null
  // here — the fallback only guards a future mode with no legs at all.
  return source ?? { url: streamUrl(videoId), kind: 'stream' };
}

/** Whether a source is a live network stream (Render relay, direct InnerTube, a podcast enclosure, or an audiobook chapter file). */
function isRemoteSource(source: AudioSource): boolean {
  return (
    source.kind === 'stream' ||
    source.kind === 'innertube' ||
    source.kind === 'podcast' ||
    source.kind === 'audiobook'
  );
}

/**
 * Playback engine: two <audio> elements with one active at a time (the
 * second only plays during a crossfade — see `beginCrossfade`), a queue,
 * shuffle/repeat, the contextually related list and the enriched metadata
 * of the active track.
 *
 * Offline-first: when the song exists in the local library the element plays
 * the sandboxed file (asset protocol → blob → stream fallback chain), so a
 * downloaded track keeps playing with no network at all.
 *
 * Continuity: queue, current track, shuffle/repeat and the exact playhead
 * position are persisted into SQLite (see `persistence.ts`) and restored on
 * startup.
 */
export interface PlayerContextValue {
  audioRef: RefObject<HTMLAudioElement | null>;
  current: Track | null;
  meta: TrackMeta | null;
  queue: Track[];
  history: Track[];
  related: Track[];
  relatedFor: string | null;
  isPlaying: boolean;
  buffering: boolean;
  /**
   * Which source the current song is actually playing from
   * (`'downloaded'` | `'carmen'` | `'relay'` | `'direct'` | `'custom'`),
   * or null when nothing is playing. The player indicator reads this —
   * the single source of truth, set everywhere `sourceRef` is set — so
   * the badge always names the source the element is on, including
   * after a fallback switch.
   */
  playbackSource: PlaybackSourceId | null;
  /**
   * Phase 5 — music videos. `videoMode` is the surface showing right
   * now (`off` = artwork as today, `native` = the direct video stream
   * in a muted `<video>` synced to this `<audio>`, `embed` = the
   * YouTube iframe embed). `videoAvailable` is the honest three-way
   * answer for the current track (`available` / `unavailable` /
   * `unknown` — see `player/musicVideo.ts`); `videoUrl` is the native
   * stream when one resolved. The queue, lyrics and audio controls
   * (EQ / speed / sleep timer) are untouched by video mode — the
   * `<audio>` element stays the master clock in both modes.
   */
  videoMode: VideoMode;
  videoAvailable: VideoAvailability;
  videoLoading: boolean;
  videoError: string | null;
  videoUrl: string | null;
  videoPiPActive: boolean;
  /** The native `<video>` element, attached by the player sheet. */
  videoElementRef: MutableRefObject<HTMLVideoElement | null>;
  enterVideoMode: () => void;
  exitVideoMode: () => void;
  toggleVideoPiP: () => void;
  setVideoPiPActive: (active: boolean) => void;
  error: string | null;
  dismissError: () => void;
  retry: () => void;
  /** On/off mirror of `shuffleMode` — kept so existing consumers need no change. */
  shuffle: boolean;
  /** Three-state shuffle: `off` | `shuffle` (plain) | `smart` (Phase 6). */
  shuffleMode: ShuffleMode;
  /** Set the mode directly (reorders the queue, restores plain order on `off`). */
  setShuffleMode: (mode: ShuffleMode) => void;
  /**
   * The running radio station, if any (Phase 6): the seed song the
   * station was started from. While it is set, the queue keeps chaining
   * onward from each track's related songs until `stopRadio`.
   */
  radio: RadioStation | null;
  /** Start an endless station seeded from any song (music only). */
  startRadio: (rawTrack: unknown) => void;
  /** Stop the running station — the queue then ends as usual. */
  stopRadio: () => void;
  repeat: RepeatMode;
  sheetOpen: boolean;
  setSheetOpen: (open: boolean) => void;
  playTrack: (
    rawTrack: unknown,
    contextTracks?: unknown[] | null,
    options?: { openSheet?: boolean; keepRadio?: boolean },
  ) => void;
  playAll: (tracks: unknown[], index?: number) => void;
  addToQueue: (rawTrack: unknown) => void;
  playNext: (rawTrack: unknown) => void;
  removeFromQueue: (index: number) => void;
  reorderQueue: (from: number, to: number) => void;
  clearQueue: () => void;
  togglePlay: () => void;
  next: (auto?: boolean) => void;
  previous: () => void;
  seek: (seconds: number) => void;
  toggleShuffle: () => void;
  cycleRepeat: () => void;
  waitForCache: (videoId: string) => Promise<void>;
}

const PlayerContext = createContext<PlayerContextValue | null>(null);

/**
 * Playback position — deliberately **not** part of `PlayerContext`.
 *
 * `timeupdate` fires several times a second while a song plays; if the
 * playhead lived in the main context, every consumer (home grids, queue
 * rows, the whole Now Playing sheet) would repaint on every tick, and
 * that main-thread churn is what made the motion artwork video stutter
 * *only while audio played*. Only the scrubber, the lyrics follow and
 * the mini-player bar subscribe here — small trees, so a tick costs
 * almost nothing.
 */
export interface PlayheadContextValue {
  /** Current position in seconds. */
  currentTime: number;
  /** Audio length in seconds — `0` until metadata lands. */
  duration: number;
  /** How far the element has buffered ahead of the playhead (seconds). */
  buffered: number;
}

const PlayheadContext = createContext<PlayheadContextValue | null>(null);

/**
 * Sleep-timer state — deliberately **not** part of `PlayerContext`, for
 * the same reason the playhead is separate: the countdown ticks once a
 * second, and if it lived in the main context every player consumer
 * would repaint on every tick. Only the player menu (the surface that
 * shows the remaining time) subscribes here.
 *
 * See `utils/sleepTimer.ts` for the machine itself: session-scoped
 * (in-memory only, gone on reload), wall-clock, minute timers survive
 * track changes, end-of-track timers are bound to one track.
 */
export interface SleepTimerContextValue {
  /** The timer machine state (`idle` when no timer runs). */
  timer: SleepTimerState;
  /** Milliseconds left on a minute timer; null for idle / end-of-track / fading. */
  remainingMs: number | null;
  /** Set a timer (`'off'` cancels); changing mid-countdown resets it. */
  setSleepTimer: (option: SleepTimerOption) => void;
}

const SleepTimerContext = createContext<SleepTimerContextValue | null>(null);

/**
 * Audio settings — deliberately **not** part of `PlayerContext`, for the
 * same reason the playhead and sleep timer are separate: only the audio
 * panel subscribes here, so an EQ slider drag repaints just that panel
 * instead of every player consumer. See `player/audioSettings.ts` for
 * the model and `player/audioEngine.ts` for the Web Audio graph; the
 * driver effects live in this provider below.
 */
export interface AudioSettingsContextValue {
  /** The current settings (persisted to localStorage on every change). */
  settings: AudioSettings;
  /** What the Web Audio graph is doing for the current track. */
  graphStatus: GraphStatus;
  /** Pick a preset (replaces the gains with the preset's curve). */
  setEqPreset: (preset: EqPresetId) => void;
  /** Move one band (marks the preset `custom` unless it matches one). */
  setEqGain: (index: number, gain: number) => void;
  /** Master EQ switch. */
  setEqEnabled: (enabled: boolean) => void;
  /** Playback speed, 0.5–2.0. */
  setSpeed: (speed: number) => void;
  /** Keep the pitch when the speed changes. */
  setPreservePitch: (preserve: boolean) => void;
  /** Reverb on/off. */
  setReverbEnabled: (enabled: boolean) => void;
  /** Reverb mix, 0–1. */
  setReverbAmount: (amount: number) => void;
  /** Crossfade between tracks, in seconds (`0` = off). */
  setCrossfadeSeconds: (seconds: number) => void;
}

const AudioSettingsContext = createContext<AudioSettingsContextValue | null>(null);

const HISTORY_LIMIT = 100;

/** Last second of the track the player has already downloaded. */
function bufferedEnd(audio: HTMLAudioElement): number {
  const ranges = audio.buffered;
  if (!ranges || !ranges.length) return 0;
  return ranges.end(ranges.length - 1);
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function shuffled<T>(list: T[]): T[] {
  const copy = [...list];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/**
 * A tap-gesture prime: the exact track + URL `playTrack` pointed the
 * `<audio>` element at, recorded synchronously inside the tap.
 */
export interface TapPrime {
  videoId: string;
  url: string;
}

/**
 * Did `playTrack` already prime this exact track + URL inside the tap
 * gesture? Deliberately does NOT read `audio.currentSrc`: Safari updates
 * `currentSrc` asynchronously after `load()`, so on a real iPhone it can
 * still read `""` (or the previous song) when the load effect runs — and
 * the old `currentSrc` guard then re-set `src`/`load()` and called
 * `play()` outside the gesture, which iOS rejects with NotAllowedError
 * ("Playback was blocked by the system"), aborting the primed play so
 * the song never starts. The ref is written synchronously in the gesture,
 * so this check is deterministic and immune to that timing.
 */
export function matchesTapPrime(
  prime: TapPrime | null,
  videoId: string,
  url: string,
): boolean {
  return prime !== null && prime.videoId === videoId && prime.url === url;
}

export function PlayerProvider({ children }: { children: ReactNode }) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const positionRef = useRef(0);
  const resumeRef = useRef<number | null>(null);
  const sourceRef = useRef<AudioSource | null>(null);
  // The tap-gesture prime (see matchesTapPrime): set synchronously in
  // playTrack next to sourceRef, consumed by the load effect. It is the
  // only record the effect trusts for "already primed" — never
  // audio.currentSrc, whose update timing Safari does not guarantee.
  const tapPrimeRef = useRef<TapPrime | null>(null);
  // Guards the end-of-song logic: the `timeupdate` watchdog and the element's
  // own `ended` can both arrive for one song (the watchdog fires slightly
  // early), so the first one to run flips this and the second is a no-op.
  // Reset when a new source loads or the playhead is rewound.
  const trackEndedRef = useRef(false);
  /**
   * The next song's background preload (see maybePreloadNext): a second
   * `<audio>` element that starts fetching the next track once the current
   * one passes 75%, so the switch at the end is instant. It never plays —
   * it only warms the browser's HTTP cache (and the connection) for the
   * URL the main element will load. Dropped whenever the track changes.
   */
  const preloadRef = useRef<{ videoId: string; element: HTMLAudioElement } | null>(null);

  // ── Audio controls (Phase 2) ─────────────────────────────────────────
  // Two <audio> elements, one active at a time: the rendered element
  // (`audioRef`) and a second rendered element (`spareAudioRef`) that
  // only plays during a crossfade. `audioRef.current` is ALWAYS the
  // active element — the crossfade adoption swaps it — so every existing
  // reader (seek, MediaSession, sleep fade, watchdog) keeps working
  // without knowing a second element exists. Both elements carry the
  // same JSX handlers; each handler ignores events from the element
  // that is not currently active (see the guards on the <audio> tags).
  const spareAudioRef = useRef<HTMLAudioElement | null>(null);
  /** The rendered <audio> element (audioRef is attached to it only while
      it is the active one — adoption re-points audioRef at the spare). */
  const renderedAudioRef = useRef<HTMLAudioElement | null>(null);
  /**
   * Ref callback for the rendered element: records it, and restores
   * `audioRef` to it only while it is the active element — after an
   * adoption the spare owns `audioRef` and a re-render must not steal
   * it back. Stable identity, so React calls it once, on mount.
   */
  const renderedElementRef = useCallback((el: HTMLAudioElement | null) => {
    renderedAudioRef.current = el;
    if (el && activeElementIndexRef.current === 0) audioRef.current = el;
  }, []);
  /** 0 = the rendered element is active, 1 = the spare is active. */
  const activeElementIndexRef = useRef<0 | 1>(0);
  /** The Web Audio graph (EQ + reverb), created lazily by `ensure`. */
  const audioEngineRef = useRef<AudioEngine | null>(null);
  if (audioEngineRef.current === null) audioEngineRef.current = new AudioEngine();
  /** The track a crossfade adoption already loaded — the load effect
      must not re-point the element at it (see `adoptCrossfade`). The
      full source is kept so the effect's `sourceRef` and badge agree
      with the URL the element is actually on, even when the direct
      resolve landed a better URL between the fade start and the swap. */
  const adoptedRef = useRef<{ videoId: string; source: AudioSource } | null>(null);
  /** In-flight crossfade, if any (see `beginCrossfade`). */
  const crossfadeRef = useRef<{
    from: HTMLAudioElement;
    to: HTMLAudioElement;
    track: Track;
    outgoing: Track;
    rest: Track[] | null;
    startedAt: number;
    timer: number;
  } | null>(null);
  /** videoId a crossfade was already armed for — one fade per track. */
  const crossfadeArmedRef = useRef<string | null>(null);
  /** Latest sleep-timer state for the crossfade tick (aborts on fade). */
  const sleepTimerRef = useRef<SleepTimerState | null>(null);
  /** Latest `handleTrackEnded` for the crossfade abort path. */
  const handleTrackEndedRef = useRef<() => void>(() => {});

  const [current, setCurrent] = useState<Track | null>(null);
  const [meta, setMeta] = useState<TrackMeta | null>(null);
  const [queue, setQueue] = useState<Track[]>([]);
  const [history, setHistory] = useState<Track[]>([]);
  const [related, setRelated] = useState<Track[]>([]);
  const [relatedFor, setRelatedFor] = useState<string | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [buffering, setBuffering] = useState(false);
  /** Which source is actually playing right now (see the context value). */
  const [playbackSource, setPlaybackSource] = useState<PlaybackSourceId | null>(null);

  // ── Music videos (Phase 5) ─────────────────────────────────────────────
  // The `<audio>` element stays the master clock in both video modes:
  // native mode shows a MUTED `<video>` (its picture trimmed onto the
  // audio clock by `syncVideoElement`), embed mode shows YouTube's own
  // player (video + audio together) while this `<audio>` is muted and
  // keeps playing underneath as the clock — so the queue, the sleep
  // timer and the end-of-track advance all keep working, and leaving
  // the embed resumes audio-only exactly where it left off (unmute).
  // EQ / speed still apply to what you hear: the EQ graph rides the
  // `<audio>` element, and the video rate follows the audio rate.
  const [videoMode, setVideoMode] = useState<VideoMode>('off');
  const [videoAvailable, setVideoAvailable] = useState<VideoAvailability>('unknown');
  const [videoLoading, setVideoLoading] = useState(false);
  const [videoError, setVideoError] = useState<string | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [videoPiPActive, setVideoPiPActive] = useState(false);
  /** The native `<video>` element — attached by the player sheet. */
  const videoElementRef = useRef<HTMLVideoElement | null>(null);
  /** Mirror of `videoMode` for the stable sync callback below. */
  const videoModeRef = useRef<VideoMode>('off');
  /** Current track id for the async video resolve guards. */
  const currentVideoIdRef = useRef<string | null>(null);
  /** Serial for the in-flight video resolve — a newer tap supersedes it. */
  const videoResolveSerialRef = useRef(0);
  useEffect(() => {
    videoModeRef.current = videoMode;
  }, [videoMode]);
  useEffect(() => {
    currentVideoIdRef.current = current?.videoId ?? null;
  }, [current?.videoId]);

  /**
   * One sync step for the muted native `<video>`: play/pause with the
   * audio, seek when the gap is too big to trim, trim the rate when it
   * is small (see `videoSyncAction` — the Spotless rule: a seek costs
   * ~1s of re-buffering, a rate change is nearly free). Stable identity
   * (refs only) so the transport callbacks and the tick can all call it.
   */
  const syncVideoElement = useCallback((forceSeek = false) => {
    const video = videoElementRef.current;
    const audio = audioRef.current;
    if (!video || !audio || videoModeRef.current !== 'native') return;
    if (audio.paused) {
      if (!video.paused) video.pause();
      return;
    }
    if (video.paused) {
      const attempt = video.play();
      if (attempt) attempt.catch(() => undefined);
    }
    if (forceSeek) {
      video.currentTime = Math.max(0, audio.currentTime);
      video.playbackRate = audio.playbackRate;
      return;
    }
    const action = videoSyncAction({
      audioTime: audio.currentTime,
      videoTime: video.currentTime,
      audioRate: audio.playbackRate,
    });
    if (action.kind === 'seek') {
      video.currentTime = action.to;
    } else if (action.kind === 'rate') {
      video.playbackRate = action.rate;
    } else if (video.playbackRate !== audio.playbackRate) {
      video.playbackRate = audio.playbackRate;
    }
  }, []);

  /**
   * Record what a direct resolve learned about a track's video — only
   * when the track is still the current one. The video URL / has-video
   * flag ride the audio resolve, so this costs no extra network.
   */
  const noteDirectVideo = useCallback(
    (videoId: string, info: { videoUrl?: string | null; hasVideo?: boolean | null }) => {
      if (currentVideoIdRef.current !== videoId) return;
      setVideoAvailable(videoAvailabilityFromResolve(info));
      setVideoUrl(info.videoUrl ?? null);
    },
    [],
  );

  const [error, setError] = useState<string | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  // What the `<audio>` element reports for the container — untrustworthy on
  // its own (a fragmented or corrupted m4a can claim a doubled length), so it
  // is only the last-resort fallback for the exposed duration below.
  const [elementDuration, setElementDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);

  // ── Shuffle mode + radio (Phase 6) ─────────────────────────────────────
  // `shuffle` is the on/off mirror the old consumers read; the mode is
  // the truth. `preShuffleOrderRef` holds the queue's videoId order from
  // the moment shuffle was enabled, so turning it off restores the plain
  // order instead of leaving the shuffled one behind.
  const [shuffleMode, setShuffleModeState] = useState<ShuffleMode>('off');
  const shuffle = shuffleMode !== 'off';
  const preShuffleOrderRef = useRef<string[] | null>(null);
  const [radio, setRadio] = useState<RadioStation | null>(null);

  /**
   * The smart-shuffle weights, read fresh from the on-device stores at
   * pick time: the favorites flag set + the recents feed (most recent
   * first). Nothing here is invented — an empty library weighs 1
   * everywhere, i.e. the unweighted spread.
   */
  const currentWeights = useCallback((): ShuffleWeights => {
    return {
      favoriteIds: getFlagsSnapshot().favorite,
      recentIds: getLibrarySnapshot().recent.map((track) => track.videoId),
    };
  }, []);

  const [repeat, setRepeat] = useState<RepeatMode>('off'); // off | all | one
  const [sheetOpen, setSheetOpen] = useState(false);
  /** Sleep timer (see `utils/sleepTimer.ts`): session-scoped, in-memory. */
  const [sleepTimer, setSleepTimerState] = useState<SleepTimerState>(IDLE_SLEEP_TIMER);
  const [sleepRemainingMs, setSleepRemainingMs] = useState<number | null>(null);
  /**
   * Audio settings (EQ / speed / reverb / crossfade): persisted per
   * device in localStorage, unlike the session-scoped sleep timer.
   */
  const [audioSettings, setAudioSettingsState] = useState<AudioSettings>(() =>
    loadAudioSettings(),
  );
  /** What the Web Audio graph is doing for the current track. */
  const [graphStatus, setGraphStatus] = useState<GraphStatus>('bypassed');
  /** True once the startup restore finished — persistence starts then. */
  const [restored, setRestored] = useState(false);

  const { lyricsProvider } = useSettings();

  // While "Adaptive accent color" is on, the cover of the playing song sets
  // the theme's accent (see theme/adaptiveAccent).
  useAdaptiveAccent(current);

  // A new song re-arms the end-of-song watchdog (see the `<audio>` handlers)
  // and drops any preload for the previous song's "next" — the preloaded
  // bytes stay in the HTTP cache, so the main element still picks them up.
  useEffect(() => {
    trackEndedRef.current = false;
    crossfadeArmedRef.current = null;
    const stale = preloadRef.current;
    if (stale) {
      stale.element.pause();
      stale.element.removeAttribute('src');
      stale.element.load();
      preloadRef.current = null;
    }
  }, [current?.videoId]);

  // ── Audio settings driver (Phase 2) ──────────────────────────────────
  // Persist on every change; the panel reads through `useAudioSettings`
  // and never touches storage itself.
  useEffect(() => {
    saveAudioSettings(audioSettings);
  }, [audioSettings]);

  // Keep the crossfade tick's view of the sleep timer current.
  useEffect(() => {
    sleepTimerRef.current = sleepTimer;
  }, [sleepTimer]);

  const setEqPreset = useCallback((preset: EqPresetId) => {
    // `custom` is derived from hand-moved bands, never picked — the
    // picker only offers the eight real presets.
    if (preset === 'custom') return;
    setAudioSettingsState((previous) => ({
      ...previous,
      eqPreset: preset,
      eqGains: eqGainsForPreset(preset),
    }));
  }, []);

  const setEqGain = useCallback((index: number, gain: number) => {
    setAudioSettingsState((previous) => {
      const gains = [...previous.eqGains] as EqGains;
      if (index < 0 || index >= gains.length) return previous;
      gains[index] = clampEqGain(gain);
      return { ...previous, eqGains: gains, eqPreset: presetMatchingGains(gains) };
    });
  }, []);

  const setEqEnabled = useCallback((enabled: boolean) => {
    setAudioSettingsState((previous) => ({ ...previous, eqEnabled: enabled }));
  }, []);

  const setSpeed = useCallback((speed: number) => {
    setAudioSettingsState((previous) => ({ ...previous, speed: clampSpeed(speed) }));
  }, []);

  const setPreservePitch = useCallback((preserve: boolean) => {
    setAudioSettingsState((previous) => ({ ...previous, preservePitch: preserve }));
  }, []);

  const setReverbEnabled = useCallback((enabled: boolean) => {
    setAudioSettingsState((previous) => ({ ...previous, reverbEnabled: enabled }));
  }, []);

  const setReverbAmount = useCallback((amount: number) => {
    setAudioSettingsState((previous) => ({
      ...previous,
      reverbAmount: clampReverbAmount(amount),
    }));
  }, []);

  const setCrossfadeSeconds = useCallback((seconds: number) => {
    setAudioSettingsState((previous) => ({
      ...previous,
      crossfadeSeconds: clampCrossfade(seconds),
    }));
  }, []);

  /**
   * Stop a crossfade in flight: the incoming element is parked, both
   * volumes go back to full, and the end-of-song watchdog is re-armed
   * so the normal advance still happens. Called from every manual
   * track change (playTrack / previous / retry / stop) and from the
   * fade's own failure paths — a fade must never outlive the track
   * change that superseded it. If the outgoing element already ended
   * while the fade was starting, the normal end-of-song advance runs
   * instead of stranding the queue.
   */
  const abortCrossfade = useCallback(() => {
    const fade = crossfadeRef.current;
    if (!fade) return;
    window.clearInterval(fade.timer);
    crossfadeRef.current = null;
    fade.to.pause();
    fade.to.volume = 1;
    fade.from.volume = 1;
    trackEndedRef.current = false;
    if (fade.from.ended) handleTrackEndedRef.current();
  }, []);

  /**
   * Push the speed + pitch-preservation onto one element. `preservesPitch`
   * is the standard property; the `webkit` alias covers older Safari.
   * The rate survives `src` changes on the same element, but the driver
   * re-asserts it on every track change and every settings change so a
   * fresh element (crossfade adoption) never plays at the wrong speed.
   */
  const applySpeedTo = useCallback(
    (audio: HTMLAudioElement | null) => {
      if (!audio) return;
      audio.playbackRate = audioSettings.speed;
      if ('preservesPitch' in audio) {
        audio.preservesPitch = audioSettings.preservePitch;
      }
      const legacy = audio as HTMLAudioElement & { webkitPreservesPitch?: boolean };
      if ('webkitPreservesPitch' in audio) {
        legacy.webkitPreservesPitch = audioSettings.preservePitch;
      }
    },
    [audioSettings.speed, audioSettings.preservePitch],
  );

  // Speed driver: the active element follows the settings, on every
  // change and on every track change (adoption included).
  useEffect(() => {
    applySpeedTo(audioRef.current);
  }, [audioSettings.speed, audioSettings.preservePitch, current?.videoId, applySpeedTo]); // eslint-disable-line react-hooks/exhaustive-deps

  // Graph driver: the active element's current source follows the
  // settings. The probe inside `ensure` is cached per URL, so a slider
  // drag costs no network — only `apply` runs per tick. `playbackSource`
  // changes on every source swap (blob / direct-URL), so the graph
  // re-checks against the URL the element is actually on.
  useEffect(() => {
    const engine = audioEngineRef.current;
    const audio = audioRef.current;
    if (!engine || !audio) return undefined;
    let cancelled = false;
    void engine
      .ensure(audio, sourceRef.current?.url ?? null, audioSettings)
      .then((status) => {
        if (!cancelled) setGraphStatus(status);
      });
    return () => {
      cancelled = true;
    };
  }, [audioSettings, playbackSource, current?.videoId]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Startup restore ─────────────────────────────────────────────────────
  // Runs once: queue + current track + shuffle/repeat come back, and the
  // playhead is re-attached when the new source reports its metadata.
  useEffect(() => {
    let cancelled = false;
    loadPlayback()
      .then((snapshot) => {
        if (cancelled) return;
        if (snapshot) {
          const currentTrack =
            snapshot.queue.find((track) => track.videoId === snapshot.currentVideoId) ??
            snapshot.history.find((track) => track.videoId === snapshot.currentVideoId) ??
            null;
          setQueue(snapshot.queue.filter((track) => track.videoId !== snapshot.currentVideoId));
          setHistory(snapshot.history);
          // Phase 6: a pre-v2 row has no mode — the boolean is the mode.
          setShuffleModeState(
            snapshot.shuffleMode ?? (snapshot.shuffle ? 'shuffle' : 'off'),
          );
          setRepeat(snapshot.repeat);
          if (snapshot.radioSeed) {
            setRadio({
              seed: snapshot.radioSeed,
              startedAt: snapshot.updatedAt || Date.now(),
            });
          }
          if (currentTrack) {
            // Seed both refs: the persistence layer never sees a fake "0s"
            // between the restore and the first metadata event.
            // Ignore a saved playhead within ~1s of the track's end (a
            // leftover from a track that finished): restoring it would seek
            // to duration-0.5s where the watchdog ends it again at once.
            const duration = currentTrack.durationSeconds ?? 0;
            const saved = snapshot.positionMs / 1000;
            const position =
              duration > 0 && saved >= duration - 1 ? 0 : saved;
            positionRef.current = position;
            resumeRef.current = position;
            setCurrent(currentTrack);
          }
        }
      })
      .catch((error_) => console.warn('[playback] restore failed', error_))
      .finally(() => {
        if (!cancelled) setRestored(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const { flush } = usePlaybackPersistence({
    ready: restored,
    current,
    queue,
    history,
    shuffle,
    shuffleMode,
    radio,
    repeat,
    isPlaying,
    positionRef,
  });

  // ── Tray bridge (desktop) ───────────────────────────────────────────────
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    onTrayAction((action) => {
      if (action === 'toggle') togglePlayRef.current();
      else nextRef.current();
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    emitTrayState(isPlaying);
  }, [isPlaying]);

  // ── Audio element control ────────────────────────────────────────────────

  const togglePlay = useCallback(() => {
    const audio = audioRef.current;
    if (!audio || !current) return;
    // Pausing mid-crossfade parks the incoming track too — a pause must
    // silence the music, not just the element the button knows about.
    abortCrossfade();
    if (audio.paused) {
      // A tap gesture: the moment the AudioContext is allowed to start
      // on iOS Safari. The graph stays suspended (silent) without it.
      audioEngineRef.current?.resume();
      const attempt = audio.play();
      if (attempt)
        attempt.catch((playError: DOMException) => {
          // An AbortError here is the player's own reload interrupting
          // the play (retry / fallback after a failed resolve) — not a
          // system block, so it shows no banner at all (see
          // playRejectionMessage). Only a genuine NotAllowedError keeps
          // the "blocked by the system" text.
          const message = playRejectionMessage(
            playError,
            labelForAudioSource(sourceRef.current),
          );
          if (message) setError(message);
        });
    } else {
      audio.pause();
    }
    // The muted video follows the audio transport (see syncVideoElement).
    syncVideoElement();
  }, [current, abortCrossfade, syncVideoElement]);

  // ── Sleep timer driver ────────────────────────────────────────────────
  // The machine lives in `utils/sleepTimer.ts`; this is the thin driver
  // that translates its events into audio-element writes. Playback itself
  // is untouched — no volume UI exists, so the element normally plays at
  // full level and the fade below is the only writer of `audio.volume`,
  // always restoring the pre-fade value afterwards.
  const setSleepTimer = useCallback(
    (option: SleepTimerOption) => {
      // Replacing the state is what makes change-mid-countdown reset the
      // countdown (the new deadline is computed from now) and makes
      // cancel-mid-fade restore the volume (the fade effect's cleanup
      // runs when the state leaves `fading`).
      setSleepTimerState(startSleepTimer(option, Date.now(), current?.videoId ?? null));
    },
    [current?.videoId],
  );

  /** Move a counting timer into its fade phase, capturing live volume. */
  const beginSleepFade = useCallback(() => {
    setSleepTimerState((previous) => {
      // Two firing paths, one function: minute timers fire on the clock
      // (`advanceSleepTimer`) and end-of-track timers fire on track end
      // (`onSleepTrackEnded` — `advanceSleepTimer` deliberately never
      // expires those on the clock, so it must not be used for them).
      const { state, event } =
        previous.option === 'end-of-track'
          ? onSleepTrackEnded(previous, Date.now())
          : advanceSleepTimer(previous, Date.now());
      if (event !== 'fade') return previous;
      const audio = audioRef.current;
      return { ...state, fadeFromVolume: audio ? audio.volume : state.fadeFromVolume };
    });
  }, []);

  /** Wall-clock countdown: ticks the displayed remainder, starts the fade. */
  useEffect(() => {
    if (sleepTimer.status !== 'counting' || sleepTimer.endsAtMs === null) {
      setSleepRemainingMs(null);
      return undefined;
    }
    const tick = () => {
      const ms = sleepTimerRemainingMs(sleepTimer, Date.now());
      setSleepRemainingMs(ms);
      if (ms !== null && ms <= 0) beginSleepFade();
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [sleepTimer, beginSleepFade]);

  /** Fade phase: step the volume to 0 over ~10 s, pause, restore volume. */
  useEffect(() => {
    if (sleepTimer.status !== 'fading') return undefined;
    const audio = audioRef.current;
    if (!audio) {
      setSleepTimerState(IDLE_SLEEP_TIMER);
      return undefined;
    }
    const from = sleepTimer.fadeFromVolume;
    const startedAt = sleepTimer.fadeStartedAtMs ?? Date.now();
    let finished = false;
    const step = () => {
      const elapsed = Date.now() - startedAt;
      if (elapsed >= SLEEP_TIMER_FADE_DURATION_MS) {
        audio.volume = 0;
        audio.pause(); // `onPause` flips `isPlaying`; the timer is done
        // Restore so a later manual resume plays at normal volume, not
        // silence — the pause, not a muted element, is the sleep action.
        audio.volume = from;
        finished = true;
        setSleepTimerState(IDLE_SLEEP_TIMER);
        return;
      }
      audio.volume = fadeVolumeAt(elapsed, from);
    };
    step();
    const id = window.setInterval(step, SLEEP_TIMER_FADE_STEP_MS);
    return () => {
      window.clearInterval(id);
      // Cancel or change mid-fade (or unmount): the volume the user had
      // before the fade is put back, and playback continues untouched.
      if (!finished) audio.volume = from;
    };
  }, [sleepTimer]);

  /**
   * End-of-track timers die with their track: a manual move to a
   * different track clears one (its track is over by the user's own
   * action). Minute timers are deliberately NOT cleared here — they
   * keep running across track changes. A natural track end never reaches
   * this effect, because `handleTrackEnded` intercepts it into a fade
   * before the queue advances.
   */
  useEffect(() => {
    if (sleepTimer.status !== 'counting' || sleepTimer.option !== 'end-of-track') return;
    if (!sleepTimer.trackVideoId || !current?.videoId) return;
    if (current.videoId !== sleepTimer.trackVideoId) {
      setSleepTimerState(IDLE_SLEEP_TIMER);
    }
  }, [current?.videoId, sleepTimer]); // eslint-disable-line react-hooks/exhaustive-deps

  /**
   * Music video state follows the track (Phase 5): a new song starts
   * audio-only, the picture off — video mode never carries across a
   * track change, because the next song needs its own resolve. What
   * does carry is the knowledge: when the next track's direct URL is
   * already cached (tap-prime, preload, or an earlier play), its video
   * fields come with it, so the Watch button knows at once whether
   * this song has a video. The `<audio>` element is unmuted here too —
   * an embed-mode mute must never leak into the next song.
   */
  useEffect(() => {
    const videoId = current?.videoId ?? null;
    exitVideoMode();
    if (!videoId) {
      setVideoAvailable('unknown');
      setVideoUrl(null);
      return;
    }
    const cached = getCachedDirectUrl(videoId);
    setVideoAvailable(videoAvailabilityFromResolve(cached ?? {}));
    setVideoUrl(cached?.videoUrl ?? null);
  }, [current?.videoId]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Closing the sheet leaves video mode: the video surface unmounts with it. */
  useEffect(() => {
    if (!sheetOpen) exitVideoMode();
  }, [sheetOpen]); // eslint-disable-line react-hooks/exhaustive-deps

  /** The native video's sync tick — one step a second while it shows. */
  useEffect(() => {
    if (videoMode !== 'native') return undefined;
    const timer = window.setInterval(() => syncVideoElement(), VIDEO_SYNC_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [videoMode, syncVideoElement]);

  const seek = useCallback((time: number) => {
    const audio = audioRef.current;
    if (!audio || !Number.isFinite(time)) return;
    audio.currentTime = Math.max(0, time);
    positionRef.current = audio.currentTime;
    setCurrentTime(audio.currentTime);
    syncBuffered();
    // A manual rewind re-arms the end-of-song watchdog so reaching the end
    // again still advances the queue.
    trackEndedRef.current = false;
    // The muted video jumps with the audio (a forced seek, not a trim).
    syncVideoElement(true);
  }, [syncVideoElement]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Music videos: enter / exit / picture-in-picture (Phase 5) ───────────

  /**
   * Leave video mode: the artwork comes back, the `<audio>` element is
   * unmuted (embed mode muted it), and any open PiP window is closed.
   * The song keeps playing from exactly where it is — switching back
   * to audio resumes audio-only, never restarts.
   */
  const exitVideoMode = useCallback(() => {
    videoResolveSerialRef.current += 1;
    setVideoMode('off');
    setVideoLoading(false);
    setVideoError(null);
    setVideoPiPActive(false);
    const audio = audioRef.current;
    if (audio) audio.muted = false;
    if (typeof document !== 'undefined' && document.pictureInPictureElement) {
      document.exitPictureInPicture().catch(() => undefined);
    }
  }, []);

  /** How long the native video resolve may take before the embed wins. */
  const VIDEO_RESOLVE_TIMEOUT_MS = 5000;

  /**
   * Show the current song's music video. Speech (podcast episodes,
   * audiobook chapters) has no music video — the button is never
   * offered there, and this is the backstop. A track proven video-less
   * says so instead of opening anything. Otherwise the native resolve
   * is tried with a 5s cap (the same-origin proxy is bot-checked on
   * Vercel's IPs as of 2026-12-06, so it usually fails fast): a video
   * URL means the native muted `<video>`; no URL means the YouTube
   * embed fallback — YouTube's own player, labelled as such in the
   * badge. Nothing here ever opens a dead surface.
   */
  const enterVideoMode = useCallback(() => {
    const track = current;
    if (!track || isPodcastTrack(track)) return;
    if (videoAvailable === 'unavailable') {
      setVideoError('No music video for this song.');
      return;
    }
    // A cached video URL (from the load-effect resolve, or the preload)
    // goes native at once — no second resolve.
    const cached = getCachedDirectUrl(track.videoId);
    if (cached?.videoUrl) {
      setVideoAvailable('available');
      setVideoUrl(cached.videoUrl);
      setVideoError(null);
      setVideoMode('native');
      const audio = audioRef.current;
      if (audio) audio.muted = false;
      syncVideoElement(true);
      return;
    }
    setVideoLoading(true);
    setVideoError(null);
    const serial = videoResolveSerialRef.current + 1;
    videoResolveSerialRef.current = serial;
    const videoId = track.videoId;
    const timeout = new Promise<null>((resolve) => {
      window.setTimeout(() => resolve(null), VIDEO_RESOLVE_TIMEOUT_MS);
    });
    void Promise.race([resolveDirectVideoUrl(videoId), timeout]).then((resolved) => {
      if (serial !== videoResolveSerialRef.current) return;
      if (currentVideoIdRef.current !== videoId) return;
      setVideoLoading(false);
      if (resolved && resolved.videoUrl) {
        setVideoAvailable('available');
        setVideoUrl(resolved.videoUrl);
        setVideoError(null);
        setVideoMode('native');
        const audio = audioRef.current;
        if (audio) audio.muted = false;
        syncVideoElement(true);
        return;
      }
      if (resolved && resolved.hasVideo === false) {
        setVideoAvailable('unavailable');
        setVideoUrl(null);
        setVideoError('No music video for this song.');
        return;
      }
      // No native stream (proxy bot-checked or timed out) — the embed
      // is the transport that actually plays. The `<audio>` element is
      // muted and keeps playing underneath as the clock.
      const transport = selectVideoTransport({
        videoUrl: resolved?.videoUrl ?? null,
        availability: videoAvailabilityFromResolve(resolved ?? {}),
      });
      if (transport === 'none') {
        setVideoAvailable('unavailable');
        setVideoError('No music video for this song.');
        return;
      }
      setVideoUrl(null);
      setVideoError(null);
      setVideoMode('embed');
      const audio = audioRef.current;
      if (audio) audio.muted = true;
    });
  }, [current, videoAvailable, syncVideoElement]);

  /**
   * Picture-in-picture for the native `<video>` only — the embed is a
   * cross-origin iframe, so no programmatic PiP exists for it (its own
   * miniplayer button is the PiP there, and the UI says so instead of
   * showing a button that cannot work). Toggles: open when closed,
   * close when open.
   */
  const toggleVideoPiP = useCallback(() => {
    const video = videoElementRef.current;
    if (videoModeRef.current !== 'native' || !video) {
      setVideoError('Picture-in-picture needs the video player — open the video first.');
      return;
    }
    if (!isPictureInPictureAvailable()) {
      setVideoError('Picture-in-picture is not available in this browser.');
      return;
    }
    if (typeof document !== 'undefined' && document.pictureInPictureElement) {
      document.exitPictureInPicture().catch(() => undefined);
      return;
    }
    const attempt = video.requestPictureInPicture();
    if (attempt) {
      attempt.catch(() => {
        setVideoError('Picture-in-picture was blocked by the browser.');
      });
    }
  }, []);

  /**
   * How far the player has already loaded, in seconds.
   *
   * Only the range that covers (or precedes) the playhead counts, so a stray
   * second range never makes the seek bar look ahead of itself.
   */
  function syncBuffered() {
    const audio = audioRef.current;
    if (!audio) return;
    const ranges = audio.buffered;
    let end = 0;
    for (let index = 0; index < ranges.length; index += 1) {
      if (ranges.start(index) <= audio.currentTime + 1) {
        end = Math.max(end, ranges.end(index));
      }
    }
    setBuffered((previous) => (Math.abs(previous - end) > 0.2 ? end : previous));
  }

  /**
   * A stall earns the spinner — and a repaint of every `buffering`
   * consumer — only once it *lasts*: streams flap `waiting`/`playing` in
   * bursts while a song plays, and each flip used to repaint the whole
   * app. Track starts set `buffering` directly (see the play paths), so
   * the loading spinner still appears immediately there.
   */
  const stallTimer = useRef<number | null>(null);
  const flagStall = useCallback(() => {
    if (stallTimer.current !== null) return;
    stallTimer.current = window.setTimeout(() => setBuffering(true), 250);
  }, []);

  // Stall watchdog: a stream that never delivers a first byte fires no
  // `error` event, so without this the player would spin until the
  // hosting edge kills the request (~60s) and only then surface
  // NotSupportedError. The timer is armed whenever a stream source is
  // set and disarmed the moment the element plays or can play; if it
  // fires, the source is dead and the existing fallback chain runs.
  // The callback goes through a ref because the timer outlives the
  // render that armed it — it must call the latest handleError, not a
  // stale closure over a previous track.
  const watchdogTimer = useRef<number | null>(null);
  const handleErrorRef = useRef<() => void>(() => {});
  const clearWatchdog = useCallback(() => {
    if (watchdogTimer.current !== null) {
      window.clearTimeout(watchdogTimer.current);
      watchdogTimer.current = null;
    }
  }, []);
  const armWatchdog = useCallback(
    (source: AudioSource) => {
      clearWatchdog();
      watchdogTimer.current = window.setTimeout(() => {
        const audio = audioRef.current;
        if (!audio) return;
        // The track (or source) changed since arming: this timer is stale.
        if (sourceRef.current !== source) return;
        if (
          isStalledLoad({
            readyState: audio.readyState,
            currentTime: audio.currentTime,
            paused: audio.paused,
            error: !!audio.error,
          })
        ) {
          (source as { stalled?: boolean }).stalled = true;
          void handleErrorRef.current();
        }
      }, watchdogMsForSource(source.url));
    },
    [clearWatchdog],
  );

  const clearStall = useCallback(() => {
    if (stallTimer.current !== null) {
      window.clearTimeout(stallTimer.current);
      stallTimer.current = null;
    }
    setBuffering(false);
    clearWatchdog();
  }, [clearWatchdog]);

  // ── Queue / track selection ─────────────────────────────────────────────

  /**
   * Re-point the element at the current song's best source and play — the
   * sheet's Retry button. It runs through the same offline-first order the
   * loader uses (downloaded file, then stream) and updates the fallback
   * chain's record of what the element is playing, so a retry that itself
   * fails still walks the full chain instead of erroring against a stale
   * source.
   */
  const retry = useCallback(() => {
    const videoId = current?.videoId;
    const audio = audioRef.current;
    if (!videoId || !audio) return;
    abortCrossfade();
    setError(null);
    const source =
      localAssetSource(videoId) ?? cachedStreamSource(videoId) ?? remoteSourceFor(videoId);
    if (source.kind === 'stream') void fillStreamCache(videoId);
    sourceRef.current = source;
    setPlaybackSource(playbackSourceForAudioSource(source));
    setBuffering(true);
    audio.src = source.url;
    audio.load();
    const attempt = audio.play();
    if (attempt) attempt.catch(() => setBuffering(false));
    if (isRemoteSource(source)) armWatchdog(source);
  }, [current?.videoId, armWatchdog, abortCrossfade]); // eslint-disable-line react-hooks/exhaustive-deps

  const playTrack = useCallback(
    (
      rawTrack: unknown,
      contextTracks: unknown[] | null = null,
      options: { openSheet?: boolean; keepRadio?: boolean } = {},
    ) => {
      const track = normalizeTrack(rawTrack);
      if (!track) return;
      // A manual track change supersedes any fade in flight.
      abortCrossfade();

      if (current && current.videoId === track.videoId) {
        // Pressing the song that is already active toggles it instead of
        // silently restarting it from the beginning.
        if (options.openSheet) setSheetOpen(true);
        else {
          // If the element is sitting in a failed state after the first
          // attempt (a media error, no source, or nothing loaded), tapping
          // again must reload it — toggling play() on a dead element just
          // fails again. Route the dead-element case to retry(), which
          // re-runs the loader.
          const audio = audioRef.current;
          const dead =
            !!audio &&
            (!!audio.error ||
              audio.networkState === 3 ||
              (audio.readyState === 0 && audio.paused));
          if (dead) retry();
          else togglePlay();
        }
        return;
      }

      // Phase 6: picking a different song by hand ends the radio
      // station — the station only survives its own advances, which pass
      // `keepRadio`. Tapping the song already playing (the branch above)
      // leaves the station alone.
      if (!options.keepRadio) setRadio(null);

      if (current) {
        setHistory((previous) => [current, ...previous].slice(0, HISTORY_LIMIT));
      }
      if (Array.isArray(contextTracks)) {
        const list = normalizeList(contextTracks);
        const index = list.findIndex((entry) => entry.videoId === track.videoId);
        setQueue(index >= 0 ? list.slice(index + 1) : []);
      }

      setError(null);
      setMeta(null);
      positionRef.current = 0;
      setCurrentTime(0);
      setElementDuration(0);
      resumeRef.current = null;
      setCurrent(track);
      // Prime the element SYNCHRONOUSLY inside the tap gesture. iOS Safari
      // only allows play() while the gesture is live, and the load effect
      // runs after render (outside the gesture) — so a play() started only
      // in the effect is rejected with NotAllowedError on a real iPhone,
      // even though desktop Chrome lets it through. The effect still runs
      // afterwards and refines the source (blob swap) without restarting
      // the primed stream.
      const audio = audioRef.current;
      if (audio) {
        // Same gesture gate as play() below: the graph may only start
        // inside the tap on iOS Safari (see togglePlay).
        audioEngineRef.current?.resume();
        // Podcast episodes play their enclosure straight from the
        // publisher's feed — the music ladder (`remoteSourceFor`) must
        // never see a `PODURL:` id (it would send it to `/stream`).
        // Audiobook chapters are the same, one leg higher: their
        // `ABOOK:` id resolves to the archive.org file with kind
        // `'audiobook'`, so the badge reads "Audiobook".
        const primed =
          localAssetSource(track.videoId) ??
          cachedStreamSource(track.videoId) ??
          audiobookSourceFor(track) ??
          podcastSourceFor(track) ??
          remoteSourceFor(track.videoId);
        sourceRef.current = primed;
        tapPrimeRef.current = { videoId: track.videoId, url: primed.url };
        setPlaybackSource(playbackSourceForAudioSource(primed));
        if (primed.kind === 'stream') void fillStreamCache(track.videoId);
        setBuffering(true);
        audio.src = primed.url;
        audio.load();
        const attempt = audio.play();
        if (attempt) {
          attempt.catch((playError: DOMException) => {
            const message = playRejectionMessage(playError, labelForAudioSource(primed));
            if (message) {
              setBuffering(false);
              setError(message);
            }
          });
        }
        if (isRemoteSource(primed)) armWatchdog(primed);
      }
      if (options.openSheet) setSheetOpen(true);
    },
    [current, togglePlay, retry, armWatchdog, abortCrossfade],
  );

  const playAll = useCallback(
    (tracks: unknown[], index = 0) => {
      const list = normalizeList(tracks);
      if (!list.length) return;
      const start = Math.min(Math.max(index, 0), list.length - 1);
      playTrack(list[start], list);
    },
    [playTrack],
  );

  /**
   * Phase 6 — start an endless radio station seeded from any song.
   * The seed plays now and the queue is replaced by the station: each
   * track's related songs seed the next pick (`buildNext`), so the
   * station chains onward until the user stops it or picks another song
   * by hand. Music only — episodes have no related-songs station, and
   * audiobook chapters neither, so those are left alone.
   */
  const startRadio = useCallback(
    (rawTrack: unknown) => {
      const track = normalizeTrack(rawTrack);
      if (!track || isPodcastTrack(track)) return;
      setRadio({ seed: track, startedAt: Date.now() });
      if (current?.videoId === track.videoId) {
        // Already playing: the station just starts here, and anything
        // lined up after it belongs to the old queue, not the station.
        setQueue([]);
        return;
      }
      setQueue([]);
      playTrack(track, null, { keepRadio: true, openSheet: true });
    },
    [current, playTrack],
  );

  /** Phase 6 — stop the running station; the queue then ends as usual. */
  const stopRadio = useCallback(() => {
    setRadio(null);
  }, []);

  const addToQueue = useCallback((rawTrack: unknown) => {
    const track = normalizeTrack(rawTrack);
    if (!track) return;
    setQueue((previous) => [...previous, track]);
  }, []);

  const playNext = useCallback((rawTrack: unknown) => {
    const track = normalizeTrack(rawTrack);
    if (!track) return;
    setQueue((previous) => [track, ...previous]);
  }, []);

  const removeFromQueue = useCallback((index: number) => {
    setQueue((previous) => previous.filter((_, position) => position !== index));
  }, []);

  const reorderQueue = useCallback((from: number, to: number) => {
    setQueue((previous) => {
      if (
        from === to ||
        from < 0 ||
        to < 0 ||
        from >= previous.length ||
        to >= previous.length
      ) {
        return previous;
      }
      const moved = moveItem(previous, from, to);
      // Phase 6: a manual reorder while shuffled is the user's plain
      // order — carry it into the pre-shuffle snapshot so turning
      // shuffle off keeps the reorder instead of undoing it.
      if (preShuffleOrderRef.current) {
        const ids = [...preShuffleOrderRef.current];
        const at = ids.indexOf(previous[from].videoId);
        if (at >= 0) {
          const [id] = ids.splice(at, 1);
          ids.splice(Math.min(to, ids.length), 0, id);
          preShuffleOrderRef.current = ids;
        }
      }
      return moved;
    });
  }, []);

  const clearQueue = useCallback(() => setQueue([]), []);

  const buildNext = useCallback(() => {
    // the song that is playing right now never comes back as "next"
    const pending = queue.filter((entry) => entry.videoId !== current?.videoId);
    const played = new Set<string>([
      ...(current ? [current.videoId] : []),
      ...history.map((entry) => entry.videoId),
    ]);
    const weights = currentWeights();
    const lastArtist = current ? primaryArtistOf(current) : null;

    if (pending.length) {
      // Phase 6 — smart mode picks weighted (favorites / recent plays
      // up, same artist as the song just heard skipped while any other
      // artist is lined up); plain shuffle stays a uniform random pick.
      if (shuffleMode === 'smart') {
        const pick = pickNextSmart(pending, { playedIds: played, lastArtist, weights });
        if (pick) {
          return {
            track: pick,
            rest: pending.filter((entry) => entry.videoId !== pick.videoId),
          };
        }
      } else if (shuffleMode === 'shuffle') {
        const index = Math.floor(Math.random() * pending.length);
        return {
          track: pending[index],
          rest: pending.filter((_, position) => position !== index),
        };
      }
      return { track: pending[0], rest: pending.slice(1) };
    }

    if (related.length) {
      const fresh = related.filter((entry) => !played.has(entry.videoId));
      const pool = fresh.length ? fresh : related;
      // Phase 6 — the radio station chains here: each track's related
      // songs are the next pool, picked smart (no repeats in the
      // session, no back-to-back artist, favorites weighed up). Smart
      // shuffle without a station picks the same way from the related
      // list; plain shuffle stays random; off takes the top related.
      const pick =
        radio || shuffleMode === 'smart'
          ? pickRadioNext(pool, { playedIds: played, lastArtist, weights })
          : shuffleMode === 'shuffle'
            ? pool[Math.floor(Math.random() * pool.length)]
            : pool[0];
      return { track: pick, rest: null };
    }

    // Phase 6: a radio station never replays the history to fill a gap
    // — when its related list is empty (fetch failed, or nothing came
    // back) the station honestly ends instead of looping old songs.
    if (radio) return { track: null, rest: null };

    if (repeat === 'all' && history.length) {
      const oldestFirst = [...history].reverse();
      return { track: oldestFirst[0], rest: oldestFirst.slice(1) };
    }

    return { track: null, rest: null };
  }, [queue, related, repeat, shuffleMode, history, current, radio, currentWeights]);

  const next = useCallback(
    (auto = false) => {
      if (auto && repeat === 'one') {
        seek(0);
        const attempt = audioRef.current?.play();
        if (attempt) attempt.catch(() => {});
        return;
      }

      const { track, rest } = buildNext();
      if (!track) {
        // Nothing left in the playlist: stop the element outright. A corrupted
        // container would otherwise keep "running" past the song's true end,
        // so pause and park the playhead on the metadata duration.
        const audio = audioRef.current;
        if (audio) {
          audio.pause();
          const end = current?.durationSeconds || meta?.duration_seconds || 0;
          if (end > 0) {
            audio.currentTime = end;
            positionRef.current = end;
            setCurrentTime(end);
          }
        }
        setIsPlaying(false);
        return;
      }
      if (rest) setQueue(rest);
      // Phase 6: an advance the station itself drove keeps the station
      // alive — `playTrack` would otherwise end it as a manual pick.
      playTrack(track, null, { keepRadio: radio !== null });
    },
    [buildNext, current, meta, playTrack, repeat, seek, radio],
  );

  /**
   * Start loading the next track in the background once the current song
   * is 75% through, so it plays instantly when the current one ends.
   *
   * One preload per song: shuffle picks a random next track, so re-rolling
   * on every tick would churn the preload and never finish one. Repeat-one
   * replays the current song, so there is nothing to warm. Songs already on
   * the device (downloaded, or parked in the Tauri stream cache) need no
   * warming — the element plays them locally. Best-effort throughout: a
   * failed or partial preload just means the next song streams live, as
   * today. The preload never calls play() — it only fetches.
   */
  const maybePreloadNext = useCallback(() => {
    if (preloadRef.current || repeat === 'one') return;
    const { track } = buildNext();
    if (!track) return;
    if (localAssetSource(track.videoId) ?? cachedStreamSource(track.videoId)) return;
    const element = new Audio();
    element.preload = 'auto';
    preloadRef.current = { videoId: track.videoId, element };
    // A podcast episode preloads its enclosure directly — the music
    // ladder must never see a `PODURL:` id.
    const episodeUrl = episodeAudioUrl(track);
    if (episodeUrl) {
      element.src = episodeUrl;
      element.load();
      return;
    }
    // Resolve the direct InnerTube URL first: when it wins, the preload
    // warms the exact URL the player will prime with (see
    // `remoteSourceFor` — the resolve also fills the URL cache), so the
    // next song starts on the direct leg instead of the Render relay.
    // A failed resolve just preloads the relay stream, as today.
    // Render Relay mode never attempts a direct resolve — preload the
    // relay stream straight away instead.
    if (!shouldAttemptDirectResolve(getSettingsSnapshot().playbackSourceMode)) {
      element.src = streamUrl(track.videoId);
      element.load();
      return;
    }
    // Main Server first (see remoteSourceFor): warm the exact leg the
    // player will prime with, not a fallback.
    element.src = invidiousStreamUrl(track.videoId);
    element.load();
  }, [buildNext, repeat]);

  const previous = useCallback(() => {
    abortCrossfade();
    const audio = audioRef.current;
    if (audio && audio.currentTime > 3) {
      seek(0);
      return;
    }
    if (!history.length) {
      seek(0);
      return;
    }
    const [last, ...rest] = history;
    setHistory(rest);
    setError(null);
    setMeta(null);
    positionRef.current = 0;
    setCurrentTime(0);
    setElementDuration(0);
    resumeRef.current = null;
    setCurrent(last!);
  }, [history, seek, abortCrossfade]);

  /**
   * Crossfade — the real overlap between two tracks (Phase 2).
   *
   * When the outgoing track has `crossfadeSeconds` left, the next track
   * (from `buildNext`, same pick the natural advance would make) starts
   * on the *other* element at volume 0, and the two volumes ramp in an
   * equal-power curve (`crossfadeGains`) until the incoming track owns
   * the sound — then the player adopts the incoming element as the
   * active one (`audioRef` swaps) and the queue advances as if `next()`
   * had run. The outgoing element becomes the spare for the next fade.
   *
   * Only automatic advances fade: a manual skip goes through
   * `playTrack`, which aborts any fade first. Repeat-one never fades
   * (same song), and an end-of-track sleep timer wins over the fade
   * (fade-and-pause instead). A sleep fade that starts mid-fade aborts
   * it, and a fade that cannot get its incoming track ready before the
   * outgoing ends aborts back into the normal end-of-song advance —
   * a failed fade is silence-free by construction, never a stuck queue.
   */
  const beginCrossfade = useCallback(
    (track: Track, rest: Track[] | null) => {
      const seconds = audioSettings.crossfadeSeconds;
      if (seconds <= 0 || crossfadeRef.current) return;
      if (repeat === 'one') return;
      // Speech does not crossfade: an episode on either side of the
      // boundary advances cleanly instead, and the watchdog handles it.
      if (isPodcastTrack(track) || isPodcastTrack(current)) return;
      const timerState = sleepTimerRef.current;
      if (timerState?.status === 'fading') return;
      if (timerState?.status === 'counting' && timerState.option === 'end-of-track') return;
      const outgoing = audioRef.current;
      const outgoingTrack = current;
      if (!outgoing || outgoing.paused || !outgoingTrack) return;
      const incoming =
        activeElementIndexRef.current === 0
          ? spareAudioRef.current
          : renderedAudioRef.current;
      if (!incoming || incoming === outgoing) return;

      const source =
        localAssetSource(track.videoId) ??
        cachedStreamSource(track.videoId) ??
        remoteSourceFor(track.videoId);
      if (source.kind === 'stream') void fillStreamCache(track.videoId);

      // Block the end-of-song watchdog for the outgoing track: it would
      // otherwise advance the queue a beat before the fade finishes and
      // the fade would adopt a track the queue already left.
      trackEndedRef.current = true;
      crossfadeArmedRef.current = track.videoId;

      incoming.volume = 0;
      applySpeedTo(incoming);
      incoming.src = source.url;
      incoming.load();
      const attempt = incoming.play();
      if (attempt) {
        attempt.catch(() => {
          // The incoming track cannot start at all — hand the ending
          // back to the watchdog instead of fading into silence.
          abortCrossfade();
        });
      }
      // No stall watchdog here: it keys off `sourceRef`, which still
      // names the outgoing track until adoption. The readiness wait
      // above is the stall guard for the fade, and the load effect arms
      // the watchdog for the adopted track once the swap lands.

      const fade = {
        from: outgoing,
        to: incoming,
        track,
        outgoing: outgoingTrack,
        rest,
        startedAt: Date.now(),
        timer: 0,
      };
      crossfadeRef.current = fade;

      // Wait for the incoming track to be actually audible before the
      // ramp starts; a stream that never delivers a first byte aborts
      // back to the normal advance instead of fading the outgoing out
      // under a silent incoming track.
      const waitForReady = () => {
        if (crossfadeRef.current !== fade) return;
        if (fade.from.ended) {
          abortCrossfade();
          return;
        }
        if (fade.to.readyState >= 3 || !fade.to.paused) {
          startRamp();
          return;
        }
        if (Date.now() - fade.startedAt > 3000) {
          abortCrossfade();
          return;
        }
        window.setTimeout(waitForReady, 100);
      };

      const startRamp = () => {
        if (crossfadeRef.current !== fade) return;
        fade.startedAt = Date.now();
        fade.timer = window.setInterval(() => {
          if (crossfadeRef.current !== fade) return;
          // A sleep fade starting mid-crossfade owns the volume now.
          if (sleepTimerRef.current?.status === 'fading') {
            abortCrossfade();
            return;
          }
          // The incoming track must actually be sounding before the
          // swap — a play() rejected outside a gesture (autoplay policy)
          // would otherwise adopt a paused element and strand the queue
          // on a "playing" track that never sounds. Retry the play each
          // tick; if the outgoing track already ended and the incoming
          // one still will not start, give up and let the normal
          // end-of-song advance run (abort does that when `from` ended).
          if (fade.to.paused) {
            const retryAttempt = fade.to.play();
            if (retryAttempt) retryAttempt.catch(() => abortCrossfade());
            if (fade.from.ended && Date.now() - fade.startedAt > 2000) {
              abortCrossfade();
            }
            return;
          }
          const elapsed = Date.now() - fade.startedAt;
          const progress = elapsed / (seconds * 1000);
          // The outgoing track ended mid-fade (short song, slow stream):
          // finish the swap now instead of ramping past the silence.
          if (fade.from.ended || progress >= 1) {
            adoptCrossfade(fade);
            return;
          }
          const gains = crossfadeGains(progress);
          fade.from.volume = gains.from;
          fade.to.volume = gains.to;
        }, 100);
      };

      // The swap: the incoming element becomes the player. The graph
      // moves with it (same filters, new source node), the queue
      // advances exactly as `next()` would, and the load effect sees
      // the adoption ref and does NOT re-point the element — the song
      // is already playing on it.
      const adoptCrossfade = (done: typeof fade) => {
        window.clearInterval(done.timer);
        crossfadeRef.current = null;
        done.from.pause();
        done.from.volume = 1;
        done.to.volume = 1;
        activeElementIndexRef.current =
          activeElementIndexRef.current === 0 ? 1 : 0;
        audioRef.current = done.to;
        audioEngineRef.current?.retarget(done.to);
        adoptedRef.current = { videoId: done.track.videoId, source };
        setHistory((previousHistory) =>
          [done.outgoing, ...previousHistory].slice(0, HISTORY_LIMIT),
        );
        if (done.rest) setQueue(done.rest);
        setError(null);
        setMeta(null);
        positionRef.current = 0;
        setCurrentTime(0);
        setElementDuration(done.to.duration || 0);
        resumeRef.current = null;
        trackEndedRef.current = false;
        setCurrent(done.track);
      };

      waitForReady();
    },
    [
      audioSettings.crossfadeSeconds,
      repeat,
      current,
      applySpeedTo,
      abortCrossfade,
    ],
  );

  /**
   * Phase 6 — set the shuffle mode. Enabling from off snapshots the
   * queue's plain order first; plain shuffle Fisher-Yates it, smart
   * shuffle reorders it with the artist-spread + weights. Switching
   * between the two on-modes reorders again and keeps the snapshot.
   * Turning it off restores the plain order (tracks added while
   * shuffled land at the end, in the order they were added).
   */
  const setShuffleMode = useCallback(
    (mode: ShuffleMode) => {
      if (mode === shuffleMode) return;
      if (mode === 'off') {
        const snapshot = preShuffleOrderRef.current;
        preShuffleOrderRef.current = null;
        if (snapshot) {
          setQueue((currentQueue) => restorePlainOrder(currentQueue, snapshot));
        }
      } else {
        if (shuffleMode === 'off') {
          setQueue((currentQueue) => {
            preShuffleOrderRef.current = currentQueue.map((track) => track.videoId);
            return currentQueue;
          });
        }
        if (mode === 'shuffle') {
          setQueue((currentQueue) => shuffled(currentQueue));
        } else {
          const weights = currentWeights();
          setQueue((currentQueue) => smartShuffleOrder(currentQueue, weights));
        }
      }
      setShuffleModeState(mode);
    },
    [shuffleMode, currentWeights],
  );

  /** Cycle off → shuffle → smart shuffle → off (the transport button). */
  const toggleShuffle = useCallback(() => {
    setShuffleMode(nextShuffleMode(shuffleMode));
  }, [shuffleMode, setShuffleMode]);

  const cycleRepeat = useCallback(() => {
    setRepeat((value) => (value === 'off' ? 'all' : value === 'all' ? 'one' : 'off'));
  }, []);

  // Stable handles for the tray bridge (registered once, called anytime).
  const togglePlayRef = useRef(togglePlay);
  const nextRef = useRef(next);
  useEffect(() => {
    togglePlayRef.current = togglePlay;
    nextRef.current = () => next();
  });

  // ── Source loading (offline first) ──────────────────────────────────────

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return undefined;

    if (!current) {
      abortCrossfade();
      audio.removeAttribute('src');
      audio.load();
      setIsPlaying(false);
      setPlaybackSource(null);
      tapPrimeRef.current = null;
      return undefined;
    }

    let cancelled = false;
    setBuffering(true);
    setBuffered(0);

    // Podcast resume: a saved position from an earlier session picks
    // the episode up where it stopped (a finished episode was already
    // cleared by the progress saver, so this never replays the end).
    if (resumeRef.current === null && isPodcastTrack(current)) {
      const saved = getEpisodeProgressSync(current.videoId);
      if (
        saved &&
        saved.positionSecs > 10 &&
        !isEpisodeFinished(saved.positionSecs, saved.durationSecs)
      ) {
        resumeRef.current = saved.positionSecs;
      }
    }

    const load = async () => {
      // Offline first, same chain as the WebView: the asset protocol where
      // one exists, the IndexedDB blob where it doesn't (browser / iOS),
      // the live stream only when the song is not on the device at all.
      // The live stream itself is direct InnerTube first (a URL resolved
      // earlier this session) and the Render relay second — see
      // `remoteSourceFor` and the background swap below — unless the
      // Settings playback-source mode says otherwise (Render Relay mode
      // never attempts direct; YouTube Music mode falls back to the
      // relay on the web, where browsers block direct).
      //
      // The live stream starts SYNCHRONOUSLY (no await before play()): the
      // IndexedDB blob lookup is async, and awaiting it first lets the
      // tap's user gesture expire, so the browser rejects play() with
      // NotAllowedError ("Playback was blocked by the system"). The blob is
      // still checked in the background — if one is found and the stream
      // has not started yet, the element swaps to it.
      let local = localAssetSource(current.videoId);
      if (!local) local = cachedStreamSource(current.videoId);
      // Podcast episodes play their enclosure straight from the
      // publisher's feed (see the playTrack prime above) — never the
      // music ladder, never the direct-resolve swap below (that leg is
      // `stream`-only), and never the stream cache fill. Audiobook
      // chapters are the same, with kind `'audiobook'` so the badge
      // reads "Audiobook".
      const podcast = audiobookSourceFor(current) ?? podcastSourceFor(current);
      // Remote leg: a cached direct URL first, the Render relay otherwise
      // (see `remoteSourceFor`). The direct resolve itself runs below, in
      // the background, when the relay was picked.
      // A crossfade adoption already has this track playing on the
      // element: the adopted source wins over a freshly computed one —
      // the direct resolve may have landed a better URL between the fade
      // start and the swap, and chasing it would restart the song the
      // fade just delivered. The element keeps the adopted URL; the
      // better URL is picked up for the *next* track, as usual.
      const adoption = adoptedRef.current;
      const adopted =
        adoption !== null &&
        adoption.videoId === current.videoId &&
        !audio.error &&
        (adoption.source.url === (local ?? remoteSourceFor(current.videoId)).url ||
          !audio.paused);
      if (adopted && adoption) adoptedRef.current = null;
      const source: AudioSource = adopted && adoption ? adoption.source : (local ?? podcast ?? remoteSourceFor(current.videoId));
      if (cancelled) return;
      sourceRef.current = source;
      setPlaybackSource(playbackSourceForAudioSource(source));
      if (source.kind === 'stream') void fillStreamCache(current.videoId);
      // If playTrack already primed this exact source inside the tap
      // gesture, do NOT re-set src/load/play here — that would restart the
      // stream and throw away the gesture that iOS Safari requires. Only
      // (re)load when the element is not already on this source (e.g. an
      // auto-advance with no tap, or a source change).
      // The check is the tap-prime ref, NOT audio.currentSrc: Safari
      // updates currentSrc asynchronously after load(), so it can still
      // read "" (or the previous song) when this effect runs — and the
      // old currentSrc guard then re-played OUTSIDE the gesture, which
      // iOS rejects with NotAllowedError ("Playback was blocked by the
      // system") and aborts the primed play. The ref is consumed on a
      // match so one prime covers exactly one effect run.
      const primedByTap =
        matchesTapPrime(tapPrimeRef.current, current.videoId, source.url) &&
        !audio.error;
      if (primedByTap) tapPrimeRef.current = null;
      const alreadyPrimed = primedByTap || adopted;
      if (!alreadyPrimed) {
        audio.src = source.url;
        audio.load();
        const attempt = audio.play();
        if (attempt) {
          attempt.catch((playError: DOMException) => {
            const message = playRejectionMessage(playError, labelForAudioSource(source));
            if (message) {
              setBuffering(false);
              // Surface the rejection reason (NotAllowedError = autoplay /
              // gesture gate, anything else = the source failed to load)
              // instead of swallowing it — the banner is the only place
              // the cause becomes visible. An AbortError means a new load
              // interrupted this play, so it shows nothing: the load that
              // interrupted it owns the error now.
              setError(message);
            }
          });
        }
        if (isRemoteSource(source)) armWatchdog(source);
      } else if (adopted && isRemoteSource(source)) {
        // The adopted track never got its stall watchdog (the fade arms
        // none — see beginCrossfade), so arm it here against the source
        // the element is actually on.
        armWatchdog(source);
      }
      // Background blob check: only swap to the downloaded copy when the
      // stream has not started yet (still at 0 and not playing), so a
      // playing stream is never interrupted. Never swap while a tap-prime
      // is in flight for this track: the swap awaits IndexedDB, then
      // re-sets src/load and calls play() outside the gesture — which
      // would abort the primed stream and strand the song paused.
      if (!local && !isTauri && !primedByTap) {
        try {
          const blob = await localBlobSource(current.videoId);
          if (
            blob &&
            !cancelled &&
            sourceRef.current === source &&
            audio.paused &&
            audio.currentTime === 0
          ) {
            sourceRef.current = blob;
            setPlaybackSource(playbackSourceForAudioSource(blob));
            audio.src = blob.url;
            audio.load();
            const blobAttempt = audio.play();
            if (blobAttempt) blobAttempt.catch(() => setBuffering(false));
          }
        } catch {
          /* stream keeps playing — the blob was only an offline bonus */
        }
      }
      // Background direct-InnerTube swap: when the relay was picked above
      // (no cached direct URL yet), resolve one now and swap to it — same
      // guard as the blob swap, so a playing stream is never interrupted
      // and a tap-prime is never aborted by a play() outside the gesture.
      // A failed resolve (CORS-blocked browser, bot-checked video) leaves
      // the relay stream playing, exactly as today; the resolve latches
      // "direct unavailable" for the session after a transport-level
      // failure, so later songs skip straight to the relay. Render Relay
      // mode skips this entirely — it never attempts a direct resolve.
      if (
        source.kind === 'stream' &&
        source.url !== invidiousStreamUrl(current.videoId) &&
        !primedByTap &&
        shouldAttemptDirectResolve(getSettingsSnapshot().playbackSourceMode)
      ) {
        const direct = await resolveDirectStreamUrl(current.videoId);
        if (
          direct &&
          !cancelled &&
          sourceRef.current === source &&
          audio.paused &&
          audio.currentTime === 0
        ) {
          const directSource: AudioSource = { url: direct.url, kind: 'innertube' };
          sourceRef.current = directSource;
          setPlaybackSource(playbackSourceForAudioSource(directSource));
          audio.src = direct.url;
          audio.load();
          const directAttempt = audio.play();
          if (directAttempt) directAttempt.catch(() => setBuffering(false));
          armWatchdog(directSource);
        }
        // The resolve also answered the video question for this track —
        // record it even when the swap above did not run (the song is
        // already playing on the relay), so the Watch button knows.
        // A failed resolve records nothing: unknown stays unknown, and
        // the Watch button then tries the embed fallback.
        if (direct && !cancelled) noteDirectVideo(current.videoId, direct);
      }
    };
    void load();

    return () => {
      cancelled = true;
      clearWatchdog();
      // No removeAttribute('src') here: playTrack primes the element inside
      // the tap gesture, and this cleanup runs when the effect re-runs for
      // the new track — detaching would wipe the primed source before it
      // plays. Setting the new src in the next effect run already stops
      // the old one; the `!current` branch above handles stopping when
      // playback ends entirely.
    };
  }, [current?.videoId]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Local cover for downloaded songs ─────────────────────────────────────

  // A download stores the best cover that existed at save time (usually the
  // maxresdefault JPEG). The player surfaces paint that file instead of the
  // CDN chain behind `track.artwork`, which walks down to `sddefault`
  // whenever `maxresdefault` is missing — and it costs no network at all.
  // The data URL is cached per song (`localArtworkDataUrl`), so revisits are
  // instant; a song without artwork keeps the CDN chain untouched.
  useEffect(() => {
    const videoId = current?.videoId;
    if (!videoId || !isDownloaded(videoId)) return undefined;
    let alive = true;
    void localArtworkDataUrl(videoId)
      .then((url) => {
        if (!alive || !url) return;
        setCurrent((track) =>
          track && track.videoId === videoId && track.artwork !== url
            ? { ...track, artwork: url }
            : track,
        );
      })
      .catch(() => {
        /* unreadable file — the CDN chain stays the cover */
      });
    return () => {
      alive = false;
    };
  }, [current?.videoId]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Enriched metadata + related songs ───────────────────────────────────

  useEffect(() => {
    const videoId = current?.videoId;
    if (!videoId) {
      setMeta(null);
      return undefined;
    }
    // Podcast episodes have no `/browsing/track` payload and no lyrics
    // to fetch — the feed already carries everything the player shows.
    if (isPodcastTrack(current)) {
      setMeta(null);
      return undefined;
    }
    let cancelled = false;
    const provider: LyricsProvider = lyricsProvider || 'auto';

    const mergeLocal = async (payload: TrackMeta | null): Promise<TrackMeta | null> => {
      try {
        const local = await localLyrics(videoId);
        if (local && !payload?.lyrics?.synced && !payload?.lyrics?.unsynced) {
          return { ...(payload ?? { videoId }), lyrics: local };
        }
      } catch {
        /* offline lyrics are a bonus */
      }
      return payload;
    };

    const fetchRemote = (): void => {
      fetchTrackMeta(videoId, provider)
        .then(async (payload) => {
          if (cancelled) return;
          setMeta(await mergeLocal(payload));
        })
        .catch(async () => {
          // No network (or server down): fall back to what the download kept.
          if (cancelled) return;
          try {
            const local = await localLyrics(videoId);
            if (local) setMeta({ videoId, lyrics: local });
          } catch {
            /* metadata is optional, playback continues without it */
          }
        });
    };

    // A downloaded song already carries its own cover and lyrics: the
    // payload is built straight from those and `/browsing/track` is never
    // asked over the network. Only a download *without* a lyrics file falls
    // back to the server — the one case where the network is the only place
    // the lyrics are still left.
    if (isDownloaded(videoId)) {
      void (async () => {
        let lyrics: TrackLyrics | null = null;
        try {
          lyrics = await localLyrics(videoId);
        } catch {
          /* read failure counts as "nothing stored" */
        }
        if (cancelled) return;
        if (!lyrics) {
          fetchRemote();
          return;
        }
        let thumb: string | null = null;
        try {
          thumb = await localArtworkDataUrl(videoId);
        } catch {
          /* the lyrics alone already spare the round trip */
        }
        if (cancelled) return;
        setMeta({
          videoId,
          title: current?.title,
          album: current?.albumName,
          thumbnails: thumb ? [{ url: thumb, width: 512, height: 512 }] : undefined,
          lyrics,
        });
      })();
      return () => {
        cancelled = true;
      };
    }

    fetchRemote();
    return () => {
      cancelled = true;
    };
  }, [current?.videoId, lyricsProvider]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const videoId = current?.videoId;
    if (!videoId) {
      setRelated([]);
      setRelatedFor(null);
      return undefined;
    }
    // No related-songs station for episodes — the queue is the show's
    // own episode list, set by the Podcasts page.
    if (isPodcastTrack(current)) {
      setRelated([]);
      setRelatedFor(videoId);
      return undefined;
    }
    let cancelled = false;
    apiGet(`/browsing/related/${videoId}`, { limit: 25 })
      .then((payload) => {
        if (cancelled) return;
        const tracks = normalizeList(payload?.tracks).filter(
          (track) => track.videoId !== videoId,
        );
        setRelated(tracks);
        setRelatedFor(videoId);
      })
      .catch(() => {
        if (cancelled) return;
        setRelated([]);
        setRelatedFor(videoId);
      });
    return () => {
      cancelled = true;
    };
  }, [current?.videoId]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── System media controls (macOS Now Playing, Control Center, …) ───────
  useMediaSession({
    audioRef,
    current,
    meta,
    isPlaying,
    onPrevious: previous,
    onNext: () => next(),
    onSeek: seek,
  });

  // ── Local home library: recent plays + suggested songs ─────────────────

  // Every song that starts playing becomes part of the "recently played" row.
  useEffect(() => {
    if (current) recordPlay(current);
  }, [current?.videoId]); // eslint-disable-line react-hooks/exhaustive-deps

  // The first 10 related songs of the playing track feed the suggestion pool.
  useEffect(() => {
    if (!relatedFor || !related.length) return;
    addSuggestions(related.slice(0, 10));
  }, [relatedFor]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Audio element events ────────────────────────────────────────────────

  /**
   * The single end-of-song entry point, shared by the element's `ended` event
   * and the `timeupdate` watchdog below. Guarded so one song never advances
   * twice (the watchdog can fire a beat before the element's own `ended`).
   */
  const handleTrackEnded = useCallback(() => {
    if (trackEndedRef.current) return;
    trackEndedRef.current = true;
    // Sleep timer, end-of-track mode: this is the ONLY end-of-track
    // detection — the shared entry point for the element's `ended` event
    // and the `timeupdate` watchdog (see `utils/sleepTimer.ts`,
    // `onSleepTrackEnded`). It runs before repeat / queue logic, so the
    // fade-and-pause replaces advancing (and beats repeat-one).
    if (sleepTimer.status === 'counting' && sleepTimer.option === 'end-of-track') {
      const { event } = onSleepTrackEnded(sleepTimer, Date.now());
      if (event === 'fade') beginSleepFade();
      return;
    }
    if (repeat === 'one') {
      seek(0); // rewinds and re-arms the watchdog for the replayed song
      const attempt = audioRef.current?.play();
      if (attempt) attempt.catch(() => {});
      return;
    }
    next(true);
  }, [next, repeat, seek, sleepTimer, beginSleepFade]);

  /**
   * Source fallback chain: local file (asset) → local file (blob) → stream
   * → other server's stream.
   *
   * Only when every step failed does the error become visible — a WebView
   * that refuses the asset protocol simply plays the blob instead, and a
   * deleted local file falls back to the server.
   */
  const handleError = useCallback(async () => {
    const videoId = current?.videoId;
    if (!videoId) return;
    const audio = audioRef.current;
    const source = sourceRef.current;
    if (!audio || !source) return;
    // Capture the element's state NOW, synchronously: every retry and
    // fallback below calls audio.load(), which clears audio.error, so by
    // the time the probe at the end runs the original code is gone and
    // the banner can only say "no error". The code that fired this event
    // is the cause; the probe only tells us whether the server is up.
    const errorCode = audio.error?.code ?? null;
    const errorNet = audio.networkState;
    const errorReady = audio.readyState;
    const errorSrc = audio.currentSrc;
    // Stale error from a source the player already left: rapid switching
    // tears the old load down (the cleanup empties the `src` attribute) and
    // an error event from that teardown arrives after the new track's
    // source was set — it belongs to the past and must not touch this song.
    if (audio.getAttribute('src') !== source.url) return;

    // The timer for this source is stale now that it errored; each branch
    // below re-arms it for the source it sets.
    clearWatchdog();

    if (source.kind === 'asset') {
      try {
        const blob = await localBlobSource(videoId);
        if (blob && audio) {
          sourceRef.current = blob;
          setPlaybackSource(playbackSourceForAudioSource(blob));
          setBuffering(true);
          audio.src = blob.url;
          audio.load();
          const attempt = audio.play();
          if (attempt) attempt.catch(() => setBuffering(false));
          return;
        }
      } catch {
        /* fall through to the stream */
      }
    }

    // Only asset/blob fall back to the stream here.
    if (source.kind === 'asset' || source.kind === 'blob') {
      try {
        const url = streamUrl(videoId);
        if (audio) {
          const streamSource: AudioSource = { url, kind: 'stream' };
          sourceRef.current = streamSource;
          setPlaybackSource(playbackSourceForAudioSource(streamSource));
          setBuffering(true);
          audio.src = url;
          audio.load();
          const attempt = audio.play();
          if (attempt) attempt.catch(() => setBuffering(false));
          armWatchdog(streamSource);
          return;
        }
      } catch {
        /* fall through to the error below */
      }
    }

    // A direct InnerTube URL failed (CDN 403, expired URL): fall back to
    // the Render relay, which resolves the same song server-side. The
    // 'stream' branch below then owns the retry + other-server fallback,
    // so a dead direct URL walks the same chain as a dead relay stream.
    if (source.kind === 'innertube') {
      try {
        const url = streamUrl(videoId);
        if (audio) {
          const streamSource: AudioSource = { url, kind: 'stream' };
          sourceRef.current = streamSource;
          setPlaybackSource(playbackSourceForAudioSource(streamSource));
          setBuffering(true);
          audio.src = url;
          audio.load();
          const attempt = audio.play();
          if (attempt) attempt.catch(() => setBuffering(false));
          armWatchdog(streamSource);
          return;
        }
      } catch {
        /* fall through to the error below */
      }
    }

    if (source.kind === 'stream') {
      // Latch a failed Carmen server leg so the next songs skip it
      // instead of paying its stall again (old-code regionals hang 51s).
      if (isServerStreamUrl(source.url)) recordLegFailure(source.url);
      // The primary stream failed: try the other server before giving up.
      // A song plays when it is in EITHER server's cache (the demo's large
      // cache or our own Telegram cache). The guard keeps a failed fallback
      // from looping back onto itself.
      //
      // First, retry the SAME primary once: the first attempt can fail
      // while our server is still fetching the file (Telegram download on
      // a cold disk), and by the retry the file is on disk and serves fast.
      // Only if the retry also fails do we fall back to the other server.
      const fallback = streamFallbackUrl(videoId);
      const retried =
        source.url !== streamUrl(videoId) ||
        (source as { stalled?: boolean }).stalled === true ||
        (sourceRef.current === source && (source as { retried?: boolean }).retried);
      if (!retried) {
        try {
          if (audio) {
            sourceRef.current = { url: source.url, kind: 'stream', retried: true } as typeof source;
            // Same server, same label — re-assert it so a retry can never
            // leave the badge on a source the element already left.
            setPlaybackSource(playbackSourceForAudioSource(source));
            setBuffering(true);
            audio.src = source.url;
            audio.load();
            const attempt = audio.play();
            if (attempt) attempt.catch(() => setBuffering(false));
            if (sourceRef.current) armWatchdog(sourceRef.current);
            return;
          }
        } catch {
          /* fall through to the demo fallback below */
        }
      }
      // Both Carmen servers failed: last resort is the public Invidious
      // backup (direct itag-140 AAC, no Carmen server in the path).
      const backup = invidiousStreamUrl(videoId);
      const fallbackLatched = !!fallback && isLegLatched(fallback);
      if (
        (source.url === fallback || !fallback || fallbackLatched) &&
        source.url !== backup
      ) {
        try {
          if (audio) {
            const backupSource: AudioSource = { url: backup, kind: 'stream' };
            sourceRef.current = backupSource;
            setPlaybackSource(playbackSourceForAudioSource(backupSource));
            setBuffering(true);
            audio.src = backup;
            audio.load();
            const attempt = audio.play();
            if (attempt) attempt.catch(() => setBuffering(false));
            armWatchdog(backupSource);
            return;
          }
        } catch {
          /* fall through to the error below */
        }
      }
      if (source.url === backup) {
        // Main Server failed: fall back to the Carmen servers.
        try {
          if (audio) {
            const primarySource: AudioSource = { url: streamUrl(videoId), kind: 'stream' };
            sourceRef.current = primarySource;
            setPlaybackSource(playbackSourceForAudioSource(primarySource));
            setBuffering(true);
            audio.src = primarySource.url;
            audio.load();
            const attempt = audio.play();
            if (attempt) attempt.catch(() => setBuffering(false));
            armWatchdog(primarySource);
            return;
          }
        } catch {
          /* fall through to the error below */
        }
      }
      if (fallback && source.url === streamUrl(videoId)) {
        try {
          if (audio) {
            const fallbackSource: AudioSource = { url: fallback, kind: 'stream' };
            sourceRef.current = fallbackSource;
            setPlaybackSource(playbackSourceForAudioSource(fallbackSource));
            setBuffering(true);
            audio.src = fallback;
            audio.load();
            const attempt = audio.play();
            if (attempt) attempt.catch(() => setBuffering(false));
            armWatchdog(fallbackSource);
            return;
          }
        } catch {
          /* fall through to the error below */
        }
      }
    }

    setBuffering(false);
    setIsPlaying(false);

    // The chain gave up: say plainly that the song could not be loaded
    // and name the source that failed (see playbackErrors) — never "the
    // system blocked it": a resolve failure is a load failure. The probe
    // tests the primary stream server, so when IT answers 502 the
    // failure belongs to it and it is named with its status; when it
    // answers fine the element itself failed on the source it was on.
    const probeUrl = streamUrl(videoId);
    let probe: { ok: boolean; status: number } | null = null;
    try {
      // The probe must never pull the audio itself: a one-byte range keeps
      // the body tiny, and the stream is cancelled outright when the server
      // answers with the whole file anyway (a plain GET here used to buffer
      // entire songs during error storms — several MB each, one per failed
      // track switch, which is what an iOS Safari tab dies of).
      const response = await fetch(probeUrl, {
        method: 'GET',
        cache: 'no-store',
        headers: { Range: 'bytes=0-1' },
      });
      probe = { ok: response.ok, status: response.status };
      if (response.ok) void response.body?.cancel().catch(() => {});
    } catch {
      /* probe never answered — the message names the primary server */
    }
    setError(
      loadFailureMessage({
        sourceLabel: labelForAudioSource(source),
        primaryLabel: labelForStreamUrl(probeUrl),
        probeApplies: source.kind === 'stream' || source.kind === 'innertube',
        probe,
        errorCode,
        networkState: errorNet,
        readyState: errorReady,
        hadSource: !!errorSrc,
      }),
    );
  }, [current?.videoId]); // eslint-disable-line react-hooks/exhaustive-deps

  // The stall watchdog fires long after render, so it calls the latest
  // handleError through a ref instead of closing over a stale one.
  useEffect(() => {
    handleErrorRef.current = handleError;
  });

  // Same for the crossfade abort path, which may need the latest
  // handleTrackEnded after the outgoing element ends mid-fade.
  useEffect(() => {
    handleTrackEndedRef.current = handleTrackEnded;
  });

  const dismissError = useCallback(() => setError(null), []);


  /**
   * Wait until the server has finished caching *videoId* (see the download
   * pipeline): a download of the song that is streaming right now picks the
   * finished file up instead of opening a second live stream.
   *
   * It always resolves — the file landed, the buffer filled, playback moved
   * on, the player errored, twelve seconds passed without progress, or the
   * minute expired.
   */
  const waitForCache = useCallback(async (videoId: string) => {
    const token = encodeURIComponent(videoId);
    const deadline = Date.now() + 60_000;
    const STALL_LIMIT = 12_000;
    let unreachable = 0;
    let lastEnd = -1;
    let lastChangeAt = Date.now();
    let sawWholeBuffer = false;

    while (Date.now() < deadline) {
      let cached = false;
      try {
        const payload = await apiGet('/stream/status', { vidId: videoId });
        cached = Boolean(payload?.cached);
        unreachable = 0;
      } catch {
        unreachable += 1;
        if (unreachable >= 3) return;
      }
      if (cached) return;
      if (sawWholeBuffer) return;

      const audio = audioRef.current;
      if (!audio || !audio.src || !audio.src.includes(`vidId=${token}`)) return;
      if (audio.error || audio.ended) return;

      const end = bufferedEnd(audio);
      const whole =
        Number.isFinite(audio.duration) && audio.duration > 0 && end >= audio.duration - 0.5;

      if (whole) {
        sawWholeBuffer = true;
      } else if (end > lastEnd + 0.2) {
        lastEnd = end;
        lastChangeAt = Date.now();
      }

      if (Date.now() - lastChangeAt > STALL_LIMIT) return;

      await wait(750);
    }
  }, []);

  const value = useMemo<PlayerContextValue>(
    () => ({
      audioRef,
      current,
      meta,
      queue,
      history,
      related,
      relatedFor,
      isPlaying,
      buffering,
      playbackSource,
      videoMode,
      videoAvailable,
      videoLoading,
      videoError,
      videoUrl,
      videoPiPActive,
      videoElementRef,
      enterVideoMode,
      exitVideoMode,
      toggleVideoPiP,
      setVideoPiPActive,
      error,
      dismissError,
      retry,
      shuffle,
      shuffleMode,
      setShuffleMode,
      radio,
      startRadio,
      stopRadio,
      repeat,
      sheetOpen,
      setSheetOpen,
      playTrack,
      playAll,
      addToQueue,
      playNext,
      removeFromQueue,
      reorderQueue,
      clearQueue,
      togglePlay,
      next,
      previous,
      seek,
      toggleShuffle,
      cycleRepeat,
      waitForCache,
    }),
    [
      current,
      meta,
      queue,
      history,
      related,
      relatedFor,
      isPlaying,
      buffering,
      playbackSource,
      videoMode,
      videoAvailable,
      videoLoading,
      videoError,
      videoUrl,
      videoPiPActive,
      enterVideoMode,
      exitVideoMode,
      toggleVideoPiP,
      error,
      dismissError,
      retry,
      shuffle,
      shuffleMode,
      setShuffleMode,
      radio,
      startRadio,
      stopRadio,
      repeat,
      sheetOpen,
      playTrack,
      playAll,
      addToQueue,
      playNext,
      removeFromQueue,
      reorderQueue,
      clearQueue,
      togglePlay,
      next,
      previous,
      seek,
      toggleShuffle,
      cycleRepeat,
      waitForCache,
    ],
  );

  /**
   * The song's *real* length, sourced from metadata — never from the bytes on
   * the wire. `/browsing/track`'s `duration_seconds` is authoritative: the m4a
   * served by `/stream` may carry no duration tag at all, or a corrupted /
   * doubled container that claims far more than the true length. The audio
   * element's own duration is the last-resort fallback only.
   */
  const duration =
    current?.durationSeconds || meta?.duration_seconds || elementDuration || 0;

  /** The per-tick position value, kept apart from the stable one above. */
  const playhead = useMemo<PlayheadContextValue>(
    () => ({ currentTime, duration, buffered }),
    [currentTime, duration, buffered],
  );

  /** Sleep-timer value: ticks once a second, subscribed to only by the menu. */
  const sleepTimerValue = useMemo<SleepTimerContextValue>(
    () => ({ timer: sleepTimer, remainingMs: sleepRemainingMs, setSleepTimer }),
    [sleepTimer, sleepRemainingMs, setSleepTimer],
  );

  /** Audio-settings value: subscribed to only by the audio panel. */
  const audioSettingsValue = useMemo<AudioSettingsContextValue>(
    () => ({
      settings: audioSettings,
      graphStatus,
      setEqPreset,
      setEqGain,
      setEqEnabled,
      setSpeed,
      setPreservePitch,
      setReverbEnabled,
      setReverbAmount,
      setCrossfadeSeconds,
    }),
    [
      audioSettings,
      graphStatus,
      setEqPreset,
      setEqGain,
      setEqEnabled,
      setSpeed,
      setPreservePitch,
      setReverbEnabled,
      setReverbAmount,
      setCrossfadeSeconds,
    ],
  );

  /**
   * The `<audio>` handlers, shared by both elements. Every handler
   * ignores events from the element that is not currently active —
   * during a crossfade both elements play, and the incoming one's
   * timeupdate / pause / ended must not drive the playhead, the
   * watchdog or the playing state. The one exception is `onError`: an
   * incoming element that errors aborts the fade instead of running
   * the fallback chain against the outgoing track.
   */
  const isActiveElement = (element: HTMLAudioElement): boolean =>
    element === audioRef.current;

  const onAudioPlay = (event: SyntheticEvent<HTMLAudioElement>) => {
    if (!isActiveElement(event.currentTarget)) return;
    setIsPlaying(true);
  };

  const onAudioPause = (event: SyntheticEvent<HTMLAudioElement>) => {
    if (!isActiveElement(event.currentTarget)) return;
    setIsPlaying(false);
  };

  const onAudioPlaying = (event: SyntheticEvent<HTMLAudioElement>) => {
    if (!isActiveElement(event.currentTarget)) return;
    clearStall();
    const source = sourceRef.current;
    if (source) clearLegLatch(source.url);
    // The Backup leg fetched this song from the phone's own IP — the
    // one path datacenter bot-checks cannot block. Upload those bytes
    // so the server caches them (disk + Telegram) for the next play.
    if (source && current && isBackupStreamUrl(source.url)) {
      void uploadFetchedAudioToCache(current.videoId, source.url);
    }
  };

  const onAudioWaiting = (event: SyntheticEvent<HTMLAudioElement>) => {
    if (!isActiveElement(event.currentTarget)) return;
    flagStall();
  };

  const onAudioCanPlay = (event: SyntheticEvent<HTMLAudioElement>) => {
    if (!isActiveElement(event.currentTarget)) return;
    clearStall();
  };

  const onAudioProgress = (event: SyntheticEvent<HTMLAudioElement>) => {
    if (!isActiveElement(event.currentTarget)) return;
    syncBuffered();
  };

  const onAudioTimeUpdate = (event: SyntheticEvent<HTMLAudioElement>) => {
    const element = event.currentTarget;
    if (!isActiveElement(element)) return;
    positionRef.current = element.currentTime;
    setCurrentTime(element.currentTime);
    syncBuffered();
    // The muted native video rides this tick (plus the 1s interval
    // backstop) — the playhead is the clock it is trimmed onto.
    syncVideoElement();
    // ── End-of-song watchdog ─────────────────────────────────────
    // The m4a served by `/stream` can carry a corrupted / doubled
    // container that claims more duration than the true song, so the
    // element's own `ended` never fires at the metadata length — the
    // song just "keeps running" into silence. `duration_seconds` is
    // authoritative, so once the playhead reaches it, run the same
    // end-of-song logic. Well short of the end the guard re-arms, so a
    // rewind (repeat-one, manual seek) can end again.
    const real = current?.durationSeconds || meta?.duration_seconds || 0;
    if (real > 0 && !element.paused) {
      if (element.currentTime >= real - 0.25) {
        handleTrackEnded();
      } else if (element.currentTime < real - 1) {
        trackEndedRef.current = false;
      }
      // 75% through: warm the next track so the switch is instant.
      if (element.currentTime >= real * 0.75) {
        maybePreloadNext();
      }
      // ── Crossfade trigger ──────────────────────────────────────
      // Inside the last `crossfadeSeconds` of the song, start the next
      // track on the other element and overlap them (see
      // `beginCrossfade`). `remaining > 0.25` keeps the fade out of the
      // watchdog's own firing zone; `crossfadeArmedRef` fires it once
      // per track, and the fade itself re-arms nothing — an aborted
      // fade leaves the watchdog to advance the queue as usual.
      const remaining = real - element.currentTime;
      if (
        audioSettings.crossfadeSeconds > 0 &&
        remaining <= audioSettings.crossfadeSeconds &&
        remaining > 0.25 &&
        !crossfadeRef.current &&
        crossfadeArmedRef.current !== current?.videoId
      ) {
        const { track, rest } = buildNext();
        if (track) beginCrossfade(track, rest);
      }
    }
  };

  const onAudioLoadedMetadata = (event: SyntheticEvent<HTMLAudioElement>) => {
    const element = event.currentTarget;
    if (!isActiveElement(element)) return;
    setElementDuration(element.duration || 0);
    trackEndedRef.current = false; // fresh source → re-arm the watchdog
    // Restore the saved playhead exactly once per restored session.
    if (resumeRef.current !== null && Number.isFinite(element.duration)) {
      const target = Math.min(
        Math.max(0, resumeRef.current),
        Math.max(0, element.duration - 0.5),
      );
      element.currentTime = target;
      positionRef.current = target;
      setCurrentTime(target);
      resumeRef.current = null;
    }
    syncBuffered();
  };

  const onAudioDurationChange = (event: SyntheticEvent<HTMLAudioElement>) => {
    if (!isActiveElement(event.currentTarget)) return;
    setElementDuration(event.currentTarget.duration || 0);
  };

  const onAudioEnded = (event: SyntheticEvent<HTMLAudioElement>) => {
    if (!isActiveElement(event.currentTarget)) return;
    handleTrackEnded();
  };

  const onAudioError = (event: SyntheticEvent<HTMLAudioElement>) => {
    const element = event.currentTarget;
    if (isActiveElement(element)) {
      void handleError();
      return;
    }
    if (crossfadeRef.current?.to === element) abortCrossfade();
  };

  return (
    <PlayerContext.Provider value={value}>
      <PlayheadContext.Provider value={playhead}>
        <SleepTimerContext.Provider value={sleepTimerValue}>
          <AudioSettingsContext.Provider value={audioSettingsValue}>
            {children}
          </AudioSettingsContext.Provider>
        </SleepTimerContext.Provider>
      </PlayheadContext.Provider>
      {/* No volume control UI: the element plays at full level and the OS
          mixer owns loudness. The sleep-timer fade is the only writer of
          `audio.volume`, and it always restores the pre-fade value — so
          the player still keeps no volume state of its own. */}
      <audio
        ref={renderedElementRef}
        preload="auto"
        onPlay={onAudioPlay}
        onPause={onAudioPause}
        onPlaying={onAudioPlaying}
        onWaiting={onAudioWaiting}
        onCanPlay={onAudioCanPlay}
        onProgress={onAudioProgress}
        onTimeUpdate={onAudioTimeUpdate}
        onLoadedMetadata={onAudioLoadedMetadata}
        onDurationChange={onAudioDurationChange}
        onEnded={onAudioEnded}
        onError={onAudioError}
      />
      {/* Second element: silent until a crossfade hands it the next
          track. It carries the same handlers (each ignores the inactive
          element), so after an adoption it simply becomes the player. */}
      <audio
        ref={spareAudioRef}
        preload="auto"
        onPlay={onAudioPlay}
        onPause={onAudioPause}
        onPlaying={onAudioPlaying}
        onWaiting={onAudioWaiting}
        onCanPlay={onAudioCanPlay}
        onProgress={onAudioProgress}
        onTimeUpdate={onAudioTimeUpdate}
        onLoadedMetadata={onAudioLoadedMetadata}
        onDurationChange={onAudioDurationChange}
        onEnded={onAudioEnded}
        onError={onAudioError}
      />
    </PlayerContext.Provider>
  );
}

export function usePlayer(): PlayerContextValue {
  const context = useContext(PlayerContext);
  if (!context) throw new Error('usePlayer must be used inside PlayerProvider');
  return context;
}

/**
 * Live playback position (see `PlayheadContextValue`). Subscribe here —
 * not through `usePlayer` — when a component only needs the moving
 * playhead, so per-tick updates repaint just that component.
 */
export function usePlayhead(): PlayheadContextValue {
  const context = useContext(PlayheadContext);
  if (!context) throw new Error('usePlayhead must be used inside PlayerProvider');
  return context;
}

/**
 * Sleep-timer state (see `SleepTimerContextValue`). Subscribe here — not
 * through `usePlayer` — when a component shows the timer, so the 1 Hz
 * countdown ticks repaint just that component.
 */
export function useSleepTimer(): SleepTimerContextValue {
  const context = useContext(SleepTimerContext);
  if (!context) throw new Error('useSleepTimer must be used inside PlayerProvider');
  return context;
}

/**
 * Audio settings (see `AudioSettingsContextValue`). Subscribe here — not
 * through `usePlayer` — when a component edits them, so an EQ slider
 * drag repaints just the audio panel.
 */
export function useAudioSettings(): AudioSettingsContextValue {
  const context = useContext(AudioSettingsContext);
  if (!context) throw new Error('useAudioSettings must be used inside PlayerProvider');
  return context;
}
