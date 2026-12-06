/**
 * Web Audio engine — the real EQ + reverb path for the web player.
 *
 * Graph (built lazily, only when a setting actually needs it):
 *
 *   <audio> → MediaElementSource → 6 peaking BiquadFilters → ┬→ dry gain ─┐
 *                                                             └→ Convolver → wet gain ─┴→ master → destination
 *
 * The graph is created only when `needsAudioGraph(settings)` is true —
 * flat EQ + dry reverb leave the element playing directly, exactly as
 * before, so the default experience cannot regress. Once attached the
 * graph stays for the session: "off" is flat gains + wet 0, which is
 * transparent, and tearing a MediaElementSource down mid-track is
 * where the glitches live.
 *
 * CORS gate — the one way this could silence a song: a
 * MediaElementSourceNode outputs zeroes when its media is cross-origin
 * without `Access-Control-Allow-Origin`. Before attaching, the engine
 * probes the current URL with a 1-byte range fetch (cached per URL).
 * The Carmen relay answers `Access-Control-Allow-Origin: *`, downloaded
 * blobs are same-origin, and googlevideo direct URLs answer `*` too —
 * but if a source ever fails the probe the engine reports
 * `unavailable` and the element keeps playing directly, EQ-less, with
 * the panel saying so. A failed probe never breaks playback.
 *
 * Reverb impulse: generated noise with an exponential decay, not a
 * shipped audio file — no asset, no download, same room every time.
 *
 * Speed stays on the element (`playbackRate` / `preservesPitch`, owned
 * by PlayerContext), not in this graph. Crossfade stays on element
 * volumes, also in PlayerContext — the graph is shared by both
 * crossfade elements (two sources can feed one filter chain).
 */

import {
  EQ_BAND_Q,
  EQ_FREQUENCIES,
  needsAudioGraph,
  reverbMix,
  type AudioSettings,
} from './audioSettings';

/** What `ensure()` found for this track. */
export type GraphStatus = 'attached' | 'bypassed' | 'unavailable';

/** Length of the generated reverb impulse, in seconds. */
export const REVERB_IMPULSE_SECONDS = 1.8;
/** Decay exponent of the impulse envelope. */
export const REVERB_IMPULSE_DECAY = 3.5;

/**
 * Fill one impulse channel: white noise under a decaying envelope.
 * Pure (the randomness is injected) so tests can pin the shape with a
 * deterministic `random`.
 */
export function fillImpulseChannel(
  data: Float32Array,
  sampleRate: number,
  durationSeconds: number,
  decay: number,
  random: () => number,
): void {
  for (let i = 0; i < data.length; i += 1) {
    const t = i / sampleRate;
    const envelope = Math.pow(Math.max(0, 1 - t / durationSeconds), decay);
    data[i] = (random() * 2 - 1) * envelope;
  }
}

export interface AudioEngineDeps {
  /** Defaults to `() => new AudioContext()`. Injected in tests. */
  createContext?: () => AudioContext;
  /** Defaults to global `fetch`. Injected in tests. */
  fetchFn?: typeof fetch;
}

export class AudioEngine {
  private readonly createContext: () => AudioContext;
  private readonly fetchFn: typeof fetch;
  private context: AudioContext | null = null;
  private source: MediaElementAudioSourceNode | null = null;
  private attachedElement: HTMLAudioElement | null = null;
  private filters: BiquadFilterNode[] = [];
  private dryGain: GainNode | null = null;
  private wetGain: GainNode | null = null;
  private convolver: ConvolverNode | null = null;
  private impulseBuilt = false;
  /** URL → CORS probe result, so a track re-probes never. */
  private readonly probeCache = new Map<string, boolean>();

  constructor(deps: AudioEngineDeps = {}) {
    this.createContext = deps.createContext ?? (() => new AudioContext());
    this.fetchFn =
      deps.fetchFn ??
      ((...args: Parameters<typeof fetch>) => fetch(...args));
  }

  /** True when the graph is live on this exact element. */
  isAttachedTo(audio: HTMLAudioElement): boolean {
    return this.attachedElement === audio && this.source !== null;
  }

  /** Resume a suspended context — call from a user gesture (play taps). */
  resume(): void {
    if (this.context && this.context.state === 'suspended') {
      void this.context.resume().catch(() => {});
    }
  }

  /**
   * Make sure the graph matches `settings` for the element's current
   * source. Returns what the panel should show for this track.
   */
  async ensure(
    audio: HTMLAudioElement,
    url: string | null,
    settings: AudioSettings,
  ): Promise<GraphStatus> {
    if (!needsAudioGraph(settings)) return 'bypassed';
    if (this.isAttachedTo(audio)) {
      this.apply(settings);
      return 'attached';
    }
    if (!url || !(await this.probe(url))) return 'unavailable';
    if (this.attachedElement) {
      // Graph exists on the other crossfade element — move the source,
      // keep the filters (see retarget).
      this.retarget(audio);
    } else {
      this.attach(audio);
    }
    this.apply(settings);
    return 'attached';
  }

  /**
   * Is this URL safe to route through a MediaElementSourceNode?
   * Same-origin and local sources always are; anything else must
   * answer a CORS range probe. Results are cached per URL.
   */
  async probe(url: string): Promise<boolean> {
    const cached = this.probeCache.get(url);
    if (cached !== undefined) return cached;
    let ok: boolean;
    if (
      url.startsWith('blob:') ||
      url.startsWith('asset:') ||
      url.startsWith('carmen-cache:') ||
      url.startsWith('/') ||
      !/^https?:/i.test(url)
    ) {
      // Same-origin, app-local, or a custom scheme the webview serves
      // itself — no cross-origin fetch is involved at all.
      ok = true;
    } else {
      try {
        const response = await this.fetchFn(url, {
          method: 'GET',
          headers: { Range: 'bytes=0-0' },
          mode: 'cors',
          cache: 'no-store',
        });
        ok = response.ok || response.status === 206;
      } catch {
        ok = false;
      }
    }
    this.probeCache.set(url, ok);
    return ok;
  }

  /** Build the graph on `audio` (no-op when already attached to it). */
  attach(audio: HTMLAudioElement): void {
    if (this.isAttachedTo(audio)) return;
    if (!this.context) this.context = this.createContext();
    const ctx = this.context;
    // A fresh source per element: createMediaElementSource throws when
    // called twice for the same element, and an element's output is
    // permanently routed into the graph once one exists.
    if (this.source) {
      try {
        this.source.disconnect();
      } catch {
        /* already disconnected */
      }
      this.source = null;
    }
    this.source = ctx.createMediaElementSource(audio);
    this.filters = EQ_FREQUENCIES.map((frequency) => {
      const filter = ctx.createBiquadFilter();
      filter.type = 'peaking';
      filter.frequency.value = frequency;
      filter.Q.value = EQ_BAND_Q;
      filter.gain.value = 0;
      return filter;
    });
    this.dryGain = ctx.createGain();
    this.wetGain = ctx.createGain();
    this.wetGain.gain.value = 0;
    this.convolver = ctx.createConvolver();
    const master = ctx.createGain();

    let head: AudioNode = this.source;
    for (const filter of this.filters) {
      head.connect(filter);
      head = filter;
    }
    head.connect(this.dryGain);
    this.dryGain.connect(master);
    head.connect(this.convolver);
    this.convolver.connect(this.wetGain);
    this.wetGain.connect(master);
    master.connect(ctx.destination);

    this.attachedElement = audio;
  }

  /**
   * Point the existing graph at a different element (crossfade
   * adoption): the filters, reverb and gains are shared — only the
   * source node is rebuilt. A no-op until a graph exists.
   */
  retarget(audio: HTMLAudioElement): void {
    if (!this.context || this.filters.length === 0) return;
    if (this.isAttachedTo(audio)) return;
    if (this.source) {
      try {
        this.source.disconnect();
      } catch {
        /* already disconnected */
      }
    }
    this.source = this.context.createMediaElementSource(audio);
    this.source.connect(this.filters[0]!);
    this.attachedElement = audio;
  }

  /** Push settings into the live graph (no-op until attached). */
  apply(settings: AudioSettings): void {
    if (!this.context || this.filters.length === 0) return;
    const now = this.context.currentTime;
    const setGain = (param: AudioParam, value: number): void => {
      if (typeof param.setTargetAtTime === 'function') {
        param.setTargetAtTime(value, now, 0.03);
      } else {
        param.value = value;
      }
    };
    settings.eqGains.forEach((gain, index) => {
      const filter = this.filters[index];
      if (filter) setGain(filter.gain, settings.eqEnabled ? gain : 0);
    });
    if (this.convolver && !this.impulseBuilt) {
      this.convolver.buffer = this.buildImpulse();
      this.impulseBuilt = true;
    }
    const mix = reverbMix(settings.reverbEnabled ? settings.reverbAmount : 0);
    if (this.dryGain) setGain(this.dryGain.gain, mix.dry);
    if (this.wetGain) setGain(this.wetGain.gain, mix.wet);
  }

  /** The generated stereo reverb impulse for this context. */
  private buildImpulse(): AudioBuffer {
    const ctx = this.context!;
    const sampleRate = ctx.sampleRate;
    const length = Math.floor(sampleRate * REVERB_IMPULSE_SECONDS);
    const buffer = ctx.createBuffer(2, length, sampleRate);
    for (let channel = 0; channel < 2; channel += 1) {
      fillImpulseChannel(
        buffer.getChannelData(channel),
        sampleRate,
        REVERB_IMPULSE_SECONDS,
        REVERB_IMPULSE_DECAY,
        Math.random,
      );
    }
    return buffer;
  }
}
