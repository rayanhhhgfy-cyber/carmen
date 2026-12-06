//
//  AudioPanelView.swift
//  Carmen — the audio controls panel (Phase 2): playback speed with
//  pitch preservation, and crossfade.
//
//  What is NOT here, deliberately: EQ, reverb and independent pitch
//  shift. AVPlayer cannot host them (see `State/AudioSettings.swift`),
//  so the panel says so instead of showing controls that do nothing.
//  Speed and crossfade are the real controls on this engine.
//

import SwiftUI

/// The "Audio" panel of the Now Playing sheet, next to Lyrics / Related.
struct AudioPanelView: View {
    @Environment(Player.self) private var player
    private var settings: AudioSettingsStore { AudioSettingsStore.shared }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 28) {
                speedSection
                crossfadeSection
                unavailableNote
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 16)
        }
    }

    // MARK: - Speed

    private var speedSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Speed")
                    .font(.headline)
                Text("· السرعة")
                    .font(.headline)
                    .foregroundStyle(.secondary)
                Spacer()
                Text("\(settings.speed, format: .number.precision(.fractionLength(0...2)))×")
                    .font(.headline)
                    .foregroundStyle(Color.carmen)
                    .monospacedDigit()
            }

            Slider(
                value: Binding(
                    get: { settings.speed },
                    set: { settings.speed = $0 }
                ),
                in: AudioSettingsStore.minSpeed...AudioSettingsStore.maxSpeed,
                step: 0.05
            )
            .tint(Color.carmen)

            HStack(spacing: 8) {
                ForEach(AudioSettingsStore.speedQuickOptions, id: \.self) { speed in
                    // Slider steps land on inexact doubles (0.05), so the
                    // active chip matches within a step, not exactly.
                    let active = abs(settings.speed - speed) < 0.03
                    Button {
                        settings.speed = speed
                    } label: {
                        Text("\(speed, format: .number.precision(.fractionLength(0...2)))×")
                            .font(.caption.weight(.semibold))
                            .monospacedDigit()
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 8)
                    }
                    .buttonStyle(.plain)
                    .background(
                        active
                            ? Color.carmen.opacity(0.18)
                            : Color.secondary.opacity(0.12),
                        in: Capsule()
                    )
                    .foregroundStyle(
                        active ? Color.carmen : Color.secondary
                    )
                }
            }

            Toggle(
                isOn: Binding(
                    get: { settings.preservePitch },
                    set: { settings.preservePitch = $0 }
                )
            ) {
                Text("Preserve pitch")
                    .font(.subheadline.weight(.semibold))
                    + Text(" · الحفاظ على النغمة")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            .tint(Color.carmen)

            if !settings.preservePitch {
                Text(
                    "With pitch preservation off, speed changes the pitch too — faster sounds higher, slower sounds lower."
                )
                .font(.caption)
                .foregroundStyle(.secondary)
            }
        }
    }

    // MARK: - Crossfade

    private var crossfadeSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Crossfade")
                    .font(.headline)
                Text("· التداخل بين الأغاني")
                    .font(.headline)
                    .foregroundStyle(.secondary)
            }

            Picker(
                "Crossfade",
                selection: Binding(
                    get: { settings.crossfadeSeconds },
                    set: { settings.crossfadeSeconds = $0 }
                )
            ) {
                ForEach(AudioSettingsStore.crossfadeOptions, id: \.self) { seconds in
                    Text(seconds == 0 ? "Off" : "\(Int(seconds))s")
                        .tag(seconds)
                }
            }
            .pickerStyle(.segmented)

            Text(
                "The next song starts early and overlaps the end of this one. Applies to songs that end on their own — skipping manually always cuts straight across."
            )
            .font(.caption)
            .foregroundStyle(.secondary)
        }
    }

    // MARK: - What this engine cannot do

    /// Honest, not a placeholder: these need AVAudioEngine units, and
    /// that engine cannot stream Carmen's remote songs — see
    /// `AudioSettings.swift`. A later phase owns that migration.
    private var unavailableNote: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Equalizer · Reverb · Pitch")
                .font(.subheadline.weight(.semibold))
            Text(
                "Not available on iOS yet: the player can't host an equalizer, reverb or independent pitch shift. Speed and crossfade above are live — the rest needs a new audio engine, which is a later phase."
            )
            .font(.caption)
            .foregroundStyle(.secondary)
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.secondary.opacity(0.1), in: RoundedRectangle(cornerRadius: 16))
    }
}
