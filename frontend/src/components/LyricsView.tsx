import { useEffect, useMemo, useRef, useState } from 'react';

import { usePlayer } from '../player/PlayerContext';
import { updateSettings, useSettings } from '../settings/store';
import type { LyricLine } from '../types/models';
import { Shimmer } from './ui';
import SyncedLyrics from './SyncedLyrics';

interface LyricsViewProps {
  /** Timestamped lines of the playing song, or `null` when there are none. */
  synced?: LyricLine[] | null;
  /** Plain text fallback for songs without timestamps. */
  unsynced?: string | null;
  /** Attribution of the lyrics provider, shown under the text. */
  source?: string | null;
  /** True while the track metadata — and with it the lyrics — is loading. */
  loading?: boolean;
}

/** Metadata that has not arrived by then counts as "no lyrics". */
const LOAD_TIMEOUT_MS = 6000;

/**
 * Kana / hanzi / hangul — mirrors `utils/romanize.hasRomanizableScript`,
 * kept inline so the quick toggle can decide whether to show before the
 * romanize chunk (with its ~600 KB of tables) is loaded.
 */
const ROMANIZABLE_RE =
  /[\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7a3]/;

type RomanizeModule = typeof import('../utils/romanize');

/**
 * The quick toggle — same setting as Settings → Lyrics → Romanized lyrics,
 * here so it flips mid-song. Shown only when the song actually has lines
 * to romanize; otherwise there is nothing for it to do.
 */
function RomanizedToggle({ on }: { on: boolean }) {
  return (
    <div className="flex shrink-0 justify-end px-4 pt-1">
      <button
        type="button"
        aria-pressed={on}
        title="Show romanized lyrics (Japanese / Korean / Chinese)"
        onClick={() => updateSettings({ romanizedLyrics: !on })}
        className={
          on
            ? 'cursor-pointer rounded-full border border-transparent bg-[rgba(0,0,0,0.08)] px-3 py-1 text-xs leading-[1.4] font-semibold text-body dark:bg-[rgba(255,255,255,0.12)]'
            : 'cursor-pointer rounded-full border border-line bg-transparent px-3 py-1 text-xs leading-[1.4] font-semibold text-muted hover:bg-hover'
        }
      >
        Romanized
      </button>
    </div>
  );
}

/**
 * MIGRATION: the fade keyframes used to live in the plain-text page's
 * `Typography` sx; `styles.css` is off limits, so the block ships inline.
 */
const LYRICS_FADE_KEYFRAMES = `@keyframes lyrics-fade {
  from { opacity: 0; transform: translateY(8px); }
  to { opacity: 1; transform: translateY(0); }
}`;

/**
 * Lyrics panel — a synced karaoke view with a plain-text fallback.
 *
 * **Following the song.**  The synced view is handed to `SyncedLyrics`, the
 * in-house engine: a playhead probe feeds a binary search, React state only
 * changes when the *line* changes, a self-stopping rAF loop eases the
 * scroller to the centred line, and the rows themselves are windowed by
 * `@tanstack/react-virtual` and `React.memo`'d — so a tick costs an
 * `O(log n)` search and nothing else, and only the lines whose highlight
 * actually changed repaint.  A wheel, finger or scrollbar drag from the
 * reader suspends the follow for 2.5s (`SyncedLyrics`), and a tapped line
 * resumes it immediately while it seeks the song there.
 *
 * **Highlight.** The active line wears the accent colour plus a slight
 * scale and weight — a transform, so nothing in the list reflows while the
 * song plays — while past lines dim and upcoming lines stay readable.
 *
 * Typography follows the theme, which carries the interface font setting
 * (see `settings/store` + `theme/ThemeContext`), and lines use a comfortable
 * unitless line height so the rows keep a steady rhythm no matter which font
 * is selected.
 *
 * Falls back to a scrollable plain text page (always pinned to the top)
 * when no timestamps exist, and to a quiet empty state otherwise.
 */
export default function LyricsView({ synced, unsynced, source, loading = false }: LyricsViewProps) {
  const { seek, current } = usePlayer();
  // The plain-text page follows the same size setting as the synced rows.
  const { lyricsSize, romanizedLyrics } = useSettings();
  const unsyncedFontSize =
    lyricsSize === 'veryLarge' ? '1.45rem' : lyricsSize === 'large' ? '1.22rem' : '1.05rem';

  /** Only the plain-text fallback scrolls by hand — the engine owns its box. */
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const [timedOut, setTimedOut] = useState(false);

  /** Defensive copy of the payload lines (bad timestamps become `0`), in
   *  timestamp order — the engine's binary search depends on it. */
  const lines = useMemo<LyricLine[]>(() => {
    if (!Array.isArray(synced)) return [];
    return (
      synced.map((line) => ({
        timeMs: Number(line?.timeMs) || 0,
        // an embedded newline would split a row's layout, so flatten breaks first
        text: String(line?.text ?? '')
          .replace(/[\r\n]+/g, ' ')
          .trim(),
      }))
        // stable sort: sorted payloads (the normal case) keep their order
        .sort((a, b) => a.timeMs - b.timeMs)
    );
  }, [synced]);

  const hasSynced = lines.length > 0;
  const stillLoading = loading && !timedOut;

  /** Whether this song has anything to romanize — the quick toggle's gate. */
  const hasRomanizable = useMemo(() => {
    if (hasSynced) return lines.some((line) => ROMANIZABLE_RE.test(line.text));
    return unsynced ? ROMANIZABLE_RE.test(unsynced) : false;
  }, [hasSynced, lines, unsynced]);

  /**
   * The romanize engine + its tables live in their own chunk, loaded only
   * when the setting is on and the song has something to romanize — a
   * listener who never turns it on never downloads the ~600 KB. Until it
   * lands the lines render exactly as they do with the setting off.
   */
  const [romanizeMod, setRomanizeMod] = useState<RomanizeModule | null>(null);
  useEffect(() => {
    if (!romanizedLyrics || !hasRomanizable) return undefined;
    let cancelled = false;
    import('../utils/romanize')
      .then((mod) => {
        if (!cancelled) setRomanizeMod(mod);
      })
      .catch(() => {
        /* offline chunk failure — the originals stay up */
      });
    return () => {
      cancelled = true;
    };
  }, [romanizedLyrics, hasRomanizable]);

  /** Latin reading per synced line, or `null` when the setting is off. */
  const romanizedSynced = useMemo<ReadonlyArray<string | null> | null>(() => {
    if (!romanizeMod || !romanizedLyrics || !hasSynced) return null;
    return romanizeMod.romanizeSongLines(lines.map((line) => line.text));
  }, [romanizeMod, romanizedLyrics, hasSynced, lines]);

  /** Latin reading per plain-text line, or `null` when the setting is off. */
  const romanizedUnsynced = useMemo<ReadonlyArray<string | null> | null>(() => {
    if (!romanizeMod || !romanizedLyrics || hasSynced || !unsynced) return null;
    return romanizeMod.romanizeSongLines(unsynced.split('\n'));
  }, [romanizeMod, romanizedLyrics, hasSynced, unsynced]);

  // Metadata that never arrives (offline, provider down) must not spin
  // forever — after the deadline the panel reports the song as lyricless.
  useEffect(() => {
    if (!loading) {
      setTimedOut(false);
      return undefined;
    }
    const timer = setTimeout(() => setTimedOut(true), LOAD_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [loading]);

  // A plain-text page always opens at the first verse.
  useEffect(() => {
    if (hasSynced) return;
    scrollRef.current?.scrollTo({ top: 0 });
  }, [unsynced, hasSynced]);

  // ── Loading ────────────────────────────────────────────────────────────
  if (stillLoading && !hasSynced) {
    return (
      <div
        aria-busy
        aria-live="polite"
        className="flex h-full flex-col items-center gap-3 px-6 py-3"
      >
        {[70, 92, 58, 84, 66, 78].map((width, index) => (
          <Shimmer
            key={width}
            variant="rounded"
            width={`${width}%`}
            height={24}
            style={{ opacity: 1 - index * 0.12 }}
          />
        ))}
        <span className="text-xs leading-[1.4] text-disabled">
          Finding lyrics…
        </span>
      </div>
    );
  }

  // ── Nothing to sing along to ───────────────────────────────────────────
  if (!hasSynced && !unsynced) {
    return (
      <div aria-live="polite" className="grid h-full place-items-center px-6 py-12">
        <div className="text-center">
          <p className="m-0 text-base font-semibold text-muted">
            Lyrics not available yet
          </p>
          <span className="text-xs leading-[1.4] text-disabled">
            {current?.title}
          </span>
        </div>
      </div>
    );
  }

  // ── Unsynced fallback: plain page, pinned to the top ───────────────────
  if (!hasSynced) {
    const plainBody = (
      <div
        ref={scrollRef}
        className="h-full overflow-y-auto px-6 py-4"
        style={{
          maskImage:
            'linear-gradient(to bottom, transparent, black 6%, black 92%, transparent)',
          WebkitMaskImage:
            'linear-gradient(to bottom, transparent, black 6%, black 92%, transparent)',
        }}
      >
        <style>{LYRICS_FADE_KEYFRAMES}</style>
        {romanizedUnsynced ? (
          // Romanized on: each line keeps its original, with the reading
          // under it (Spotless shows it the same way). Off: the plain
          // paragraph below, byte-for-byte the old render.
          <div
            className="m-0 text-center text-base leading-[1.5] text-muted"
            style={{
              lineHeight: 2,
              fontSize: unsyncedFontSize,
              animation: 'lyrics-fade 500ms ease',
            }}
          >
            {(unsynced ?? '').split('\n').map((line, index) => (
              <div key={index}>
                <div>{line}</div>
                {romanizedUnsynced[index] ? (
                  <div className="text-[0.78em] opacity-75">{romanizedUnsynced[index]}</div>
                ) : null}
              </div>
            ))}
          </div>
        ) : (
          <p
            className="m-0 whitespace-pre-line text-center text-base leading-[1.5] text-muted"
            style={{
              lineHeight: 2,
              fontSize: unsyncedFontSize,
              animation: 'lyrics-fade 500ms ease',
            }}
          >
            {unsynced}
          </p>
        )}
        {source && (
          <span className="mt-4 block text-center text-xs leading-[1.4] text-disabled">
            {source}
          </span>
        )}
      </div>
    );
    if (!hasRomanizable) return plainBody;
    return (
      <div className="flex h-full min-h-0 flex-col">
        <RomanizedToggle on={romanizedLyrics} />
        <div className="min-h-0 flex-1">{plainBody}</div>
      </div>
    );
  }

  // ── Synced karaoke view ────────────────────────────────────────────────
  return (
    <div className="flex h-full min-h-0 flex-col">
      {hasRomanizable && <RomanizedToggle on={romanizedLyrics} />}
      <SyncedLyrics lines={lines} onSeek={seek} romanized={romanizedSynced} />
      {source && (
        <span className="block shrink-0 px-4 pb-2 text-center text-xs leading-[1.4] text-disabled">
          {source}
        </span>
      )}
    </div>
  );
}
