/**
 * Audio settings — the shared parameter model for Carmen's real audio
 * controls (Phase 2): a 6-band equalizer with presets, playback speed,
 * reverb and crossfade.
 *
 * This module is pure: no React, no DOM, no `<audio>` element. The
 * PlayerContext driver owns the element and the Web Audio graph
 * (`audioEngine.ts`); the iOS app mirrors these same numbers in
 * `ios/Carmen/State/AudioSettings.swift`. Everything here is pinned by
 * `audioSettings.test.ts`.
 *
 * Bands — Spotless check (2026-12-06): Spotless ships NO equalizer at
 * all. Its `player_configs.json` is literally `[]` and a code search of
 * fjenn/spotless-publik finds no equalizer, speed, reverb or crossfade
 * code — there were no Spotless preset values to port. The bands below
 * are the mpv `equalizer` filter's classic 6-band subset of its 10-band
 * ladder (31/62/125/250/500/1k/2k/4k/8k/16k Hz): 60, 250, 1k, 4k, 8k,
 * 16k Hz, and the presets are standard curves written for those bands.
 * If Spotless ever gains an EQ, the presets here are the place to align.
 *
 * Pitch — deliberately NOT a setting here. Independent pitch shift
 * (semitones at unchanged tempo) is not available in plain Web Audio —
 * the only honest web control is speed with `preservesPitch` on/off —
 * and AVPlayer on iOS exposes no pitch API either, so a pitch slider
 * on either platform would be a fake control. Speed + the
 * preserve-pitch toggle are the real controls; see the panel copy.
 */

/** Centre frequencies of the six EQ bands, in Hz. */
export const EQ_FREQUENCIES = [60, 250, 1000, 4000, 8000, 16000] as const;

/** EQ gain range, in dB. */
export const EQ_GAIN_MIN_DB = -12;
export const EQ_GAIN_MAX_DB = 12;

/** Peaking-filter width for the EQ bands (Q = 1 ≈ one octave wide). */
export const EQ_BAND_Q = 1;

/** Preset ids. `custom` means the user moved a band by hand. */
export type EqPresetId =
  | 'flat'
  | 'bass'
  | 'treble'
  | 'vocal'
  | 'rock'
  | 'pop'
  | 'jazz'
  | 'classical'
  | 'custom';

/** A preset's six band gains, in dB, in `EQ_FREQUENCIES` order. */
export type EqGains = [number, number, number, number, number, number];

/** The presets, in the order the panel shows them. */
export const EQ_PRESETS: Readonly<Record<Exclude<EqPresetId, 'custom'>, EqGains>> = {
  flat: [0, 0, 0, 0, 0, 0],
  bass: [6, 5, 2, 0, 0, 1],
  treble: [0, 0, 0, 2, 4, 6],
  vocal: [-2, -1, 1, 4, 3, 1],
  rock: [5, 3, -1, 2, 4, 5],
  pop: [2, 3, 0, 1, 3, 4],
  jazz: [4, 2, -1, 2, 3, 4],
  classical: [3, 1, -1, 0, 2, 4],
} as const;

/** Preset ids the picker offers (custom is never picked, only derived). */
export const EQ_PRESET_IDS = [
  'flat',
  'bass',
  'treble',
  'vocal',
  'rock',
  'pop',
  'jazz',
  'classical',
] as const;

/** English + Arabic labels for the presets. */
export const EQ_PRESET_LABELS: Record<EqPresetId, { en: string; ar: string }> = {
  flat: { en: 'Flat', ar: 'مسطّح' },
  bass: { en: 'Bass Boost', ar: 'تعزيز الجهير' },
  treble: { en: 'Treble Boost', ar: 'تعزيز الحدة' },
  vocal: { en: 'Vocal', ar: 'صوتي' },
  rock: { en: 'Rock', ar: 'روك' },
  pop: { en: 'Pop', ar: 'بوب' },
  jazz: { en: 'Jazz', ar: 'جاز' },
  classical: { en: 'Classical', ar: 'كلاسيكي' },
  custom: { en: 'Custom', ar: 'مخصّص' },
};

/** Playback speed range. */
export const SPEED_MIN = 0.5;
export const SPEED_MAX = 2;
export const SPEED_STEP = 0.05;

/** Speed chips the panel offers as one-tap jumps. */
export const SPEED_QUICK = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

/** Crossfade durations the panel offers, in seconds (`0` = off). */
export const CROSSFADE_OPTIONS = [0, 2, 4, 6, 8, 12] as const;

/** Reverb amount is a 0–1 mix, shown to the user as a percentage. */
export const REVERB_MAX_WET = 0.5;

/**
 * Everything the audio panel edits, persisted per device in
 * localStorage (`AUDIO_SETTINGS_STORAGE_KEY`). The iOS app persists
 * the same shape's speed / preserve-pitch / crossfade fields in
 * UserDefaults; EQ + reverb are web-only until the iOS engine phase
 * (see the module header — AVPlayer cannot host them).
 */
export interface AudioSettings {
  /** Active preset; `'custom'` when the user moved a band by hand. */
  eqPreset: EqPresetId;
  /** Six band gains in dB, in `EQ_FREQUENCIES` order. */
  eqGains: EqGains;
  /** Master EQ switch — off bypasses the bands even with gains set. */
  eqEnabled: boolean;
  /** Playback speed, 0.5–2.0. */
  speed: number;
  /** Keep the pitch when the speed changes (else speed shifts pitch). */
  preservePitch: boolean;
  /** Reverb on/off. */
  reverbEnabled: boolean;
  /** Reverb mix, 0–1. */
  reverbAmount: number;
  /** Crossfade between tracks, in seconds (`0` = off). */
  crossfadeSeconds: number;
}

/** The out-of-the-box settings: flat EQ, 1× speed, no effects. */
export const DEFAULT_AUDIO_SETTINGS: AudioSettings = {
  eqPreset: 'flat',
  eqGains: [0, 0, 0, 0, 0, 0],
  eqEnabled: true,
  speed: 1,
  preservePitch: true,
  reverbEnabled: false,
  reverbAmount: 0.4,
  crossfadeSeconds: 0,
};

export const AUDIO_SETTINGS_STORAGE_KEY = 'carmen.audioSettings.v1';

/** Clamp an EQ gain to the ±12 dB range. */
export function clampEqGain(gain: number): number {
  if (!Number.isFinite(gain)) return 0;
  return Math.min(EQ_GAIN_MAX_DB, Math.max(EQ_GAIN_MIN_DB, gain));
}

/** Clamp a speed to the 0.5–2.0 range. */
export function clampSpeed(speed: number): number {
  if (!Number.isFinite(speed)) return 1;
  return Math.min(SPEED_MAX, Math.max(SPEED_MIN, speed));
}

/** Clamp a reverb amount to 0–1. */
export function clampReverbAmount(amount: number): number {
  if (!Number.isFinite(amount)) return 0;
  return Math.min(1, Math.max(0, amount));
}

/** Clamp a crossfade to one of the offered durations (nearest below). */
export function clampCrossfade(seconds: number): number {
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  let picked = 0;
  for (const option of CROSSFADE_OPTIONS) {
    if (option <= seconds) picked = option;
  }
  return picked;
}

/** The gains of a preset (a copy — never the shared tuple). */
export function eqGainsForPreset(preset: Exclude<EqPresetId, 'custom'>): EqGains {
  return [...EQ_PRESETS[preset]] as EqGains;
}

/** True when every band sits at 0 dB. */
export function isEqFlat(gains: readonly number[]): boolean {
  return gains.every((gain) => gain === 0);
}

/** The preset whose gains match exactly, or `'custom'` when none does. */
export function presetMatchingGains(gains: readonly number[]): EqPresetId {
  for (const id of EQ_PRESET_IDS) {
    if (EQ_PRESETS[id].every((gain, index) => gain === gains[index])) return id;
  }
  return 'custom';
}

/**
 * Does this setting need the Web Audio graph at all? Only a non-flat
 * EQ or reverb does — a flat EQ and dry reverb are transparent, so the
 * element keeps playing directly and nothing about the current stream
 * can break (see `audioEngine.ts` on the CORS gate).
 */
export function needsAudioGraph(settings: AudioSettings): boolean {
  if (settings.eqEnabled && !isEqFlat(settings.eqGains)) return true;
  if (settings.reverbEnabled && settings.reverbAmount > 0) return true;
  return false;
}

/**
 * Equal-power crossfade gains at progress `t` (0 = outgoing only,
 * 1 = incoming only): cosine / sine, so the summed loudness stays
 * level through the overlap instead of dipping in the middle.
 */
export function crossfadeGains(t: number): { from: number; to: number } {
  const clamped = Math.min(1, Math.max(0, t));
  const angle = (clamped * Math.PI) / 2;
  // cos(π/2) is 6.12e-17, not 0 — snap the dust so the fade ends at
  // exactly 0 / 1, which is what the adoption step relies on.
  const snap = (value: number): number => (Math.abs(value) < 1e-12 ? 0 : value);
  return { from: snap(Math.cos(angle)), to: snap(Math.sin(angle)) };
}

/**
 * Reverb dry/wet mix for an amount 0–1: the wet path tops out at
 * `REVERB_MAX_WET` so the original always stays present, and the dry
 * path dips slightly as the room grows.
 */
export function reverbMix(amount: number): { dry: number; wet: number } {
  const clamped = clampReverbAmount(amount);
  return { dry: 1 - clamped * 0.3, wet: clamped * REVERB_MAX_WET };
}

/** `60` → `"60 Hz"`, `1000` → `"1 kHz"`, `16000` → `"16 kHz"`. */
export function formatFrequency(hz: number): string {
  return hz >= 1000 ? `${hz / 1000} kHz` : `${hz} Hz`;
}

/** `1` → `"1×"`, `1.25` → `"1.25×"`. */
export function formatSpeed(speed: number): string {
  return `${Number(speed.toFixed(2))}×`;
}

/** `0` → `"Off"`, `6` → `"6s"`. */
export function formatCrossfade(seconds: number): string {
  return seconds === 0 ? 'Off' : `${seconds}s`;
}

/**
 * Validate + repair a stored settings object. Unknown fields, bad
 * numbers and wrong-length gain arrays fall back to the defaults
 * instead of crashing the panel — a stored object from an older build
 * just loses the fields it does not understand.
 */
export function normalizeAudioSettings(raw: unknown): AudioSettings {
  const defaults = DEFAULT_AUDIO_SETTINGS;
  if (!raw || typeof raw !== 'object') return { ...defaults, eqGains: [...defaults.eqGains] };
  const value = raw as Partial<AudioSettings>;
  const preset =
    typeof value.eqPreset === 'string' &&
    (EQ_PRESET_IDS as readonly string[]).includes(value.eqPreset)
      ? (value.eqPreset as Exclude<EqPresetId, 'custom'>)
      : 'flat';
  const gainsRaw = Array.isArray(value.eqGains) ? value.eqGains : null;
  const gains: EqGains =
    gainsRaw && gainsRaw.length === EQ_FREQUENCIES.length
      ? (gainsRaw.map((gain) => clampEqGain(Number(gain))) as EqGains)
      : eqGainsForPreset(preset);
  const crossfade =
    typeof value.crossfadeSeconds === 'number'
      ? clampCrossfade(value.crossfadeSeconds)
      : defaults.crossfadeSeconds;
  return {
    eqPreset: presetMatchingGains(gains) === 'custom' && preset === 'flat' ? 'custom' : preset,
    eqGains: gains,
    eqEnabled: typeof value.eqEnabled === 'boolean' ? value.eqEnabled : defaults.eqEnabled,
    speed: typeof value.speed === 'number' ? clampSpeed(value.speed) : defaults.speed,
    preservePitch:
      typeof value.preservePitch === 'boolean' ? value.preservePitch : defaults.preservePitch,
    reverbEnabled:
      typeof value.reverbEnabled === 'boolean' ? value.reverbEnabled : defaults.reverbEnabled,
    reverbAmount:
      typeof value.reverbAmount === 'number'
        ? clampReverbAmount(value.reverbAmount)
        : defaults.reverbAmount,
    crossfadeSeconds: crossfade,
  };
}

/** Read the persisted settings (defaults when nothing is stored). */
export function loadAudioSettings(storage?: Pick<Storage, 'getItem'>): AudioSettings {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined);
    const raw = store?.getItem(AUDIO_SETTINGS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_AUDIO_SETTINGS, eqGains: [...DEFAULT_AUDIO_SETTINGS.eqGains] };
    return normalizeAudioSettings(JSON.parse(raw) as unknown);
  } catch {
    return { ...DEFAULT_AUDIO_SETTINGS, eqGains: [...DEFAULT_AUDIO_SETTINGS.eqGains] };
  }
}

/** Persist the settings (best-effort — a full or blocked store is not fatal). */
export function saveAudioSettings(
  settings: AudioSettings,
  storage?: Pick<Storage, 'setItem'>,
): void {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined);
    store?.setItem(AUDIO_SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    /* storage unavailable — the session keeps working, nothing persists */
  }
}
