import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';

import { apiGet, fetchTrackMeta, streamFallbackUrl, streamUrl } from '../api';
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
import { useSettings } from '../settings/store';
import type {
  LyricsProvider,
  RepeatMode,
  Track,
  TrackLyrics,
  TrackMeta,
} from '../types/models';
import { addSuggestions, recordPlay } from '../utils/library';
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
import { useMediaSession } from '../services/mediaSession';
import { getCachedDirectUrl, resolveDirectStreamUrl } from '../services/innertube';
import { playbackSourceForAudioSource, type PlaybackSourceId } from './sourceLabel';
import { STALL_WATCHDOG_MS, isStalledLoad } from './stallWatchdog';
import { useAdaptiveAccent } from '../theme/adaptiveAccent';

/**
 * The best REMOTE source for a song, synchronously: a fresh direct
 * InnerTube URL resolved earlier this session (by the next-track
 * preload, or a previous play) wins over the Render relay — it is the
 * first remote source in the ladder. When nothing is cached, the
 * Render `/stream` URL is the source, exactly as before; the load
 * effect below then tries the direct resolve in the background and
 * swaps to it when it wins before playback starts.
 *
 * Local sources (downloaded asset / Tauri stream cache) always sit
 * above this — callers check those first, so this only ever decides
 * between the two network legs.
 */
function remoteSourceFor(videoId: string): AudioSource {
  const direct = getCachedDirectUrl(videoId);
  if (direct) return { url: direct.url, kind: 'innertube' };
  return { url: streamUrl(videoId), kind: 'stream' };
}

/** Whether a source is a live network stream (Render relay or direct InnerTube). */
function isRemoteSource(source: AudioSource): boolean {
  return source.kind === 'stream' || source.kind === 'innertube';
}

/**
 * Playback engine: one <audio> element, a queue, shuffle/repeat, the
 * contextually related list and the enriched metadata of the active track.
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
   * (`'downloaded'` | `'carmen'` | `'relay'`), or null when nothing is
   * playing. The player indicator reads this —
   * the single source of truth, set everywhere `sourceRef` is set — so
   * the badge always names the source the element is on, including
   * after a fallback switch.
   */
  playbackSource: PlaybackSourceId | null;
  error: string | null;
  dismissError: () => void;
  retry: () => void;
  shuffle: boolean;
  repeat: RepeatMode;
  sheetOpen: boolean;
  setSheetOpen: (open: boolean) => void;
  playTrack: (rawTrack: unknown, contextTracks?: unknown[] | null, options?: { openSheet?: boolean }) => void;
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
  const [error, setError] = useState<string | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  // What the `<audio>` element reports for the container — untrustworthy on
  // its own (a fragmented or corrupted m4a can claim a doubled length), so it
  // is only the last-resort fallback for the exposed duration below.
  const [elementDuration, setElementDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);

  const [shuffle, setShuffle] = useState(false);
  const [repeat, setRepeat] = useState<RepeatMode>('off'); // off | all | one
  const [sheetOpen, setSheetOpen] = useState(false);
  /** Sleep timer (see `utils/sleepTimer.ts`): session-scoped, in-memory. */
  const [sleepTimer, setSleepTimerState] = useState<SleepTimerState>(IDLE_SLEEP_TIMER);
  const [sleepRemainingMs, setSleepRemainingMs] = useState<number | null>(null);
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
    const stale = preloadRef.current;
    if (stale) {
      stale.element.pause();
      stale.element.removeAttribute('src');
      stale.element.load();
      preloadRef.current = null;
    }
  }, [current?.videoId]);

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
          setShuffle(snapshot.shuffle);
          setRepeat(snapshot.repeat);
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
    if (audio.paused) {
      const attempt = audio.play();
      if (attempt)
        attempt.catch((playError: DOMException) =>
          setError(
            `Playback was blocked by the system (${playError?.name ?? 'unknown'})`,
          ),
        );
    } else {
      audio.pause();
    }
  }, [current]);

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
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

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
          void handleErrorRef.current();
        }
      }, STALL_WATCHDOG_MS);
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
  }, [current?.videoId, armWatchdog]); // eslint-disable-line react-hooks/exhaustive-deps

  const playTrack = useCallback(
    (rawTrack: unknown, contextTracks: unknown[] | null = null, options: { openSheet?: boolean } = {}) => {
      const track = normalizeTrack(rawTrack);
      if (!track) return;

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
        const primed =
          localAssetSource(track.videoId) ??
          cachedStreamSource(track.videoId) ??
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
            if (playError?.name !== 'AbortError') {
              setBuffering(false);
              setError(
                `Playback was blocked by the system (${playError?.name ?? 'unknown'})`,
              );
            }
          });
        }
        if (isRemoteSource(primed)) armWatchdog(primed);
      }
      if (options.openSheet) setSheetOpen(true);
    },
    [current, togglePlay, retry, armWatchdog],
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
      return moveItem(previous, from, to);
    });
  }, []);

  const clearQueue = useCallback(() => setQueue([]), []);

  const buildNext = useCallback(() => {
    // the song that is playing right now never comes back as "next"
    const pending = queue.filter((entry) => entry.videoId !== current?.videoId);

    if (pending.length) {
      if (shuffle) {
        const index = Math.floor(Math.random() * pending.length);
        return {
          track: pending[index],
          rest: pending.filter((_, position) => position !== index),
        };
      }
      return { track: pending[0], rest: pending.slice(1) };
    }

    if (related.length) {
      const played = new Set([
        current?.videoId,
        ...history.map((entry) => entry.videoId),
      ]);
      const fresh = related.filter((entry) => !played.has(entry.videoId));
      const pool = fresh.length ? fresh : related;
      const pick = shuffle ? pool[Math.floor(Math.random() * pool.length)] : pool[0];
      return { track: pick, rest: null };
    }

    if (repeat === 'all' && history.length) {
      const oldestFirst = [...history].reverse();
      return { track: oldestFirst[0], rest: oldestFirst.slice(1) };
    }

    return { track: null, rest: null };
  }, [queue, related, repeat, shuffle, history, current]);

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
      playTrack(track);
    },
    [buildNext, current, meta, playTrack, repeat, seek],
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
    // Resolve the direct InnerTube URL first: when it wins, the preload
    // warms the exact URL the player will prime with (see
    // `remoteSourceFor` — the resolve also fills the URL cache), so the
    // next song starts on the direct leg instead of the Render relay.
    // A failed resolve just preloads the relay stream, as today.
    void resolveDirectStreamUrl(track.videoId).then((direct) => {
      const current = preloadRef.current;
      if (!current || current.videoId !== track.videoId || current.element !== element) return;
      element.src = direct?.url ?? streamUrl(track.videoId);
      element.load();
    });
  }, [buildNext, repeat]);

  const previous = useCallback(() => {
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
  }, [history, seek]);

  const toggleShuffle = useCallback(() => {
    setShuffle((value) => {
      const enabled = !value;
      if (enabled) setQueue((currentQueue) => shuffled(currentQueue));
      return enabled;
    });
  }, []);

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

    const load = async () => {
      // Offline first, same chain as the WebView: the asset protocol where
      // one exists, the IndexedDB blob where it doesn't (browser / iOS),
      // the live stream only when the song is not on the device at all.
      // The live stream itself is direct InnerTube first (a URL resolved
      // earlier this session) and the Render relay second — see
      // `remoteSourceFor` and the background swap below.
      //
      // The live stream starts SYNCHRONOUSLY (no await before play()): the
      // IndexedDB blob lookup is async, and awaiting it first lets the
      // tap's user gesture expire, so the browser rejects play() with
      // NotAllowedError ("Playback was blocked by the system"). The blob is
      // still checked in the background — if one is found and the stream
      // has not started yet, the element swaps to it.
      let local = localAssetSource(current.videoId);
      if (!local) local = cachedStreamSource(current.videoId);
      // Remote leg: a cached direct URL first, the Render relay otherwise
      // (see `remoteSourceFor`). The direct resolve itself runs below, in
      // the background, when the relay was picked.
      const source: AudioSource = local ?? remoteSourceFor(current.videoId);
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
      const alreadyPrimed = primedByTap;
      if (!alreadyPrimed) {
        audio.src = source.url;
        audio.load();
        const attempt = audio.play();
        if (attempt) {
          attempt.catch((playError: DOMException) => {
            if (playError?.name !== 'AbortError') {
              setBuffering(false);
              // Surface the rejection reason (NotAllowedError = autoplay /
              // gesture gate, NotSupportedError = format, AbortError = a new
              // load interrupted it) instead of swallowing it — the banner
              // is the only place the cause becomes visible.
              setError(
                `Playback was blocked by the system (${playError?.name ?? 'unknown'})`,
              );
            }
          });
        }
        if (isRemoteSource(source)) armWatchdog(source);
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
      // failure, so later songs skip straight to the relay.
      if (source.kind === 'stream' && !primedByTap) {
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
      const retried = sourceRef.current === source && (source as { retried?: boolean }).retried;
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
      if (fallback && source.url !== fallback) {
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

    let message = 'This track could not be played';
    try {
      // The probe must never pull the audio itself: a one-byte range keeps
      // the body tiny, and the stream is cancelled outright when the server
      // answers with the whole file anyway (a plain GET here used to buffer
      // entire songs during error storms — several MB each, one per failed
      // track switch, which is what an iOS Safari tab dies of).
      const response = await fetch(streamUrl(videoId), {
        method: 'GET',
        cache: 'no-store',
        headers: { Range: 'bytes=0-1' },
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        message = payload?.detail || message;
      } else {
        void response.body?.cancel().catch(() => {});
        // The server answers fine, so the failure is in the <audio> element
        // itself. Surface the error code captured synchronously at the top
        // of this handler (1=aborted, 2=network, 3=decode, 4=src-not-
        // supported; networkState 0=empty, 1=idle, 2=loading, 3=no-source)
        // instead of re-reading audio.error, which the retries above
        // already cleared.
        if (errorCode !== null) {
          message = `${message} (audio error ${errorCode}, net ${errorNet}, ready ${errorReady})`;
        } else if (errorSrc) {
          message = `${message} (no media error, net ${errorNet}, ready ${errorReady})`;
        }
      }
    } catch {
      /* keep the generic message */
    }
    setError(message);
  }, [current?.videoId]); // eslint-disable-line react-hooks/exhaustive-deps

  // The stall watchdog fires long after render, so it calls the latest
  // handleError through a ref instead of closing over a stale one.
  useEffect(() => {
    handleErrorRef.current = handleError;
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
      error,
      dismissError,
      retry,
      shuffle,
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
      error,
      dismissError,
      retry,
      shuffle,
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

  return (
    <PlayerContext.Provider value={value}>
      <PlayheadContext.Provider value={playhead}>
        <SleepTimerContext.Provider value={sleepTimerValue}>
          {children}
        </SleepTimerContext.Provider>
      </PlayheadContext.Provider>
      {/* No volume control UI: the element plays at full level and the OS
          mixer owns loudness. The sleep-timer fade is the only writer of
          `audio.volume`, and it always restores the pre-fade value — so
          the player still keeps no volume state of its own. */}
      <audio
        ref={audioRef}
        preload="auto"
        onPlay={() => setIsPlaying(true)}
        onPause={() => setIsPlaying(false)}
        onPlaying={clearStall}
        onWaiting={flagStall}
        onCanPlay={clearStall}
        onProgress={syncBuffered}
        onTimeUpdate={(event) => {
          const element = event.currentTarget;
          positionRef.current = element.currentTime;
          setCurrentTime(element.currentTime);
          syncBuffered();
          // ── End-of-song watchdog ─────────────────────────────────────
          // The m4a served by `/stream` can carry a corrupted / doubled
          // container that claims more duration than the true song, so the
          // element's own `ended` never fires at the metadata length — the
          // song just "keeps running" into silence. `duration_seconds` is
          // authoritative, so once the playhead reaches it, run the same
          // end-of-song logic. Well short of the end the guard re-arms, so a
          // rewind (repeat-one, manual seek) can end again.
          const real =
            current?.durationSeconds || meta?.duration_seconds || 0;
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
          }
        }}
        onLoadedMetadata={(event) => {
          const element = event.currentTarget;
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
        }}
        onDurationChange={(event) =>
          setElementDuration(event.currentTarget.duration || 0)
        }
        onEnded={() => handleTrackEnded()}
        onError={() => void handleError()}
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
