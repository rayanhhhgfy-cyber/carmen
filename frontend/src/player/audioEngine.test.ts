/**
 * Web Audio engine — graph tests with a fake AudioContext.
 *
 * What is pinned here: the impulse shape, the CORS probe gate (local
 * URLs pass, a CORS failure keeps the graph off and never breaks
 * playback), the attach/apply/retarget wiring, and the bypass rule.
 * What is NOT tested here: real sound — jsdom has no AudioContext and
 * no speakers; the fake records the connections the driver relies on.
 */
import { describe, expect, it, vi } from 'vitest';

import { AudioEngine, fillImpulseChannel } from './audioEngine';
import { DEFAULT_AUDIO_SETTINGS } from './audioSettings';

interface FakeParam {
  value: number;
  setTargetAtTime: (value: number, when: number, tau: number) => void;
}

interface FakeNode {
  connect: (target: unknown) => void;
  disconnect: () => void;
  gain?: FakeParam;
  frequency?: FakeParam;
  Q?: FakeParam;
  type?: string;
  buffer?: unknown;
}

function fakeParam(): FakeParam {
  return {
    value: 0,
    setTargetAtTime: vi.fn(function (this: FakeParam, value: number) {
      this.value = value;
    }),
  };
}

function fakeNode(): FakeNode {
  return { connect: vi.fn(), disconnect: vi.fn() };
}

function fakeFilter(): FakeNode {
  return { ...fakeNode(), gain: fakeParam(), frequency: fakeParam(), Q: fakeParam(), type: '' };
}

function fakeGain(): FakeNode {
  return { ...fakeNode(), gain: fakeParam() };
}

interface FakeContext {
  createdSources: FakeNode[];
  filters: FakeNode[];
  gains: FakeNode[];
  convolver: FakeNode | null;
  destination: FakeNode;
  state: string;
  currentTime: number;
  sampleRate: number;
  resumed: boolean;
}

function makeFakeContext(): { ctx: FakeContext; factory: () => unknown } {
  const ctx: FakeContext = {
    createdSources: [],
    filters: [],
    gains: [],
    convolver: null,
    destination: fakeNode(),
    state: 'suspended',
    currentTime: 0,
    sampleRate: 44100,
    resumed: false,
  };
  const factory = () =>
    ({
      get state() {
        return ctx.state;
      },
      get currentTime() {
        return ctx.currentTime;
      },
      get sampleRate() {
        return ctx.sampleRate;
      },
      get destination() {
        return ctx.destination;
      },
      resume: () => {
        ctx.resumed = true;
        ctx.state = 'running';
        return Promise.resolve();
      },
      createMediaElementSource: (audio: unknown) => {
        const node = fakeNode();
        (node as unknown as Record<string, unknown>).element = audio;
        ctx.createdSources.push(node);
        return node;
      },
      createBiquadFilter: () => {
        const filter = fakeFilter();
        ctx.filters.push(filter);
        return filter;
      },
      createGain: () => {
        const gain = fakeGain();
        ctx.gains.push(gain);
        return gain;
      },
      createConvolver: () => {
        ctx.convolver = fakeNode();
        return ctx.convolver;
      },
      createBuffer: (_channels: number, length: number, _rate: number) => ({
        getChannelData: () => new Float32Array(length),
      }),
    }) as unknown as AudioContext;
  return { ctx, factory: factory as unknown as () => unknown };
}

function fakeAudio(): HTMLAudioElement {
  return {} as HTMLAudioElement;
}

describe('fillImpulseChannel', () => {
  it('starts loud and decays to silence', () => {
    const data = new Float32Array(Math.floor(44100 * 1.8));
    let seed = 0.5;
    fillImpulseChannel(data, 44100, 1.8, 3.5, () => {
      seed = (seed * 9301 + 49297) % 233280;
      return seed / 233280;
    });
    // First sample at full envelope, last samples ~0.
    expect(Math.abs(data[0]!)).toBeLessThanOrEqual(1);
    expect(Math.abs(data[data.length - 1]!)).toBeLessThan(0.001);
    // No sample ever exceeds its envelope.
    for (let i = 0; i < data.length; i += 997) {
      const t = i / 44100;
      const envelope = Math.pow(1 - t / 1.8, 3.5);
      expect(Math.abs(data[i]!)).toBeLessThanOrEqual(envelope + 1e-9);
    }
  });

  it('is silent with a zeroed random source past the start', () => {
    const data = new Float32Array(100);
    fillImpulseChannel(data, 100, 1, 3.5, () => 0.5);
    expect(data[0]).toBe(0); // (0.5 * 2 - 1) = 0
    expect(data[50]).toBe(0);
  });
});

describe('AudioEngine probe', () => {
  it('passes local URLs without a fetch', async () => {
    const fetchFn = vi.fn();
    const engine = new AudioEngine({ fetchFn: fetchFn as unknown as typeof fetch });
    expect(await engine.probe('blob:https://x/abc')).toBe(true);
    expect(await engine.probe('asset://localhost/song.mp3')).toBe(true);
    expect(await engine.probe('/stream?vidId=abc')).toBe(true);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('passes a CORS-clean remote URL and caches the answer', async () => {
    const fetchFn = vi.fn(async () => ({ ok: true, status: 206 }) as Response);
    const engine = new AudioEngine({ fetchFn: fetchFn as unknown as typeof fetch });
    const url = 'https://example.com/audio.mp3';
    expect(await engine.probe(url)).toBe(true);
    expect(await engine.probe(url)).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('fails a remote URL the browser refuses (no CORS headers)', async () => {
    const fetchFn = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    const engine = new AudioEngine({ fetchFn: fetchFn as unknown as typeof fetch });
    expect(await engine.probe('https://example.com/audio.mp3')).toBe(false);
  });

  it('fails a remote URL that answers non-OK', async () => {
    const fetchFn = vi.fn(async () => ({ ok: false, status: 403 }) as Response);
    const engine = new AudioEngine({ fetchFn: fetchFn as unknown as typeof fetch });
    expect(await engine.probe('https://example.com/audio.mp3')).toBe(false);
  });
});

describe('AudioEngine ensure/apply', () => {
  it('bypasses the graph for default settings', async () => {
    const { factory } = makeFakeContext();
    const engine = new AudioEngine({
      createContext: factory as unknown as () => AudioContext,
    });
    const audio = fakeAudio();
    expect(await engine.ensure(audio, 'https://example.com/a.mp3', DEFAULT_AUDIO_SETTINGS)).toBe(
      'bypassed',
    );
    expect(engine.isAttachedTo(audio)).toBe(false);
  });

  it('attaches the graph for a non-flat EQ and writes the gains', async () => {
    const { ctx, factory } = makeFakeContext();
    const fetchFn = vi.fn(async () => ({ ok: true, status: 206 }) as Response);
    const engine = new AudioEngine({
      createContext: factory as unknown as () => AudioContext,
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    const audio = fakeAudio();
    const settings = {
      ...DEFAULT_AUDIO_SETTINGS,
      eqGains: [6, 5, 2, 0, 0, 1] as [number, number, number, number, number, number],
    };
    expect(await engine.ensure(audio, 'https://example.com/a.mp3', settings)).toBe('attached');
    expect(engine.isAttachedTo(audio)).toBe(true);
    expect(ctx.filters).toHaveLength(6);
    expect(ctx.filters[0]!.type).toBe('peaking');
    expect(ctx.filters[0]!.frequency!.value).toBe(60);
    expect(ctx.filters[5]!.frequency!.value).toBe(16000);
    expect(ctx.filters[0]!.gain!.value).toBe(6);
    expect(ctx.filters[1]!.gain!.value).toBe(5);
    // Reverb off → dry full, wet zero.
    expect(ctx.gains[0]!.gain!.value).toBeCloseTo(1, 10);
    expect(ctx.gains[1]!.gain!.value).toBe(0);
  });

  it('reports unavailable and attaches nothing when the probe fails', async () => {
    const { factory } = makeFakeContext();
    const fetchFn = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    const engine = new AudioEngine({
      createContext: factory as unknown as () => AudioContext,
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    const audio = fakeAudio();
    const settings = {
      ...DEFAULT_AUDIO_SETTINGS,
      eqGains: [6, 0, 0, 0, 0, 0] as [number, number, number, number, number, number],
    };
    expect(await engine.ensure(audio, 'https://example.com/a.mp3', settings)).toBe(
      'unavailable',
    );
    expect(engine.isAttachedTo(audio)).toBe(false);
  });

  it('mixes reverb wet/dry from the amount', async () => {
    const { ctx, factory } = makeFakeContext();
    const engine = new AudioEngine({
      createContext: factory as unknown as () => AudioContext,
    });
    const audio = fakeAudio();
    const settings = {
      ...DEFAULT_AUDIO_SETTINGS,
      reverbEnabled: true,
      reverbAmount: 1,
    };
    expect(await engine.ensure(audio, 'blob:https://x/abc', settings)).toBe('attached');
    // dry = 1 - 0.3 = 0.7, wet = 0.5 at full amount.
    expect(ctx.gains[0]!.gain!.value).toBeCloseTo(0.7, 10);
    expect(ctx.gains[1]!.gain!.value).toBeCloseTo(0.5, 10);
    expect(ctx.convolver!.buffer).toBeDefined();
  });

  it('retargets the shared graph to the other crossfade element', async () => {
    const { ctx, factory } = makeFakeContext();
    const engine = new AudioEngine({
      createContext: factory as unknown as () => AudioContext,
    });
    const first = fakeAudio();
    const second = fakeAudio();
    const settings = {
      ...DEFAULT_AUDIO_SETTINGS,
      eqGains: [3, 0, 0, 0, 0, 0] as [number, number, number, number, number, number],
    };
    await engine.ensure(first, 'blob:https://x/a', settings);
    expect(ctx.createdSources).toHaveLength(1);
    engine.retarget(second);
    expect(engine.isAttachedTo(second)).toBe(true);
    expect(engine.isAttachedTo(first)).toBe(false);
    expect(ctx.createdSources).toHaveLength(2);
    // Same six filters, not rebuilt.
    expect(ctx.filters).toHaveLength(6);
  });

  it('resumes a suspended context', () => {
    const { ctx, factory } = makeFakeContext();
    const engine = new AudioEngine({
      createContext: factory as unknown as () => AudioContext,
    });
    engine.attach(fakeAudio());
    engine.resume();
    expect(ctx.resumed).toBe(true);
  });
});
