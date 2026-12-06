/**
 * Audio panel — the real audio controls (Phase 2), fourth tab of the
 * Now Playing sheet.
 *
 * Sections: a 6-band equalizer with presets and a curve graph, playback
 * speed with pitch preservation, reverb, and crossfade. Everything here
 * is a real control wired through `useAudioSettings` — there is no
 * decorative knob: when a platform cannot do something, the panel says
 * so instead of showing it (see the pitch note below).
 *
 * Pitch — the panel deliberately has NO pitch slider. Independent pitch
 * shift (semitones at unchanged tempo) is not available in plain Web
 * Audio, so a slider would be a fake control. Speed with "Preserve
 * pitch" off is the honest equivalent: the pitch follows the speed.
 */
import { useAudioSettings } from '../player/PlayerContext';
import {
  CROSSFADE_OPTIONS,
  EQ_FREQUENCIES,
  EQ_GAIN_MAX_DB,
  EQ_GAIN_MIN_DB,
  EQ_PRESET_IDS,
  EQ_PRESET_LABELS,
  SPEED_MAX,
  SPEED_MIN,
  SPEED_QUICK,
  SPEED_STEP,
  formatCrossfade,
  formatFrequency,
  formatSpeed,
} from '../player/audioSettings';
import { cn } from '../utils/cn';

/** Small on/off switch in the sheet's language (accent when on). */
function Switch({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className={cn(
        'relative h-7 w-12 shrink-0 rounded-full transition-colors',
        checked ? 'bg-accent' : 'bg-disabled',
      )}
    >
      <span
        className={cn(
          'absolute top-0.5 size-6 rounded-full bg-white shadow transition-all',
          checked ? 'left-[22px]' : 'left-0.5',
        )}
      />
    </button>
  );
}

/** Section title, English with its Arabic gloss. */
function SectionTitle({ en, ar }: { en: string; ar: string }) {
  return (
    <h3 className="text-[13px] font-bold text-body">
      {en} <span className="font-semibold text-muted">· {ar}</span>
    </h3>
  );
}

/** Smooth SVG path through the six band gains (Catmull-Rom → Bézier). */
function eqCurvePath(gains: readonly number[]): string {
  const width = 300;
  const height = 80;
  const padX = 20;
  const points = gains.map((gain, index) => {
    const x = padX + (index * (width - padX * 2)) / (gains.length - 1);
    const y = height / 2 - (gain / EQ_GAIN_MAX_DB) * (height / 2 - 8);
    return { x, y };
  });
  if (points.length < 2) return '';
  let path = `M ${points[0]!.x} ${points[0]!.y}`;
  for (let i = 0; i < points.length - 1; i += 1) {
    const p0 = points[Math.max(0, i - 1)]!;
    const p1 = points[i]!;
    const p2 = points[i + 1]!;
    const p3 = points[Math.min(points.length - 1, i + 2)]!;
    const c1x = p1.x + (p2.x - p0.x) / 6;
    const c1y = p1.y + (p2.y - p0.y) / 6;
    const c2x = p2.x - (p3.x - p1.x) / 6;
    const c2y = p2.y - (p3.y - p1.y) / 6;
    path += ` C ${c1x} ${c1y}, ${c2x} ${c2y}, ${p2.x} ${p2.y}`;
  }
  return path;
}

/** One vertical EQ band slider (a rotated native range input). */
function EqSlider({
  frequency,
  gain,
  disabled,
  onChange,
}: {
  frequency: number;
  gain: number;
  disabled: boolean;
  onChange: (gain: number) => void;
}) {
  return (
    <div className="flex w-12 shrink-0 flex-col items-center gap-1">
      <span className="text-[11px] font-semibold tabular-nums text-body">
        {gain > 0 ? `+${gain}` : `${gain}`} dB
      </span>
      <div className="relative h-36 w-8">
        <input
          type="range"
          min={EQ_GAIN_MIN_DB}
          max={EQ_GAIN_MAX_DB}
          step={0.5}
          value={gain}
          disabled={disabled}
          aria-label={`${formatFrequency(frequency)} band`}
          onChange={(event) => onChange(Number(event.target.value))}
          className="absolute left-1/2 top-1/2 h-8 w-36 -translate-x-1/2 -translate-y-1/2 -rotate-90 cursor-pointer accent-[var(--app-accent)] disabled:cursor-not-allowed disabled:opacity-40"
        />
      </div>
      <span className="text-[11px] text-muted">{formatFrequency(frequency)}</span>
    </div>
  );
}

export default function AudioPanel() {
  const audio = useAudioSettings();
  const { settings } = audio;

  return (
    <div className="flex h-full flex-col gap-6 overflow-y-auto px-4 py-4 md:px-6">
      {/* ── Equalizer ─────────────────────────────────────────── */}
      <section aria-label="Equalizer" className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <SectionTitle en="Equalizer" ar="المعادل الصوتي" />
          <Switch
            checked={settings.eqEnabled}
            onChange={audio.setEqEnabled}
            label="Equalizer on or off"
          />
        </div>

        {/* Preset chips */}
        <div
          className="flex gap-1.5 overflow-x-auto pb-1"
          role="group"
          aria-label="Equalizer presets"
        >
          {EQ_PRESET_IDS.map((id) => {
            const active = settings.eqPreset === id;
            return (
              <button
                key={id}
                type="button"
                title={EQ_PRESET_LABELS[id].ar}
                aria-pressed={active}
                onClick={() => audio.setEqPreset(id)}
                disabled={!settings.eqEnabled}
                className={cn(
                  'shrink-0 rounded-full px-3 py-1.5 text-xs font-semibold transition-colors',
                  'focus-visible:outline-2 focus-visible:outline-accent',
                  'disabled:cursor-not-allowed disabled:opacity-40',
                  active
                    ? 'bg-accent-fg/14 text-accent-fg'
                    : 'bg-surface text-muted hover:bg-hover hover:text-body',
                )}
              >
                {EQ_PRESET_LABELS[id].en}
              </button>
            );
          })}
          {settings.eqPreset === 'custom' && (
            <span className="shrink-0 rounded-full bg-accent-fg/14 px-3 py-1.5 text-xs font-semibold text-accent-fg">
              Custom · مخصّص
            </span>
          )}
        </div>

        {/* Curve graph */}
        <div
          aria-hidden
          className={cn(
            'rounded-[20px] border border-line bg-surface/60 px-2 py-1',
            !settings.eqEnabled && 'opacity-40',
          )}
        >
          <svg viewBox="0 0 300 80" className="h-20 w-full">
            <line
              x1="0"
              y1="40"
              x2="300"
              y2="40"
              stroke="currentColor"
              strokeOpacity="0.2"
              strokeDasharray="3 4"
            />
            <path
              d={`${eqCurvePath(settings.eqGains)} L 280 80 L 20 80 Z`}
              fill="var(--app-accent)"
              fillOpacity="0.12"
            />
            <path
              d={eqCurvePath(settings.eqGains)}
              fill="none"
              stroke="var(--app-accent)"
              strokeWidth="2.5"
              strokeLinecap="round"
            />
            {settings.eqGains.map((gain, index) => (
              <circle
                key={EQ_FREQUENCIES[index]}
                cx={20 + (index * 260) / 5}
                cy={40 - (gain / EQ_GAIN_MAX_DB) * 32}
                r="3.5"
                fill="var(--app-accent)"
              />
            ))}
          </svg>
        </div>

        {/* Band sliders */}
        <div className="flex justify-between gap-1">
          {EQ_FREQUENCIES.map((frequency, index) => (
            <EqSlider
              key={frequency}
              frequency={frequency}
              gain={settings.eqGains[index]!}
              disabled={!settings.eqEnabled}
              onChange={(gain) => audio.setEqGain(index, gain)}
            />
          ))}
        </div>

        {audio.graphStatus === 'unavailable' && (
          <p className="text-xs leading-relaxed text-muted">
            Audio effects can&apos;t reach this track — its stream doesn&apos;t let the
            browser process it, so it plays unprocessed. Picking another source
            (or a downloaded copy) brings the effects back.
          </p>
        )}
      </section>

      {/* ── Speed ─────────────────────────────────────────────── */}
      <section aria-label="Playback speed" className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <SectionTitle en="Speed" ar="السرعة" />
          <span className="text-[13px] font-bold tabular-nums text-accent-fg">
            {formatSpeed(settings.speed)}
          </span>
        </div>
        <input
          type="range"
          min={SPEED_MIN}
          max={SPEED_MAX}
          step={SPEED_STEP}
          value={settings.speed}
          aria-label="Playback speed"
          onChange={(event) => audio.setSpeed(Number(event.target.value))}
          className="w-full cursor-pointer accent-[var(--app-accent)]"
        />
        <div className="flex gap-1.5" role="group" aria-label="Speed presets">
          {SPEED_QUICK.map((speed) => {
            const active = settings.speed === speed;
            return (
              <button
                key={speed}
                type="button"
                aria-pressed={active}
                onClick={() => audio.setSpeed(speed)}
                className={cn(
                  'flex-1 rounded-full px-2 py-1.5 text-xs font-semibold tabular-nums transition-colors',
                  'focus-visible:outline-2 focus-visible:outline-accent',
                  active
                    ? 'bg-accent-fg/14 text-accent-fg'
                    : 'bg-surface text-muted hover:bg-hover hover:text-body',
                )}
              >
                {formatSpeed(speed)}
              </button>
            );
          })}
        </div>
        <label className="flex cursor-pointer items-center justify-between gap-2">
          <span className="text-xs font-semibold text-body">
            Preserve pitch <span className="font-normal text-muted">· الحفاظ على النغمة</span>
          </span>
          <Switch
            checked={settings.preservePitch}
            onChange={audio.setPreservePitch}
            label="Preserve pitch when the speed changes"
          />
        </label>
        {!settings.preservePitch && (
          <p className="text-xs leading-relaxed text-muted">
            With pitch preservation off, speed changes the pitch too — faster
            sounds higher, slower sounds lower.
          </p>
        )}
        <p className="text-xs leading-relaxed text-muted">
          Independent pitch shift (changing pitch without changing speed)
          isn&apos;t available in the web player yet — it needs a
          pitch-shifting engine the browser doesn&apos;t ship.
        </p>
      </section>

      {/* ── Reverb ────────────────────────────────────────────── */}
      <section aria-label="Reverb" className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <SectionTitle en="Reverb" ar="الصدى" />
          <Switch
            checked={settings.reverbEnabled}
            onChange={audio.setReverbEnabled}
            label="Reverb on or off"
          />
        </div>
        <div className="flex items-center gap-3">
          <input
            type="range"
            min={0}
            max={100}
            step={5}
            value={Math.round(settings.reverbAmount * 100)}
            disabled={!settings.reverbEnabled}
            aria-label="Reverb amount"
            onChange={(event) => audio.setReverbAmount(Number(event.target.value) / 100)}
            className="w-full cursor-pointer accent-[var(--app-accent)] disabled:cursor-not-allowed disabled:opacity-40"
          />
          <span className="w-11 shrink-0 text-right text-xs font-semibold tabular-nums text-body">
            {Math.round(settings.reverbAmount * 100)}%
          </span>
        </div>
      </section>

      {/* ── Crossfade ─────────────────────────────────────────── */}
      <section aria-label="Crossfade" className="flex flex-col gap-3">
        <SectionTitle en="Crossfade" ar="التداخل بين الأغاني" />
        <div className="flex gap-1.5" role="group" aria-label="Crossfade duration">
          {CROSSFADE_OPTIONS.map((seconds) => {
            const active = settings.crossfadeSeconds === seconds;
            return (
              <button
                key={seconds}
                type="button"
                aria-pressed={active}
                onClick={() => audio.setCrossfadeSeconds(seconds)}
                className={cn(
                  'flex-1 rounded-full px-2 py-1.5 text-xs font-semibold tabular-nums transition-colors',
                  'focus-visible:outline-2 focus-visible:outline-accent',
                  active
                    ? 'bg-accent-fg/14 text-accent-fg'
                    : 'bg-surface text-muted hover:bg-hover hover:text-body',
                )}
              >
                {formatCrossfade(seconds)}
              </button>
            );
          })}
        </div>
        <p className="text-xs leading-relaxed text-muted">
          The next song starts early and overlaps the end of this one. Applies
          to songs that end on their own — skipping manually always cuts
          straight across.
        </p>
      </section>
    </div>
  );
}
