//
//  Settings.swift
//  Carmen — user settings, persisted in UserDefaults.
//
//  @Observable stores persist through their property setters rather than
//  `didSet`, so every mutation is a save without call-site discipline.
//

import Foundation
import Observation

/// Lyrics provider selector — `auto` follows the backend's resolution chain
/// (YouTube timed lyrics → ytmusicapi plain → syncedlyrics), forced providers
/// query only that source. Mirrors LYRICS_PROVIDERS on the web.
enum LyricsProvider: String, CaseIterable, Identifiable, Sendable {
    case auto, lrclib, musixmatch, netease, megalobiz, genius

    var id: String { rawValue }

    var label: String {
        switch self {
        case .auto: return "Auto"
        case .lrclib: return "LRCLIB"
        case .musixmatch: return "Musixmatch"
        case .netease: return "NetEase"
        case .megalobiz: return "Megalobiz"
        case .genius: return "Genius"
        }
    }
}

/// Playback source — where the music comes from (Settings → Playback,
/// Rayyan's order 2026-12-06). Mirrors the web setting
/// (`frontend/src/player/playbackSource.ts`): Auto tries YouTube Music
/// first and falls back to the Render relay; YouTube Music is direct
/// InnerTube with no relay (native app, no CORS to block it); Render
/// Relay always uses the Carmen server. The player reads it per track.
enum PlaybackSourceMode: String, CaseIterable, Identifiable, Sendable {
    case auto, ytmusic, render

    var id: String { rawValue }

    var label: String {
        switch self {
        case .auto: return "Auto"
        case .ytmusic: return "YouTube Music"
        case .render: return "Render Relay"
        }
    }
}

/// Accent color choices — the same Material palette the web client ships in
/// `frontend/src/theme.ts`, defaulting to Material Green (#4CAF50).
enum AccentOption: String, CaseIterable, Identifiable, Sendable {
    case green, emerald, teal, lime, cyan, blue, indigo, purple, pink, red, orange, amber, white

    var id: String { rawValue }

    var name: String {
        switch self {
        case .green: return "Green"
        case .emerald: return "Emerald"
        case .teal: return "Teal"
        case .lime: return "Lime"
        case .cyan: return "Cyan"
        case .blue: return "Blue"
        case .indigo: return "Indigo"
        case .purple: return "Purple"
        case .pink: return "Pink"
        case .red: return "Red"
        case .orange: return "Orange"
        case .amber: return "Amber"
        case .white: return "White"
        }
    }

    /// Hex value identical to the web palette so both clients theme alike.
    var hex: String {
        switch self {
        case .green: return "#4CAF50"
        case .emerald: return "#10B981"
        case .teal: return "#009688"
        case .lime: return "#8BC34A"
        case .cyan: return "#00BCD4"
        case .blue: return "#2196F3"
        case .indigo: return "#3F51B5"
        case .purple: return "#9C27B0"
        case .pink: return "#E91E63"
        case .red: return "#F44336"
        case .orange: return "#FF5722"
        case .amber: return "#FF9800"
        case .white: return "#ffffff"
        }
    }
}

@MainActor
@Observable
final class SettingsStore {
    static let defaultBaseURL = "https://carmen-api.onrender.com"

    /// Shared instance (Player reads the base URL and lyrics provider from it).
    /// Views should use this same instance via `@Environment`.
    static let shared = SettingsStore()

    private enum Key {
        static let apiBase = "settings.apiBase"
        static let lyricsProvider = "settings.lyricsProvider"
        static let playbackSourceMode = "settings.playbackSourceMode"
        static let liveActivities = "settings.liveActivities"
        static let accent = "settings.accent"
        static let adaptiveAccent = "settings.adaptiveAccent"
        static let downloadLiveActivities = "settings.downloadLiveActivities"
        static let podcastSponsorBlock = "settings.podcastSponsorBlock"
        static let romanizedLyrics = "settings.romanizedLyrics"
    }

    @ObservationIgnored private let defaults: UserDefaults = .standard

    private var _apiBase: String
    private var _lyricsProviderRaw: String
    private var _playbackSourceModeRaw: String
    private var _liveActivitiesEnabled: Bool
    private var _accentRaw: String
    private var _adaptiveAccentEnabled: Bool
    private var _downloadLiveActivitiesEnabled: Bool
    private var _podcastSponsorBlock: Bool
    private var _romanizedLyrics: Bool

    /// Server URL without a trailing slash; empty string means "use the default".
    var apiBase: String {
        get { _apiBase }
        set {
            _apiBase = newValue
            defaults.set(newValue, forKey: Key.apiBase)
        }
    }

    var lyricsProvider: LyricsProvider {
        get { LyricsProvider(rawValue: _lyricsProviderRaw) ?? .auto }
        set {
            _lyricsProviderRaw = newValue.rawValue
            defaults.set(newValue.rawValue, forKey: Key.lyricsProvider)
        }
    }

    /// Where the music comes from — Auto (default) tries YouTube Music
    /// first and falls back to the Render relay. Read per track, so a
    /// change applies from the next song.
    var playbackSourceMode: PlaybackSourceMode {
        get { PlaybackSourceMode(rawValue: _playbackSourceModeRaw) ?? .auto }
        set {
            _playbackSourceModeRaw = newValue.rawValue
            defaults.set(newValue.rawValue, forKey: Key.playbackSourceMode)
        }
    }

    /// Whether the lyric Live Activity may be started/updated.
    var liveActivitiesEnabled: Bool {
        get { _liveActivitiesEnabled }
        set {
            _liveActivitiesEnabled = newValue
            defaults.set(newValue, forKey: Key.liveActivities)
        }
    }

    /// The user-chosen accent color (theme). Drives the whole app's tint.
    var accent: AccentOption {
        get { AccentOption(rawValue: _accentRaw) ?? .green }
        set {
            _accentRaw = newValue.rawValue
            defaults.set(newValue.rawValue, forKey: Key.accent)
        }
    }

    /// Let the album cover pick the accent (Apple-Music-style ambient theming).
    /// When on, `Color.carmen` follows the playing track's palette.
    var adaptiveAccentEnabled: Bool {
        get { _adaptiveAccentEnabled }
        set {
            _adaptiveAccentEnabled = newValue
            defaults.set(newValue, forKey: Key.adaptiveAccent)
        }
    }

    /// Whether downloads show a Live Activity with byte progress.
    var downloadLiveActivitiesEnabled: Bool {
        get { _downloadLiveActivitiesEnabled }
        set {
            _downloadLiveActivitiesEnabled = newValue
            defaults.set(newValue, forKey: Key.downloadLiveActivities)
        }
    }

    /// SponsorBlock for podcasts — skip sponsor / self-promo / interaction
    /// segments on YouTube-backed episodes. Off by default; RSS episodes
    /// carry no YouTube id, so for them there is nothing to skip.
    var podcastSponsorBlock: Bool {
        get { _podcastSponsorBlock }
        set {
            _podcastSponsorBlock = newValue
            defaults.set(newValue, forKey: Key.podcastSponsorBlock)
        }
    }

    /// Romanized lyrics — under each Japanese, Korean or Chinese line, show
    /// its Latin-script reading (romaji / Revised Romanization / pinyin
    /// with tone marks), computed on device from bundled tables (see
    /// `Romanize`). Off by default; the lyrics screen carries a quick
    /// toggle for the same setting. Japanese lines holding kanji stay as
    /// written — no offline dictionary can read kanji honestly.
    var romanizedLyrics: Bool {
        get { _romanizedLyrics }
        set {
            _romanizedLyrics = newValue
            defaults.set(newValue, forKey: Key.romanizedLyrics)
        }
    }

    init() {
        _apiBase = defaults.string(forKey: Key.apiBase) ?? ""
        _lyricsProviderRaw = defaults.string(forKey: Key.lyricsProvider) ?? LyricsProvider.auto.rawValue
        _playbackSourceModeRaw =
            defaults.string(forKey: Key.playbackSourceMode) ?? PlaybackSourceMode.auto.rawValue
        _liveActivitiesEnabled = defaults.object(forKey: Key.liveActivities) as? Bool ?? true
        _accentRaw = defaults.string(forKey: Key.accent) ?? AccentOption.green.rawValue
        _adaptiveAccentEnabled = defaults.object(forKey: Key.adaptiveAccent) as? Bool ?? true
        _downloadLiveActivitiesEnabled =
            defaults.object(forKey: Key.downloadLiveActivities) as? Bool ?? true
        _podcastSponsorBlock =
            defaults.object(forKey: Key.podcastSponsorBlock) as? Bool ?? false
        _romanizedLyrics =
            defaults.object(forKey: Key.romanizedLyrics) as? Bool ?? false
    }

    /// Effective base URL (trimmed, default fallback) — build a client with it.
    var apiBaseURL: URL {
        let trimmed = apiBase.trimmingCharacters(in: .whitespacesAndNewlines)
        let candidate = trimmed.contains("://") ? trimmed : "http://\(trimmed)"
        let slashed = candidate.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        if !slashed.isEmpty,
            let url = URL(string: slashed),
            let scheme = url.scheme?.lowercased(),
            scheme == "http" || scheme == "https",
            url.host != nil
        {
            return url
        }
        return URL(string: Self.defaultBaseURL)!
    }

    /// `nil` for auto — the server treats an absent provider as its default chain.
    var lyricsProviderParam: String? {
        lyricsProvider == .auto ? nil : lyricsProvider.rawValue
    }

    func resetServerURL() {
        apiBase = ""
    }
}
