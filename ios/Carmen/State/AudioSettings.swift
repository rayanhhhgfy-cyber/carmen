//
//  AudioSettings.swift
//  Carmen — audio controls (Phase 2): playback speed, pitch preservation
//  and crossfade, persisted per device in UserDefaults.
//
//  What is NOT here, deliberately: EQ, reverb and independent pitch
//  shift. AVPlayer — the engine `Player` owns — cannot host an
//  equalizer, a reverb unit or a pitch shifter: those need AVAudioEngine
//  units (AVAudioUnitEQ / AVAudioUnitReverb / AVAudioUnitTimePitch),
//  and AVAudioEngine cannot stream Carmen's remote songs (its player
//  nodes play local files and buffers, not progressive HTTP). The only
//  honest route is an engine migration with a streaming buffer feeder,
//  which is a phase of its own and cannot be verified without Xcode.
//  The panel says so instead of showing controls that do nothing.
//
//  The numbers mirror the web client's `player/audioSettings.ts`
//  (same speed range, same crossfade durations) so a setting means the
//  same thing on both apps.
//

import Foundation
import Observation

/// Speed + crossfade settings, the single source of truth for the audio
/// panel (`Views/AudioPanelView.swift`) and the player (`State/Player.swift`).
@MainActor
@Observable
final class AudioSettingsStore {
    static let shared = AudioSettingsStore()

    /// Playback speed range, matching the web client.
    static let minSpeed = 0.5
    static let maxSpeed = 2.0
    /// Crossfade durations the panel offers, in seconds (`0` = off).
    static let crossfadeOptions: [Double] = [0, 2, 4, 6, 8, 12]
    /// Speed chips the panel offers as one-tap jumps.
    static let speedQuickOptions: [Double] = [0.5, 0.75, 1, 1.25, 1.5, 2]

    private enum Key {
        static let speed = "carmen.audio.speed"
        static let preservePitch = "carmen.audio.preservePitch"
        static let crossfadeSeconds = "carmen.audio.crossfadeSeconds"
    }

    @ObservationIgnored private let defaults: UserDefaults = .standard

    private var _speed: Double
    private var _preservePitch: Bool
    private var _crossfadeSeconds: Double

    /// Playback speed, 0.5–2.0.
    var speed: Double {
        get { _speed }
        set {
            _speed = min(Self.maxSpeed, max(Self.minSpeed, newValue))
            defaults.set(_speed, forKey: Key.speed)
        }
    }

    /// Keep the pitch when the speed changes (else speed shifts pitch).
    /// Applied as the item's `audioTimePitchAlgorithm`: `.spectral` keeps
    /// the pitch, `.varispeed` lets it follow the rate.
    var preservePitch: Bool {
        get { _preservePitch }
        set {
            _preservePitch = newValue
            defaults.set(newValue, forKey: Key.preservePitch)
        }
    }

    /// Crossfade between tracks, in seconds (`0` = off).
    var crossfadeSeconds: Double {
        get { _crossfadeSeconds }
        set {
            let clamped =
                newValue <= 0 ? 0 : Self.crossfadeOptions.last(where: { $0 <= newValue }) ?? 0
            _crossfadeSeconds = clamped
            defaults.set(clamped, forKey: Key.crossfadeSeconds)
        }
    }

    private init() {
        let storedSpeed = defaults.double(forKey: Key.speed)
        _speed = storedSpeed == 0 ? 1 : min(Self.maxSpeed, max(Self.minSpeed, storedSpeed))
        // `bool(forKey:)` reads `false` for a missing key, and the default
        // is "preserve" — so a stored `false` must be distinguished from
        // "never set": fall back to `true` unless the key exists.
        _preservePitch = defaults.object(forKey: Key.preservePitch) as? Bool ?? true
        let storedCrossfade = defaults.double(forKey: Key.crossfadeSeconds)
        _crossfadeSeconds =
            storedCrossfade <= 0
            ? 0
            : Self.crossfadeOptions.last(where: { $0 <= storedCrossfade }) ?? 0
    }
}
