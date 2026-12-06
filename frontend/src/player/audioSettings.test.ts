/**
 * Audio settings — pure-model tests.
 *
 * What is pinned here: the preset tables, clamping, the
 * preset-matching rule (a hand-moved band becomes `custom`), the
 * graph-needed rule (flat EQ + dry reverb never touches the element),
 * the equal-power crossfade curve, the reverb mix, and stored-settings
 * repair. What is NOT tested here: the graph itself (`audioEngine`)
 * and the PlayerContext driver, which need a browser.
 */
import { describe, expect, it } from 'vitest';

import {
  clampCrossfade,
  clampEqGain,
  clampReverbAmount,
  clampSpeed,
  crossfadeGains,
  DEFAULT_AUDIO_SETTINGS,
  EQ_FREQUENCIES,
  eqGainsForPreset,
  formatCrossfade,
  formatFrequency,
  formatSpeed,
  isEqFlat,
  loadAudioSettings,
  needsAudioGraph,
  normalizeAudioSettings,
  presetMatchingGains,
  reverbMix,
  saveAudioSettings,
} from './audioSettings';

describe('EQ bands and presets', () => {
  it('has six mpv-style bands from 60 Hz to 16 kHz', () => {
    expect(EQ_FREQUENCIES).toEqual([60, 250, 1000, 4000, 8000, 16000]);
  });

  it('flat is all zeros and matches itself', () => {
    expect(eqGainsForPreset('flat')).toEqual([0, 0, 0, 0, 0, 0]);
    expect(presetMatchingGains([0, 0, 0, 0, 0, 0])).toBe('flat');
  });

  it('every preset has six gains inside ±12 dB', () => {
    for (const id of ['bass', 'treble', 'vocal', 'rock', 'pop', 'jazz', 'classical'] as const) {
      const gains = eqGainsForPreset(id);
      expect(gains).toHaveLength(6);
      for (const gain of gains) {
        expect(gain).toBeGreaterThanOrEqual(-12);
        expect(gain).toBeLessThanOrEqual(12);
      }
      expect(presetMatchingGains(gains)).toBe(id);
    }
  });

  it('bass boosts the lows, treble boosts the highs', () => {
    expect(eqGainsForPreset('bass')[0]).toBeGreaterThan(0);
    expect(eqGainsForPreset('bass')[5]).toBeLessThanOrEqual(1);
    expect(eqGainsForPreset('treble')[5]).toBeGreaterThan(0);
    expect(eqGainsForPreset('treble')[0]).toBe(0);
  });

  it('a hand-moved band becomes custom', () => {
    expect(presetMatchingGains([0, 0, 1, 0, 0, 0])).toBe('custom');
    expect(isEqFlat([0, 0, 0, 0, 0, 0])).toBe(true);
    expect(isEqFlat([0, 0, 1, 0, 0, 0])).toBe(false);
  });

  it('preset gains are copies, not the shared table', () => {
    const gains = eqGainsForPreset('rock');
    gains[0] = 99;
    expect(eqGainsForPreset('rock')[0]).not.toBe(99);
  });
});

describe('clamping', () => {
  it('clamps EQ gains to ±12 dB and non-finite to 0', () => {
    expect(clampEqGain(20)).toBe(12);
    expect(clampEqGain(-20)).toBe(-12);
    expect(clampEqGain(Number.NaN)).toBe(0);
  });

  it('clamps speed to 0.5–2.0 and non-finite to 1', () => {
    expect(clampSpeed(3)).toBe(2);
    expect(clampSpeed(0.1)).toBe(0.5);
    expect(clampSpeed(Number.NaN)).toBe(1);
  });

  it('clamps reverb amount to 0–1', () => {
    expect(clampReverbAmount(2)).toBe(1);
    expect(clampReverbAmount(-1)).toBe(0);
  });

  it('clamps crossfade to an offered duration (nearest below)', () => {
    expect(clampCrossfade(0)).toBe(0);
    expect(clampCrossfade(3)).toBe(2);
    expect(clampCrossfade(5)).toBe(4);
    expect(clampCrossfade(12)).toBe(12);
    expect(clampCrossfade(99)).toBe(12);
    expect(clampCrossfade(-4)).toBe(0);
  });
});

describe('needsAudioGraph', () => {
  it('defaults need no graph — the element plays directly', () => {
    expect(needsAudioGraph(DEFAULT_AUDIO_SETTINGS)).toBe(false);
  });

  it('a non-flat EQ needs the graph, a flat one does not', () => {
    expect(needsAudioGraph({ ...DEFAULT_AUDIO_SETTINGS, eqGains: [3, 0, 0, 0, 0, 0] })).toBe(
      true,
    );
    expect(
      needsAudioGraph({ ...DEFAULT_AUDIO_SETTINGS, eqGains: [0, 0, 0, 0, 0, 0] }),
    ).toBe(false);
  });

  it('a disabled EQ never needs the graph even with gains set', () => {
    expect(
      needsAudioGraph({
        ...DEFAULT_AUDIO_SETTINGS,
        eqEnabled: false,
        eqGains: [6, 6, 6, 6, 6, 6],
      }),
    ).toBe(false);
  });

  it('reverb needs the graph only when on with an amount', () => {
    expect(
      needsAudioGraph({ ...DEFAULT_AUDIO_SETTINGS, reverbEnabled: true, reverbAmount: 0.4 }),
    ).toBe(true);
    expect(
      needsAudioGraph({ ...DEFAULT_AUDIO_SETTINGS, reverbEnabled: true, reverbAmount: 0 }),
    ).toBe(false);
    expect(
      needsAudioGraph({ ...DEFAULT_AUDIO_SETTINGS, reverbEnabled: false, reverbAmount: 0.9 }),
    ).toBe(false);
  });
});

describe('crossfade curve', () => {
  it('starts on the outgoing track and ends on the incoming one', () => {
    expect(crossfadeGains(0)).toEqual({ from: 1, to: 0 });
    expect(crossfadeGains(1)).toEqual({ from: 0, to: 1 });
  });

  it('is equal-power at the midpoint (no loudness dip)', () => {
    const mid = crossfadeGains(0.5);
    expect(mid.from).toBeCloseTo(Math.SQRT1_2, 10);
    expect(mid.to).toBeCloseTo(Math.SQRT1_2, 10);
    expect(mid.from ** 2 + mid.to ** 2).toBeCloseTo(1, 10);
  });

  it('clamps progress outside 0–1', () => {
    expect(crossfadeGains(-1)).toEqual({ from: 1, to: 0 });
    expect(crossfadeGains(2)).toEqual({ from: 0, to: 1 });
  });
});

describe('reverb mix', () => {
  it('is dry at 0 and never fully wet', () => {
    expect(reverbMix(0)).toEqual({ dry: 1, wet: 0 });
    expect(reverbMix(1).wet).toBeLessThanOrEqual(0.5);
    expect(reverbMix(1).dry).toBeGreaterThan(0);
  });

  it('grows the wet path with the amount', () => {
    expect(reverbMix(0.8).wet).toBeGreaterThan(reverbMix(0.2).wet);
  });
});

describe('formatting', () => {
  it('formats frequencies, speeds and crossfades', () => {
    expect(formatFrequency(60)).toBe('60 Hz');
    expect(formatFrequency(1000)).toBe('1 kHz');
    expect(formatFrequency(16000)).toBe('16 kHz');
    expect(formatSpeed(1)).toBe('1×');
    expect(formatSpeed(1.25)).toBe('1.25×');
    expect(formatCrossfade(0)).toBe('Off');
    expect(formatCrossfade(6)).toBe('6s');
  });
});

describe('stored settings', () => {
  function memoryStore(initial?: string): Pick<Storage, 'getItem' | 'setItem'> {
    let value = initial ?? null;
    return {
      getItem: () => value,
      setItem: (_key: string, next: string) => {
        value = next;
      },
    };
  }

  it('repairs garbage instead of crashing', () => {
    expect(normalizeAudioSettings(null)).toEqual(DEFAULT_AUDIO_SETTINGS);
    expect(normalizeAudioSettings('nope')).toEqual(DEFAULT_AUDIO_SETTINGS);
    expect(normalizeAudioSettings({ speed: 99, eqGains: [1, 2] })).toMatchObject({
      speed: 2,
      eqGains: [0, 0, 0, 0, 0, 0],
    });
    expect(normalizeAudioSettings({ eqPreset: 'nope' }).eqPreset).toBe('flat');
    expect(normalizeAudioSettings({ eqGains: [0, 0, 0, 0, 0, 99] }).eqGains[5]).toBe(12);
  });

  it('round-trips through storage', () => {
    const store = memoryStore();
    const settings = {
      ...DEFAULT_AUDIO_SETTINGS,
      speed: 1.5,
      crossfadeSeconds: 6,
      eqPreset: 'rock' as const,
      eqGains: eqGainsForPreset('rock'),
    };
    saveAudioSettings(settings, store);
    expect(loadAudioSettings(store)).toEqual(settings);
  });

  it('loads defaults from empty storage', () => {
    expect(loadAudioSettings(memoryStore())).toEqual(DEFAULT_AUDIO_SETTINGS);
    expect(loadAudioSettings(memoryStore('not json'))).toEqual(DEFAULT_AUDIO_SETTINGS);
  });
});
