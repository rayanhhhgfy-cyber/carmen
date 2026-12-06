import {
  Button,
  Chip,
  Container,
  Divider,
  Paper,
  Switch,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip,
} from '../components/ui';
import type { ReactElement, ReactNode } from 'react';
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { cn } from '../utils/cn';
import { ACCENTS, DEFAULT_ACCENT, FONTS, fontStack } from '../theme';
import { useTheme } from '../theme/ThemeContext';
import { useBattery } from '../settings/battery';
import { updateSettings, useLowBatteryMode, useSettings } from '../settings/store';
import { appInfo, isTauri, type AppInfo } from '../platform/env';
import { listDownloads } from '../db/repos/downloads';
import { listPlaylists } from '../db/repos/playlists';
import {
  runSmartDownloadsFromApp,
  useSmartDownloadsStatusLine,
} from '../services/smartDownloads';
import { notify } from '../utils/downloadsStore';
import { formatBytes } from '../utils/format';
import { appCacheSize, clearAppCache } from '../utils/streamCache';
import { LYRICS_PROVIDERS } from '../types/models';
import type { ArtworkPlacement, CoverSize, FontId, LyricsSize, Playlist, ThemeMode } from '../types/models';
import {
  PLAYBACK_SOURCE_MODE_LABELS,
  PLAYBACK_SOURCE_MODES,
  type PlaybackSourceMode,
} from '../player/playbackSource';
import {
  CheckIcon,
  DarkModeIcon,
  DevicePhoneMobileIcon,
  GitHubIcon,
  LightModeIcon,
  TelegramIcon,
  XIcon,
} from '../components/icons';
import PwaInstallRow from '../components/PwaInstallRow';

/** MUI's stock `warning.main` (light/dark) — the low-battery status lines. */
const WARNING_TEXT = 'text-[#ed6c02] dark:text-[#ff9800]';

/** Titled card grouping one group of settings. */
function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      {/* MUI's `overline` variant: 12px, uppercase, the tall 2.66 line box. */}
      <span className="ml-1 block text-xs uppercase leading-[2.66] text-muted">
        {title}
      </span>
      <Paper variant="outlined" className="mt-[6px] rounded-[42px] p-4">
        {children}
      </Paper>
    </div>
  );
}

/** Props for the credit link chip. */
interface CreditProps {
  href: string;
  name: string;
  icon: ReactElement;
  iconColor: string;
  children: ReactNode;
}

/**
 * Credit link: the platform's own mark with the handle beside it, opening
 * in a new tab.  `name` is what a screen reader hears — the visible label
 * is only the handle, the icon carries the rest.
 */
function Credit({ href, name, icon, iconColor, children }: CreditProps) {
  // The chip used to paint its icon through `sx`; `text.primary` is not a
  // CSS colour, so those two marks always inherited the chip's own text —
  // only a real colour (Telegram's teal) ever took.
  const painted = /^(#|rgb|hsl|var\()/i.test(iconColor);
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      aria-label={`${name} — ${children}`}
      className="inline-flex"
    >
      <Chip
        size="small"
        variant="outlined"
        className="font-semibold"
        label={
          <span className="inline-flex items-center gap-1">
            <span
              className="inline-flex text-[17px]"
              style={painted ? { color: iconColor } : undefined}
            >
              {icon}
            </span>
            {children}
          </span>
        }
      />
    </a>
  );
}

/**
 * Theme engine controls: color mode + accent color + interface font.
 *
 * Every persisted choice is written straight through the settings store;
 * the theme context lends its session state (the resolved mode, the color
 * read from the playing cover) and the effective accent / adaptive values,
 * which low battery mode overrides.
 */
export default function SettingsPage() {
  const {
    themeMode,
    accent,
    font,
    lyricsProvider,
    lyricsSize,
    apiBase,
    playbackSourceMode,
    lowBatteryMode: lowBatteryManual,
    animatedArtwork,
    animatedArtworkPlacement,
    coverSize,
    cinematicMode,
    cinematicCover,
    blurEffects,
    artworkBackground,
    lockScreenLyrics,
    karaokeWords,
    romanizedLyrics,
    smartDownload,
    smartDownloadLiked,
    smartDownloadFavPlaylists,
    smartDownloadWifiOnly,
    smartDownloadAllowMetered,
    podcastSponsorBlock,
    smartDownloadExcludedPlaylists,
  } = useSettings();
  // The *effective* mode (manual toggle or the automatic low-battery
  // kick-in) and the reading behind its status line.
  const lowBatteryActive = useLowBatteryMode();
  const battery = useBattery();
  // `adaptiveAccent` and `accentInUse` come from the theme context: they are
  // the *effective* values, so low battery mode shows through here.
  const { adaptiveColor, resolved, accentInUse, adaptiveAccent } = useTheme();
  const selectedFont = FONTS.find((option) => option.id === font) || FONTS[0];

  // A white accent on the light theme would paint primary labels, borders
  // and icons white on white — low battery mode pins the accent to
  // white (and a black cover can make adaptive pick it too), so those few
  // spots fall back to plain colours while it reads that way. The dark
  // theme reads white perfectly and keeps them.
  const whiteOnLight = resolved === 'light' && accentInUse.toLowerCase() === '#ffffff';

  // App version + runtime facts (Settings → About). Tauri only — the web
  // build is whatever CI deployed, so there is nothing to version-check.
  const [info, setInfo] = useState<AppInfo | null>(null);
  useEffect(() => {
    if (!isTauri) return undefined;
    let cancelled = false;
    appInfo()
      .then((facts) => {
        if (!cancelled) setInfo(facts);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const navigate = useNavigate();

  // Storage numbers (Settings → Storage): the cache on this platform plus
  // what the offline catalogue adds up to. Read on mount — the manage page
  // is its own route, so coming back from it re-runs this effect.
  const [storage, setStorage] = useState<{ cache: number; count: number; bytes: number } | null>(
    null,
  );
  // Browser storage quota for this origin (`navigator.storage.estimate`):
  // null when the browser does not report one, and then no row renders.
  const [quota, setQuota] = useState<{ usage: number; quota: number } | null>(null);
  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      appCacheSize().catch(() => 0),
      listDownloads().catch(() => []),
      (async () => {
        try {
          const estimate = await navigator.storage?.estimate?.();
          if (!estimate || typeof estimate.quota !== 'number' || estimate.quota <= 0) {
            return null;
          }
          return { usage: estimate.usage ?? 0, quota: estimate.quota };
        } catch {
          return null;
        }
      })(),
    ])
      .then(([cache, songs, quotaEstimate]) => {
        if (cancelled) return;
        setStorage({
          cache,
          count: songs.length,
          bytes: songs.reduce((total, song) => total + (song.bytes || 0), 0),
        });
        setQuota(quotaEstimate);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // Smart downloads status line + the favourite playlists the opt-out
  // list applies to. Loaded on mount — favouriting a playlist in the
  // Library and coming back here re-runs this effect with fresh data.
  const smartStatusLine = useSmartDownloadsStatusLine();
  const [favPlaylists, setFavPlaylists] = useState<Playlist[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    listPlaylists()
      .then((all) => {
        if (!cancelled) setFavPlaylists(all.filter((playlist) => playlist.isFavorite));
      })
      .catch(() => {
        if (!cancelled) setFavPlaylists([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const toggleExcluded = (playlistId: number, excluded: boolean) => {
    const next = excluded
      ? [...smartDownloadExcludedPlaylists, playlistId]
      : smartDownloadExcludedPlaylists.filter((id) => id !== playlistId);
    updateSettings({ smartDownloadExcludedPlaylists: next });
  };

  const clearCache = async () => {
    try {
      await clearAppCache();
      setStorage((current) => (current ? { ...current, cache: 0 } : current));
      notify('success', 'Cache cleared');
    } catch {
      notify('error', 'Could not clear the cache');
    }
  };

  return (
    <Container maxWidth="sm" className="pb-8 pt-4 md:pt-6">
      <div className="flex flex-col gap-6">
        <div>
          <h5 className="m-0 text-2xl font-bold">Settings</h5>
          <p className="m-0 text-sm leading-[1.43] text-muted">
            Personalize Carmen
          </p>
        </div>

        <Section title="Appearance">
          <div className="flex flex-col gap-4">
            <div>
              <div className="mb-2 flex flex-row items-center justify-between">
                <p className="m-0 text-sm leading-[1.43] font-semibold">
                  Color mode
                </p>
                <Chip
                  size="small"
                  label={`Currently ${resolved}`}
                  variant="outlined"
                  className={cn(!whiteOnLight && '!border-accent/50 !text-accent')}
                />
              </div>
              <ToggleButtonGroup
                exclusive
                value={themeMode}
                onChange={(_, value) => {
                  if (value === 'light' || value === 'dark' || value === 'system') {
                    updateSettings({ themeMode: value satisfies ThemeMode });
                  }
                }}
                aria-label="Color mode"
                className="w-full"
              >
                <ToggleButton value="light" className="flex-1">
                  <LightModeIcon fontSize="small" sx={{ mr: 0.75 }} /> Light
                </ToggleButton>
                <ToggleButton value="dark" className="flex-1">
                  <DarkModeIcon fontSize="small" sx={{ mr: 0.75 }} /> Dark
                </ToggleButton>
                <ToggleButton value="system" className="flex-1">
                  <DevicePhoneMobileIcon fontSize="small" sx={{ mr: 0.75 }} /> System
                </ToggleButton>
              </ToggleButtonGroup>
              <span className="mt-[6px] block text-xs leading-[1.4] text-muted">
                System follows your device&apos;s <b>prefers-color-scheme</b> setting live.
              </span>
            </div>

            <Divider />

            <div>
              <div className="mb-2 flex flex-row items-center justify-between">
                <p className="m-0 text-sm leading-[1.43] font-semibold">
                  Interface font
                </p>
                <Chip
                  size="small"
                  label={selectedFont.name}
                  variant="outlined"
                  className={cn(!whiteOnLight && '!border-accent/50 !text-accent')}
                />
              </div>
              <ToggleButtonGroup
                exclusive
                value={font}
                onChange={(_, value) => {
                  if (value === 'alexandria' || value === 'cairo' || value === 'system') {
                    updateSettings({ font: value satisfies FontId });
                  }
                }}
                aria-label="Interface font"
                className="w-full"
              >
                {FONTS.map((option) => (
                  <ToggleButton key={option.id} value={option.id} className="flex-1">
                    {option.name}
                  </ToggleButton>
                ))}
              </ToggleButtonGroup>
              <div
                className="mt-[10px] rounded-[28px] bg-hover p-3"
                style={{ fontFamily: fontStack(font) }}
              >
                <p className="m-0 truncate font-bold">
                  Carmen — {selectedFont.name}
                </p>
                <span className="block text-xs leading-[1.4] text-muted">
                  The quick brown fox jumps over the lazy dog
                </span>
                <span
                  dir="rtl"
                  className="mt-[2px] block text-xs leading-[1.4] text-muted"
                >
                  اسمعني — موسيقى بلا حدود
                </span>
              </div>
              <span className="mt-[6px] block text-xs leading-[1.4] text-muted">
                Cairo and Alexandria are loaded from Fontsource and only
                downloaded once you pick them.
              </span>
            </div>

            <Divider />

            <div>
              <div className="mb-2 flex flex-row items-center justify-between">
                <p className="m-0 text-sm leading-[1.43] font-semibold">
                  Accent color
                </p>
                <span className="font-mono text-xs leading-[1.4] text-muted">
                  {accent.toUpperCase()}
                </span>
              </div>
              <div
                role="radiogroup"
                aria-label="Accent color"
                className="grid grid-cols-[repeat(auto-fill,minmax(44px,1fr))] gap-2"
              >
                {ACCENTS.map((option) => {
                  const selected = accent.toLowerCase() === option.color.toLowerCase();
                  return (
                    <Tooltip title={option.name} key={option.id}>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        aria-label={option.name}
                        onClick={() => updateSettings({ accent: option.color })}
                        className={cn(
                          'grid aspect-square w-full cursor-pointer place-items-center rounded-full p-0',
                          'transition-transform duration-150 hover:scale-[1.08]',
                          selected ? 'border-[3px]' : 'border-2',
                          selected
                            ? 'border-body'
                            : // white on white paper needs an edge to be seen
                              option.color.toLowerCase() === '#ffffff'
                              ? 'border-line'
                              : 'border-transparent',
                          // a white swatch would hide a white checkmark
                          option.color.toLowerCase() === '#ffffff' ? 'text-[#12160f]' : 'text-white',
                        )}
                        style={{ backgroundColor: option.color }}
                      >
                        {selected && <CheckIcon sx={{ fontSize: 18 }} />}
                      </button>
                    </Tooltip>
                  );
                })}
              </div>
              <span className="mt-2 block text-xs leading-[1.4] text-muted">
                Defaults to Material Green ({DEFAULT_ACCENT}).
                {lowBatteryActive && ' Low battery mode overrides it with white while it is on.'}
              </span>
            </div>

            <Divider />

            <div className="flex flex-row items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="m-0 text-sm leading-[1.43] font-semibold">
                  Adaptive accent color
                </p>
                <span className="block text-xs leading-[1.4] text-muted">
                  The accent follows the cover of the song that is playing —
                  the most used color of the artwork, or white when the cover
                  is black. Your chosen accent is used while nothing plays.
                </span>
                {lowBatteryActive && (
                  <span className="block text-xs leading-[1.4] text-muted">
                    Paused while low battery mode is on — your choice is
                    kept and returns when you turn it off.
                  </span>
                )}
              </div>
              <Switch
                checked={adaptiveAccent}
                disabled={lowBatteryActive}
                onChange={(_, checked) => updateSettings({ adaptiveAccent: checked })}
                inputProps={{ 'aria-label': 'Adaptive accent color' }}
                className="shrink-0"
              />
            </div>

            {adaptiveAccent && adaptiveColor && (
              <div className="-mt-[2px] flex flex-row items-center gap-2">
                <div
                  className="h-[14px] w-[14px] shrink-0 rounded-full border border-line"
                  style={{ backgroundColor: adaptiveColor }}
                />
                <span className="font-mono text-xs leading-[1.4] text-muted">
                  {adaptiveColor} — read from the cover of the playing song
                </span>
              </div>
            )}

            <Divider />

            <div className="flex flex-row items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="m-0 text-sm leading-[1.43] font-semibold">
                  Low battery mode
                </p>
                <span className="block text-xs leading-[1.4] text-muted">
                  Saves power by disabling artwork theming, blur and ambient
                  effects — the accent turns white.
                </span>
                {battery.level !== null && (
                  <span
                    className={cn(
                      'block text-xs leading-[1.4]',
                      lowBatteryActive && !lowBatteryManual ? WARNING_TEXT : 'text-muted',
                    )}
                  >
                    {lowBatteryActive && !lowBatteryManual
                      ? `On automatically — battery at ${Math.round(battery.level * 100)}%.`
                      : `Battery at ${Math.round(battery.level * 100)}%${
                          battery.charging ? ', charging' : ''
                        } — turns itself on below 20% while on battery.`}
                  </span>
                )}
              </div>
              <Switch
                checked={lowBatteryManual}
                onChange={(_, checked) => updateSettings({ lowBatteryMode: checked })}
                inputProps={{ 'aria-label': 'Low battery mode' }}
                className="shrink-0"
              />
            </div>

            <Divider />

            <div className="flex flex-row items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="m-0 text-sm leading-[1.43] font-semibold">
                  Animated artwork
                </p>
                <span className="block text-xs leading-[1.4] text-muted">
                  Album covers that move in the Now Playing screen, fetched
                  from Apple's iTunes catalogue — the whole card on
                  desktop, the lyrics page on a phone. Downloads keep a
                  copy for offline playback.
                </span>
                {animatedArtwork && lowBatteryActive && (
                  <span className={cn('block text-xs leading-[1.4]', WARNING_TEXT)}>
                    Off automatically — low battery mode is on.
                  </span>
                )}
              </div>
              <Switch
                checked={animatedArtwork}
                onChange={(_, checked) => updateSettings({ animatedArtwork: checked })}
                inputProps={{ 'aria-label': 'Animated artwork' }}
                className="shrink-0"
              />
            </div>

            <Divider />

            <div>
              <p className="m-0 mb-2 text-sm leading-[1.43] font-semibold">
                Animated artwork placement
              </p>
              <ToggleButtonGroup
                exclusive
                value={animatedArtworkPlacement}
                onChange={(_, value) => {
                  if (
                    value === 'default' ||
                    value === 'lyrics' ||
                    value === 'player' ||
                    value === 'thumbnail'
                  ) {
                    updateSettings({
                      animatedArtworkPlacement: value satisfies ArtworkPlacement,
                    });
                  }
                }}
                aria-label="Animated artwork placement"
                className="w-full max-sm:grid max-sm:grid-cols-2"
              >
                <ToggleButton disabled={!animatedArtwork} value="default" className="flex-1">
                  Default
                </ToggleButton>
                <ToggleButton disabled={!animatedArtwork} value="lyrics" className="flex-1">
                  Lyrics bg
                </ToggleButton>
                <ToggleButton disabled={!animatedArtwork} value="player" className="flex-1">
                  Player bg
                </ToggleButton>
                <ToggleButton disabled={!animatedArtwork} value="thumbnail" className="flex-1">
                  Cover
                </ToggleButton>
              </ToggleButtonGroup>
              <span className="mt-[6px] block text-xs leading-[1.4] text-muted">
                <b>Default</b> follows the device — the whole player card on
                desktop, the lyrics background on a phone. <b>Lyrics bg</b> and{' '}
                <b>Player bg</b> pin one surface on every device;{' '}
                <b>Cover</b> animates the album thumbnail instead.
              </span>
            </div>

            <Divider />

            <div className="flex flex-row items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="m-0 text-sm leading-[1.43] font-semibold">
                  Blur effects
                </p>
                <span className="block text-xs leading-[1.4] text-muted">
                  Glass backdrops, accent glows and the ambient wash — off
                  gives flat, lighter surfaces.
                </span>
                {lowBatteryActive && !blurEffects && (
                  <span className="block text-xs leading-[1.4] text-muted">
                    Low battery mode is on as well — both choices are
                    respected when it leaves.
                  </span>
                )}
              </div>
              <Switch
                checked={blurEffects}
                onChange={(_, checked) => updateSettings({ blurEffects: checked })}
                inputProps={{ 'aria-label': 'Blur effects' }}
                className="shrink-0"
              />
            </div>

            <Divider />

            <div className="flex flex-row items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="m-0 text-sm leading-[1.43] font-semibold">
                  Artwork background
                </p>
                <span className="block text-xs leading-[1.4] text-muted">
                  Wash the app background with the colors of the artwork that
                  is playing. Off keeps the plain theme background.
                </span>
                {artworkBackground && lowBatteryActive && (
                  <span className={cn('block text-xs leading-[1.4]', WARNING_TEXT)}>
                    Hidden automatically — low battery mode is on.
                  </span>
                )}
              </div>
              <Switch
                checked={artworkBackground}
                onChange={(_, checked) => updateSettings({ artworkBackground: checked })}
                inputProps={{ 'aria-label': 'Artwork background' }}
                className="shrink-0"
              />
            </div>

            <Divider />

            <div>
              <p className="m-0 mb-2 text-sm leading-[1.43] font-semibold">
                Player cover size
              </p>
              <ToggleButtonGroup
                exclusive
                value={coverSize}
                onChange={(_, value) => {
                  if (value === 'default' || value === 'large' || value === 'veryLarge') {
                    updateSettings({ coverSize: value satisfies CoverSize });
                  }
                }}
                aria-label="Player cover size"
                className="w-full"
              >
                <ToggleButton value="default" className="flex-1">
                  Default
                </ToggleButton>
                <ToggleButton value="large" className="flex-1">
                  Large
                </ToggleButton>
                <ToggleButton value="veryLarge" className="flex-1">
                  Very large
                </ToggleButton>
              </ToggleButtonGroup>
              <span className="mt-[6px] block text-xs leading-[1.4] text-muted">
                Width of the album cover inside the Now Playing card.
              </span>
            </div>

            <Divider />

            <div className="flex flex-row items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="m-0 text-sm leading-[1.43] font-semibold">
                  Cinematic mode
                </p>
                <span className="block text-xs leading-[1.4] text-muted">
                  Desktop full screen drops every button, the scrubber and
                  the tab strip — only the cover, the song details and the
                  lyrics remain, over the artwork backdrop. Press Esc to
                  leave.
                </span>
              </div>
              <Switch
                checked={cinematicMode}
                onChange={(_, checked) => updateSettings({ cinematicMode: checked })}
                inputProps={{ 'aria-label': 'Cinematic mode' }}
                className="shrink-0"
              />
            </div>

            <div className="flex flex-row items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="m-0 text-sm leading-[1.43] font-semibold">
                  Cover in cinematic mode
                </p>
                <span className="block text-xs leading-[1.4] text-muted">
                  Keeps the album cover on the left. Turn it off for the
                  details and the lyrics to take the full width.
                </span>
              </div>
              <Switch
                checked={cinematicCover}
                disabled={!cinematicMode}
                onChange={(_, checked) => updateSettings({ cinematicCover: checked })}
                inputProps={{ 'aria-label': 'Cover in cinematic mode' }}
                className="shrink-0"
              />
            </div>

            <Divider />

            <div className="flex flex-row items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="m-0 text-sm leading-[1.43] font-semibold">
                  Lock screen lyrics
                </p>
                <span className="block text-xs leading-[1.4] text-muted">
                  Mirrors the currently sung line onto the lock screen,
                  Control Center and car displays — the track title stays
                  where it belongs. Updates only when the line changes,
                  never while it is being sung.
                </span>
              </div>
              <Switch
                checked={lockScreenLyrics}
                onChange={(_, checked) => updateSettings({ lockScreenLyrics: checked })}
                inputProps={{ 'aria-label': 'Lock screen lyrics' }}
                className="shrink-0"
              />
            </div>

            <div className="flex items-center gap-3 rounded-[28px] bg-hover p-3">
              <div
                className={cn(
                  'h-9 w-9 rounded-full bg-accent',
                  // a white accent needs an edge to be seen on this row
                  whiteOnLight && 'border border-line',
                )}
              />
              <div>
                <p
                  className={cn(
                    'm-0 text-sm leading-[1.43] font-semibold',
                    whiteOnLight ? 'text-body' : 'text-accent',
                  )}
                >
                  Primary accent preview
                </p>
                <span className="text-xs leading-[1.4] text-muted">
                  Buttons, active lines and highlights use this color
                </span>
              </div>
            </div>
          </div>
        </Section>

        <Section title="Lyrics">
          <div className="flex flex-col gap-4">
            <div>
              <p className="m-0 mb-2 text-sm leading-[1.43] font-semibold">
                Lyrics size
              </p>
              <ToggleButtonGroup
                exclusive
                value={lyricsSize}
                onChange={(_, value) => {
                  if (value === 'default' || value === 'large' || value === 'veryLarge') {
                    updateSettings({ lyricsSize: value satisfies LyricsSize });
                  }
                }}
                aria-label="Lyrics size"
                className="w-full"
              >
                <ToggleButton value="default" className="flex-1">
                  Default
                </ToggleButton>
                <ToggleButton value="large" className="flex-1">
                  Large
                </ToggleButton>
                <ToggleButton value="veryLarge" className="flex-1">
                  Very large
                </ToggleButton>
              </ToggleButtonGroup>
              <span className="mt-[6px] block text-xs leading-[1.4] text-muted">
                Text size of the lyrics inside the Now Playing card.
              </span>
            </div>

            <div className="flex flex-row items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="m-0 text-sm leading-[1.43] font-semibold">
                  Word-by-word karaoke
                </p>
                <span className="block text-xs leading-[1.4] text-muted">
                  Inside the active line, each word lights up as it is sung —
                  the line's duration spread evenly over its words when the
                  source carries no per-word stamps.
                </span>
              </div>
              <Switch
                checked={karaokeWords}
                onChange={(_, checked) => updateSettings({ karaokeWords: checked })}
                inputProps={{ 'aria-label': 'Word-by-word karaoke' }}
                className="shrink-0"
              />
            </div>

            <div className="flex flex-row items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="m-0 text-sm leading-[1.43] font-semibold">
                  Romanized lyrics
                </p>
                <span className="block text-xs leading-[1.4] text-muted">
                  Under each Japanese, Korean or Chinese line, show its
                  Latin-script reading — romaji, Revised Romanization or
                  pinyin. Computed on the device, no network. Japanese
                  lines with kanji stay as written.
                </span>
              </div>
              <Switch
                checked={romanizedLyrics}
                onChange={(_, checked) => updateSettings({ romanizedLyrics: checked })}
                inputProps={{ 'aria-label': 'Romanized lyrics' }}
                className="shrink-0"
              />
            </div>

            <div className="flex flex-col gap-1">
            {LYRICS_PROVIDERS.map((provider) => {
              const selected = lyricsProvider === provider.id;
              return (
                <button
                  key={provider.id}
                  type="button"
                  onClick={() => updateSettings({ lyricsProvider: provider.id })}
                  aria-pressed={selected}
                  className={cn(
                    'flex w-full cursor-pointer items-center justify-between gap-3 max-sm:min-h-11',
                    'rounded-[28px] border-0 px-[10px] py-[6px] text-left text-body hover:bg-hover',
                    selected && 'bg-[rgba(0,0,0,0.08)] dark:bg-[rgba(255,255,255,0.12)]',
                  )}
                >
                  <div className="min-w-0">
                    <p className="m-0 text-sm leading-[1.43] font-semibold">
                      {provider.label}
                    </p>
                    {provider.id === 'auto' && (
                      <span className="block text-xs leading-[1.4] text-muted">
                        YouTube first, then the best public source
                      </span>
                    )}
                  </div>
                  {selected && <CheckIcon color={whiteOnLight ? 'action' : 'primary'} sx={{ fontSize: 18 }} />}
                </button>
              );
            })}
            </div>
          </div>
        </Section>

        <Section title="App">
          <PwaInstallRow />
        </Section>

        <Section title="Downloads">
          <div className="flex flex-col gap-1">
            <div className="flex flex-row items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="m-0 text-sm leading-[1.43] font-semibold">
                  Smart downloads
                </p>
                <span className="block text-xs leading-[1.4] text-muted">
                  Once you have listened to half of a song, it is saved to this
                  device automatically, so it keeps playing offline. Songs
                  already on the device are skipped.
                </span>
              </div>
              <Switch
                checked={smartDownload}
                onChange={(_, checked) => updateSettings({ smartDownload: checked })}
                inputProps={{ 'aria-label': 'Smart downloads' }}
                className="shrink-0"
              />
            </div>

            <Divider />

            <div className="flex flex-row items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="m-0 text-sm leading-[1.43] font-semibold">
                  Auto-download liked songs
                </p>
                <span className="block text-xs leading-[1.4] text-muted">
                  Songs you favourite are saved to this device automatically,
                  so they keep playing offline. Songs already on the device
                  are skipped. If a song fails, the downloads behind it
                  pause: it retries after 30 seconds, and if it still fails
                  it is skipped and marked, so the rest can continue.
                </span>
              </div>
              <Switch
                checked={smartDownloadLiked}
                onChange={(_, checked) => {
                  updateSettings({ smartDownloadLiked: checked });
                  if (checked) void runSmartDownloadsFromApp({ force: true }).catch(() => {});
                }}
                inputProps={{ 'aria-label': 'Auto-download liked songs' }}
                className="shrink-0"
              />
            </div>

            <div className="flex flex-row items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="m-0 text-sm leading-[1.43] font-semibold">
                  Auto-download favourite playlists
                </p>
                <span className="block text-xs leading-[1.4] text-muted">
                  Playlists you mark favourite are saved whole, through the
                  same download queue as a manual Download all. Runs on app
                  launch, when you favourite a song, and when you switch
                  this on.
                </span>
              </div>
              <Switch
                checked={smartDownloadFavPlaylists}
                onChange={(_, checked) => {
                  updateSettings({ smartDownloadFavPlaylists: checked });
                  if (checked) void runSmartDownloadsFromApp({ force: true }).catch(() => {});
                }}
                inputProps={{ 'aria-label': 'Auto-download favourite playlists' }}
                className="shrink-0"
              />
            </div>

            <div className="flex flex-row items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="m-0 text-sm leading-[1.43] font-semibold">
                  Wi-Fi only (best effort)
                </p>
                <span className="block text-xs leading-[1.4] text-muted">
                  The web cannot reliably tell Wi-Fi from cellular: the
                  browser only reports a connection type when it has one,
                  and a fast connection is not proof of Wi-Fi. So this gate
                  is best effort — an unknown or cellular-looking
                  connection is treated as metered and blocks auto-downloads
                  unless you allow metered connections below.
                </span>
              </div>
              <Switch
                checked={smartDownloadWifiOnly}
                onChange={(_, checked) => updateSettings({ smartDownloadWifiOnly: checked })}
                inputProps={{ 'aria-label': 'Wi-Fi only (best effort)' }}
                className="shrink-0"
              />
            </div>

            <div className="flex flex-row items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="m-0 text-sm leading-[1.43] font-semibold">
                  Allow on metered connections
                </p>
                <span className="block text-xs leading-[1.4] text-muted">
                  Explicitly allow auto-downloads on a metered-looking
                  connection. Off by default. With Wi-Fi only switched off
                  this has no extra effect — the restriction itself is off.
                </span>
              </div>
              <Switch
                checked={smartDownloadAllowMetered}
                onChange={(_, checked) => updateSettings({ smartDownloadAllowMetered: checked })}
                inputProps={{ 'aria-label': 'Allow on metered connections' }}
                className="shrink-0"
              />
            </div>

            <span className="block pt-1 text-xs leading-[1.4] text-muted">
              Smart downloads status: {smartStatusLine}
            </span>

            {smartDownloadFavPlaylists && (
              <div className="flex flex-col gap-1 pt-1">
                <p className="m-0 text-sm leading-[1.43] font-semibold">
                  Favourite playlists — auto-download per playlist
                </p>
                <span className="block text-xs leading-[1.4] text-muted">
                  Switch a playlist off here and it is never auto-downloaded,
                  however it stays favourited.
                </span>
                {favPlaylists === null ? (
                  <span className="text-xs leading-[1.4] text-muted">…</span>
                ) : favPlaylists.length === 0 ? (
                  <span className="text-xs leading-[1.4] text-muted">
                    No favourite playlists yet — favourite one in the Library
                    and it appears here.
                  </span>
                ) : (
                  favPlaylists.map((playlist) => {
                    const excluded = smartDownloadExcludedPlaylists.includes(playlist.id);
                    return (
                      <div
                        key={playlist.id}
                        // Single-line rows pitch 28px (24px row + 4px gap)
                        // but each Switch's invisible hit area is 44px
                        // tall, so neighbouring hit areas overlapped by
                        // 16px and a tap near a row edge could toggle the
                        // row below. py-2.5 lifts the pitch to 48px, so
                        // the 44px hit areas no longer touch.
                        className="flex flex-row items-center justify-between gap-4 py-2.5"
                      >
                        <p className="m-0 min-w-0 truncate text-sm leading-[1.43]">
                          {playlist.name}
                        </p>
                        <Switch
                          checked={!excluded}
                          onChange={(_, checked) => toggleExcluded(playlist.id, !checked)}
                          inputProps={{ 'aria-label': `Auto-download ${playlist.name}` }}
                          className="shrink-0"
                        />
                      </div>
                    );
                  })
                )}
              </div>
            )}

            <p className="m-0 pt-2 text-sm leading-[1.43]">
              Every <b>Download</b> runs entirely in your browser: the audio is fetched from the
              server buffer, converted to MP3 with ffmpeg.wasm and tagged with the title, artists,
              album, year, genre, cover art and the lyrics — synced lyrics are written as LRC
              timestamps — before being saved.
            </p>
            <span className="text-xs leading-[1.4] text-muted">
              Songs longer than 1 hour are not offered by the API.
            </span>
          </div>
        </Section>

        <Section title="Storage">
          <div className="flex flex-col gap-1">
            <div className="flex flex-row items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="m-0 text-sm leading-[1.43] font-semibold">Cached streams</p>
                <span className="block text-xs leading-[1.4] text-muted">
                  {isTauri
                    ? 'Songs played from the network are parked in the app cache, so replaying them needs no network. Copies older than a week are dropped automatically.'
                    : 'Covers kept by the browser cache; streamed audio itself lives in the browser’s HTTP cache.'}
                </span>
              </div>
              <div className="flex shrink-0 flex-row items-center gap-2">
                <span className="text-sm font-semibold tabular-nums text-muted">
                  {storage ? formatBytes(storage.cache) : '…'}
                </span>
                <Button color="error" className="shrink-0" onClick={() => void clearCache()}>
                  Clear
                </Button>
              </div>
            </div>

            <Divider />

            <div className="flex flex-row items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="m-0 text-sm leading-[1.43] font-semibold">Downloaded songs</p>
                <span className="block text-xs leading-[1.4] text-muted">
                  {storage
                    ? `${storage.count} song${storage.count === 1 ? '' : 's'} · ${formatBytes(
                        storage.bytes,
                      )} on this device`
                    : '…'}
                </span>
              </div>
              <Button className="shrink-0" onClick={() => navigate('/settings/downloads')}>
                Manage
              </Button>
            </div>

            {quota && (
              <>
                <Divider />

                <div className="flex flex-col gap-1">
                  <div className="flex flex-row items-center justify-between gap-4">
                    <div className="min-w-0">
                      <p className="m-0 text-sm leading-[1.43] font-semibold">Device storage</p>
                      <span className="block text-xs leading-[1.4] text-muted">
                        {formatBytes(quota.usage)} used of {formatBytes(quota.quota)} allowed
                        for this site — downloads, cache and all.
                      </span>
                    </div>
                    <span className="text-sm font-semibold tabular-nums text-muted">
                      {Math.round((quota.usage / quota.quota) * 100)}%
                    </span>
                  </div>
                  <div className="h-1 w-full overflow-hidden rounded-full bg-hover">
                    <div
                      className="h-full rounded-full bg-accent transition-[width] duration-300"
                      style={{
                        width: `${Math.min(100, (quota.usage / quota.quota) * 100)}%`,
                      }}
                    />
                  </div>
                </div>
              </>
            )}
          </div>
        </Section>

        <Section title="Playback">
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1">
              {PLAYBACK_SOURCE_MODES.map((mode: PlaybackSourceMode) => {
                const selected = playbackSourceMode === mode;
                return (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => updateSettings({ playbackSourceMode: mode })}
                    aria-pressed={selected}
                    className={cn(
                      'flex w-full cursor-pointer items-center justify-between gap-3 max-sm:min-h-11',
                      'rounded-[28px] border-0 px-[10px] py-[6px] text-left text-body hover:bg-hover',
                      selected && 'bg-[rgba(0,0,0,0.08)] dark:bg-[rgba(255,255,255,0.12)]',
                    )}
                  >
                    <div className="min-w-0">
                      <p className="m-0 text-sm leading-[1.43] font-semibold">
                        {PLAYBACK_SOURCE_MODE_LABELS[mode]}
                      </p>
                      {mode === 'auto' && (
                        <span className="block text-xs leading-[1.4] text-muted">
                          YouTube Music first, Render Relay when direct playback is blocked
                        </span>
                      )}
                      {mode === 'ytmusic' && (
                        <span className="block text-xs leading-[1.4] text-muted">
                          Direct from YouTube Music, no relay — browsers block direct
                          playback, so on this website it falls back to Render Relay
                        </span>
                      )}
                      {mode === 'render' && (
                        <span className="block text-xs leading-[1.4] text-muted">
                          Always through your Carmen server (Render)
                        </span>
                      )}
                    </div>
                    {selected && <CheckIcon color={whiteOnLight ? 'action' : 'primary'} sx={{ fontSize: 18 }} />}
                  </button>
                );
              })}
            </div>
            <span className="block text-xs leading-[1.4] text-muted">
              Applies from the next song. Downloaded songs always play from the device.
              Podcast episodes are not affected: their audio comes straight from the
              publisher&apos;s feed, never from YouTube Music or the relay.
            </span>
          </div>
        </Section>

        <Section title="Podcasts">
          <div className="flex flex-col gap-1">
            <div className="flex flex-row items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="m-0 text-sm leading-[1.43] font-semibold">
                  Skip sponsor segments (SponsorBlock)
                </p>
                <span className="block text-xs leading-[1.4] text-muted">
                  Skips sponsor, self-promotion and interaction segments on
                  YouTube-backed episodes, using the public SponsorBlock
                  database (sponsor.ajay.app, CC BY-NC-SA 4.0). Off by
                  default. RSS episodes have no YouTube id, so for them
                  there is nothing to skip — the toggle only fires for an
                  episode with a YouTube twin.
                </span>
              </div>
              <Switch
                checked={podcastSponsorBlock}
                onChange={(_, checked) => updateSettings({ podcastSponsorBlock: checked })}
                inputProps={{ 'aria-label': 'Skip sponsor segments (SponsorBlock)' }}
                className="shrink-0"
              />
            </div>
          </div>
        </Section>

        <Section title="Server">
          <div className="flex flex-col gap-2">
            <p className="m-0 text-sm leading-[1.43]">
              Optional override of the backend URL — leave the field empty to use the bundled
              default.
            </p>
            <TextField
              fullWidth
              size="small"
              value={apiBase}
              placeholder="http://localhost:8000"
              onChange={(event) => updateSettings({ apiBase: event.target.value })}
              inputProps={{ 'aria-label': 'Backend API base URL' }}
            />
          </div>
        </Section>

        {isTauri && info ? (
          <Section title="About">
            <div className="flex flex-col gap-2">
              <div className="flex flex-row items-center justify-between">
                <p className="m-0 text-sm leading-[1.43] font-semibold">Version</p>
                <Chip size="small" label={`v${info.version}`} variant="outlined" />
              </div>
              <div className="flex flex-row items-center justify-between">
                <p className="m-0 text-sm leading-[1.43] font-semibold">Platform</p>
                <Chip
                  size="small"
                  label={`${info.platform} · ${info.arch}`}
                  variant="outlined"
                />
              </div>
            </div>
          </Section>
        ) : null}

        <Section title="Credits">
          <div className="flex flex-col gap-[10px]">
            <div>
              <p className="m-0 text-sm leading-[1.43] font-bold">
                Zaid Ballour
              </p>
              <span className="text-xs leading-[1.4] text-muted">
                Design, development and maintenance of Carmen
              </span>
            </div>
            <div className="flex flex-row flex-wrap gap-2">
              <Credit
                href="https://github.com/z44d"
                name="GitHub"
                icon={<GitHubIcon fontSize="inherit" />}
                iconColor="text.primary"
              >
                @z44d
              </Credit>
              <Credit
                href="https://x.com/0z44d"
                name="X"
                icon={<XIcon fontSize="inherit" />}
                iconColor="text.primary"
              >
                @0z44d
              </Credit>
              <Credit
                href="https://t.me/zaidballour"
                name="Telegram"
                icon={<TelegramIcon fontSize="inherit" />}
                iconColor="#229ED9"
              >
                @zaidballour
              </Credit>
            </div>
          </div>
        </Section>
      </div>
    </Container>
  );
}
