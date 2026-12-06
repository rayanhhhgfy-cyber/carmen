//
//  Player.swift
//  Carmen — playback engine: owns the AVPlayer and the queue, and mirrors
//  both into the OS surfaces (Now Playing info, remote commands, the lyric
//  Live Activity) plus the lyrics state the Now Playing screen renders.
//

import AVFoundation
import AVKit
import Foundation
import MediaPlayer
import Observation
import SwiftUI
import UIKit

enum RepeatMode: String, CaseIterable, Sendable {
    case off, all, one

    var label: String {
        switch self {
        case .off: "Off"
        case .all: "All"
        case .one: "One"
        }
    }

    var symbol: String {
        repeatModeSymbol(self)
    }
}

private func repeatModeSymbol(_ mode: RepeatMode) -> String {
    switch mode {
    case .off: "repeat"
    case .all: "repeat"
    case .one: "repeat.1"
    }
}

/// Which source the current song is actually playing from — the label
/// the Now Playing screen shows. Mirrors the web badge
/// (`frontend/src/player/sourceLabel.ts`): a local file is Downloaded,
/// a direct InnerTube URL is YouTube Music, a `/stream` URL is the
/// Render relay when it runs on Rayyan's Render host, the demo relay
/// when it runs on the demo host, and a custom server otherwise.
enum PlaybackSource: String, Sendable {
    case downloaded, direct, render, relay, custom, podcast, audiobook, musicVideo

    var label: String {
        switch self {
        case .downloaded: return "Downloaded"
        case .direct: return "YouTube Music"
        case .render: return "Render Relay"
        case .relay: return "Relay Server"
        case .custom: return "Carmen Server"
        case .podcast: return "Podcast"
        case .audiobook: return "Audiobook"
        /// Phase 5 — the picture is showing, so the badge names the
        /// picture, not the audio leg underneath.
        case .musicVideo: return "Music Video"
        }
    }

    /// The source id for a `/stream` URL served from `baseURL` — the
    /// effective API base (Settings override included), which is what
    /// `API.streamURL` builds from.
    static func streamSource(forBaseURL baseURL: URL) -> PlaybackSource {
        switch baseURL.host?.lowercased() {
        case "carmen-api.onrender.com": return .render
        case "api-carmen-v1.syr.qzz.io": return .relay
        default: return .custom
        }
    }
}

@MainActor
@Observable
final class Player {
    static let shared = Player()

    // MARK: Published state

    private(set) var queue: [Track] = []
    private(set) var currentIndex: Int = 0
    private(set) var isPlaying = false
    private(set) var isBuffering = false
    private(set) var currentTime: Double = 0
    private(set) var duration: Double = 0
    private(set) var errorMessage: String?

    /// Which source the current song is actually playing from (nil =
    /// idle, or a track still resolving its source). The Now Playing
    /// screen reads this for its source label; it is set wherever the
    /// player commits to a source, so it can never name a source the
    /// engine already left.
    private(set) var playbackSource: PlaybackSource?

    /// The label the Now Playing screen shows: the picture while video
    /// mode is on (Phase 5), the audio source otherwise.
    var displayedPlaybackSource: PlaybackSource? {
        isMusicVideoMode ? .musicVideo : playbackSource
    }

    /// On/off mirror of `shuffleMode` — kept so existing call sites
    /// (`player.shuffle = true` before a shuffled play) need no change.
    var shuffle: Bool {
        get { shuffleMode != .off }
        set { shuffleMode = newValue ? .normal : .off }
    }

    /// Phase 6 — three-state shuffle (`off` | `normal` | `smart`), stored
    /// as its raw string so the mode survives a relaunch. A device that
    /// only ever knew the old boolean gets `normal` when it was on.
    var shuffleMode: ShuffleMode {
        get { ShuffleMode(rawValue: _shuffleModeRaw) ?? .off }
        set {
            _shuffleModeRaw = newValue.rawValue
            UserDefaults.standard.set(newValue.rawValue, forKey: Self.shuffleModeKey)
        }
    }

    /// Cycle off → shuffle → smart shuffle → off (the transport button).
    func cycleShuffleMode() {
        shuffleMode = shuffleMode.next()
    }

    // MARK: Radio (Phase 6)

    /// The running radio station's seed — nil when no station runs.
    /// While set, the queue keeps chaining onward from each track's
    /// related songs until `stopRadio` or a manual play.
    private(set) var radioSeed: Track?

    var repeatMode: RepeatMode {
        get { RepeatMode(rawValue: _repeatModeRaw) ?? .off }
        set {
            _repeatModeRaw = newValue.rawValue
            UserDefaults.standard.set(newValue.rawValue, forKey: Self.repeatModeKey)
        }
    }

    /// Mount flag for the player overlay — presentation always goes through
    /// `openPlayer()` / `closePlayer()` so `expansion` never gets out of sync.
    private(set) var showNowPlaying = false
    /// 0 = collapsed on the mini bar, 1 = fully expanded. The drag gesture
    /// writes it directly so the sheet tracks the finger.
    var expansion: Double = 0

    // MARK: Lyrics

    private(set) var lyrics: Lyrics?
    private(set) var lyricsLoading = false
    /// `false` renders the unsynced plain-text view instead of timed lines.
    var syncedLyricsEnabled = true

    // MARK: Related songs (auto-continue + Home suggestions)

    /// `/browsing/related/{id}` for the current track — the player's Related
    /// tab, the auto-continue pool, and (first 10) the Home suggestion feed.
    private(set) var related: [Track] = []
    /// Which song `related` describes (nil while it never loaded).
    private(set) var relatedVideoId: String?
    private(set) var relatedLoading = false

    // MARK: Motion (animated) artwork

    /// Resolved motion-artwork mp4 for the current track (nil = none yet).
    private(set) var motionArtworkURL: String?

    // MARK: Adaptive accent (ambient theming)

    /// Cover-derived accent hex for the current track ("#RRGGBB", from
    /// ArtworkPalette — the frontend's pickAccentColor). `Color.carmen`
    /// follows this when Settings → Appearance → Adaptive Accent is on.
    private(set) var adaptiveColorHex: String?

    /// The current cover's colour as a SwiftUI color (nil = no cover yet →
    /// the chosen accent keeps standing in).
    var adaptiveColor: Color? {
        guard let hex = adaptiveColorHex, !hex.isEmpty else { return nil }
        return Color(hex: hex)
    }

    // MARK: Engine

    /// The active player. A `var`, not a `let`: a crossfade adoption
    /// swaps it with `crossfadePlayer` (see `completeCrossfade`), so
    /// every `engine.` use below always means the player that is
    /// actually sounding — the swap is the adoption.
    private var engine = AVPlayer()
    /// Second player, silent until a crossfade hands it the next track.
    private var crossfadePlayer = AVPlayer()
    /// In-flight crossfade, if any (see `startCrossfade`).
    private var crossfade: CrossfadeState?
    /// What the crossfade is doing, kept in one place so the abort path
    /// and the adoption path cannot disagree about the state.
    private struct CrossfadeState {
        /// Index of the track fading in.
        var targetIndex: Int
        /// The track fading in (captured at fade start).
        var track: Track
        /// Timer driving the volume ramp.
        var timer: Timer?
        /// When the ramp started (for progress).
        var startedAt: Date
        /// The ramp already handed the swap over — the timer must not
        /// fire the adoption twice.
        var adopted: Bool
        /// Where the incoming track is playing from — carried through to
        /// the adoption, which sets `playbackSource` from it.
        var source: PlaybackSource? = nil
    }
    private let streamLoader = StreamResourceLoader()
    private let streamLoaderQueue = DispatchQueue(label: "carmen.player.stream-loader")
    private let metaCache = TrackMetaCache()
    private var timeObserver: Any?
    private var endObserver: NSObjectProtocol?
    private var statusObservation: NSKeyValueObservation?
    private var lyricTask: Task<Void, Never>?
    private var relatedTask: Task<Void, Never>?
    private var motionTask: Task<Void, Never>?
    /// In-flight direct InnerTube resolve for the current track — a newer
    /// start (or stop) supersedes it.
    private var directResolveTask: Task<Void, Never>?
    private var lastActivityPush: Date = .distantPast
    private var lastResumeSave: Date = .distantPast
    private var lastEpisodeProgressSave: Date = .distantPast
    /// SponsorBlock segments for the current episode (YouTube twins only)
    /// and which of them this play already skipped.
    private var sponsorBlockSegments: [SponsorBlockSegment] = []
    private var sponsorBlockSkipped: [Bool] = []
    private var lastNowPlayingSync: Date = .distantPast
    private var streamBroken = false
    /// Silent restarts spent on a dead connection — the error banner only
    /// shows up once these run out.
    private var streamAutoRetries = 0
    /// Set by the scheduled auto-retry so `startCurrent` doesn't clear the
    /// counter it is about to spend.
    private var pendingAutoRetry = false
    /// videoId → center-cropped square artwork for the media session.
    private var artworkCache: [String: UIImage] = [:]
    private var artworkPending: Set<String> = []
    /// album/term key → motion mp4 URL ("" = catalogue says none).
    private var motionURLCache: [String: String] = [:]
    /// "artworkID|motionURL" → the animated artwork handed to the media
    /// session (`MPMediaItemAnimatedArtwork`, iOS 26 — stored as Any because
    /// a stored property can't be availability-restricted). Rebuilding it on
    /// every throttled sync churns the lock screen and leaks handlers, so
    /// it's built once per artwork.
    private var animatedArtworkCache: [String: Any] = [:]
    /// videoId → adaptive accent hex ("" = no readable colour).
    private var adaptiveHexCache: [String: String] = [:]

    private var _shuffleModeRaw = ShuffleMode.off.rawValue
    private var _repeatModeRaw = RepeatMode.off.rawValue

    private static let shuffleKey = "carmen.player.shuffle"
    private static let shuffleModeKey = "carmen.player.shuffleMode"
    private static let repeatModeKey = "carmen.player.repeat"
    private static let radioSeedKey = "carmen.player.radioSeed"

    /// The station seed saved at the last start (nil = no station ran).
    private static func loadRadioSeed() -> Track? {
        guard let data = UserDefaults.standard.data(forKey: radioSeedKey) else {
            return nil
        }
        return try? JSONDecoder().decode(Track.self, from: data)
    }

    /// Fresh client per request so a Settings base-URL change applies at once.
    private var api: API { API(baseURL: SettingsStore.shared.apiBaseURL) }

    private let resumeKey = "carmen.player.resume"
    private let queueKey = "carmen.player.queue"

    var current: Track? {
        guard queue.indices.contains(currentIndex) else { return nil }
        return queue[currentIndex]
    }

    var hasQueue: Bool { !queue.isEmpty }

    var progress: Double {
        duration > 0 ? min(max(currentTime / duration, 0), 1) : 0
    }

    var hasNext: Bool {
        repeatMode != .off || shuffle || currentIndex + 1 < queue.count
    }

    var hasPrevious: Bool {
        currentTime > 3 || currentIndex > 0
    }

    private init() {
        // Phase 6: the three-state mode supersedes the old boolean — a
        // device that only ever knew the boolean gets `normal` when it
        // was on, `off` otherwise.
        if let raw = UserDefaults.standard.string(forKey: Self.shuffleModeKey) {
            _shuffleModeRaw = raw
        } else if UserDefaults.standard.bool(forKey: Self.shuffleKey) {
            _shuffleModeRaw = ShuffleMode.normal.rawValue
        }
        _repeatModeRaw = UserDefaults.standard.string(forKey: Self.repeatModeKey) ?? RepeatMode.off.rawValue
        radioSeed = Self.loadRadioSeed()
        configureAudioSession()
        observePlayback()
        observeAppLifecycle()
        observeAudioSettings()
        startActivityPump()
        configureRemoteCommands()
        restorePersistedQueue()
    }

    /// Speed / pitch-preservation changes apply live, mid-song:
    /// `withObservationTracking` fires once per change, so the handler
    /// re-arms itself (the standard one-shot pattern).
    private func observeAudioSettings() {
        withObservationTracking {
            _ = AudioSettingsStore.shared.speed
            _ = AudioSettingsStore.shared.preservePitch
        } onChange: { [weak self] in
            Task { @MainActor in
                self?.applyPlaybackSpeed()
                self?.observeAudioSettings()
            }
        }
    }

    /// Push the speed + pitch-preservation onto the sounding player(s).
    /// `defaultRate` is what `play()` resumes at after a pause, so it is
    /// set even while paused; `rate` is only touched while playing, or
    /// setting it would start playback by itself.
    private func applyPlaybackSpeed() {
        let speed = Float(AudioSettingsStore.shared.speed)
        let algorithm: AVAudioTimePitchAlgorithm =
            AudioSettingsStore.shared.preservePitch ? .spectral : .varispeed
        engine.defaultRate = speed
        crossfadePlayer.defaultRate = speed
        engine.currentItem?.audioTimePitchAlgorithm = algorithm
        crossfadePlayer.currentItem?.audioTimePitchAlgorithm = algorithm
        if isPlaying { engine.rate = speed }
        if crossfade != nil { crossfadePlayer.rate = speed }
    }

    /// One flush of everything the OS surfaces read, right as the app leaves
    /// the foreground — the Live Activity is all the user sees from there.
    private func observeAppLifecycle() {
        NotificationCenter.default.addObserver(
            forName: UIApplication.willResignActiveNotification, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.syncNowPlaying()
                self?.pushLiveActivity(force: true)
            }
        }
    }

    // MARK: - Presentation

    /// Panel the player should open straight into (queue button in the mini
    /// bar, related tap while playing, …). Consumed by NowPlayingView.onAppear.
    var pendingPanel: PlayerPanel?

    /// Expand the player from the mini bar (tap / swipe up). Mounts the
    /// overlay at expansion 0 first, then animates up — the async hop is what
    /// makes the slide actually play.
    func openPlayer() {
        openPlayer(panel: nil)
    }

    /// Same, optionally pre-selecting a panel (Queue / Related).
    func openPlayer(panel: PlayerPanel?) {
        if let panel { pendingPanel = panel }
        guard !showNowPlaying || expansion < 1 else { return }
        expansion = 0
        showNowPlaying = true
        DispatchQueue.main.async {
            withAnimation(.spring(response: 0.42, dampingFraction: 0.86)) {
                self.expansion = 1
            }
        }
    }

    /// Collapse back to the mini bar, then unmount once the slide finished.
    func closePlayer() {
        withAnimation(.spring(response: 0.34, dampingFraction: 0.9)) {
            expansion = 0
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.55) { [weak self] in
            guard let self, self.expansion == 0 else { return }
            self.showNowPlaying = false
        }
    }

    /// The error banner's ✕ — the user acknowledged it; stop showing it.
    func dismissError() {
        errorMessage = nil
    }

    // MARK: - Queue API

    /// Play one track, optionally with sibling tracks queued after it.
    /// A manual play ends any running radio station.
    func play(_ track: Track, startAt seconds: Double = 0, queue siblings: [Track]? = nil) {
        stopRadio()
        var list = (siblings ?? []).filter { $0.videoId != track.videoId }
        list.insert(track, at: 0)
        queue = list
        currentIndex = 0
        startCurrent(resumeAt: seconds)
    }

    /// Play a list of tracks starting at `index`.
    func play(_ tracks: [Track], startAt index: Int = 0) {
        guard !tracks.isEmpty else { return }
        stopRadio()
        queue = tracks
        currentIndex = min(max(index, 0), tracks.count - 1)
        startCurrent(resumeAt: 0)
    }

    func playNext(_ track: Track) {
        if queue.isEmpty {
            play(track)
            return
        }
        queue.insert(track, at: currentIndex + 1)
        persistQueue()
    }

    func enqueue(_ track: Track) {
        if queue.isEmpty {
            play(track)
            return
        }
        queue.append(track)
        persistQueue()
    }

    /// Queue a whole list right after the current track.
    func playNext(_ tracks: [Track]) {
        guard !tracks.isEmpty else { return }
        if queue.isEmpty {
            play(tracks)
            return
        }
        queue.insert(contentsOf: tracks, at: currentIndex + 1)
        persistQueue()
    }

    func removeFromQueue(at offsets: IndexSet) {
        let descending = offsets.sorted(by: >)
        var removedCurrent = false
        for index in descending where queue.indices.contains(index) {
            queue.remove(at: index)
            if index < currentIndex {
                currentIndex -= 1
            } else if index == currentIndex {
                removedCurrent = true
            }
        }
        if queue.isEmpty {
            stop()
            return
        }
        if removedCurrent {
            currentIndex = min(currentIndex, queue.count - 1)
            startCurrent(resumeAt: 0)
        } else {
            currentIndex = min(currentIndex, queue.count - 1)
            persistQueue()
        }
    }

    /// Jump the playhead to a queue entry (restarting it when it's current).
    func jump(to index: Int) {
        guard queue.indices.contains(index) else { return }
        if index == currentIndex {
            seek(to: 0)
            if !isPlaying {
                engine.play()
                isPlaying = true
                syncNowPlaying()
            }
            return
        }
        currentIndex = index
        startCurrent(resumeAt: 0)
    }

    func moveInQueue(from source: IndexSet, to destination: Int) {
        queue.move(fromOffsets: source, toOffset: destination)
        // Keep the playhead on the same track after the shuffle.
        guard let playing = current?.videoId else {
            currentIndex = min(currentIndex, queue.count - 1)
            return
        }
        if let newIndex = queue.firstIndex(where: { $0.videoId == playing }) {
            currentIndex = newIndex
        }
        persistQueue()
    }

    // MARK: - Transport

    func togglePlayPause() {
        guard hasQueue else { return }
        // Pausing mid-crossfade parks the incoming track too — a pause
        // must silence the music, not just the player the button knows.
        abortCrossfade()
        if isPlaying {
            engine.pause()
            isPlaying = false
            persistResume()
        } else if engine.currentItem == nil {
            // Restored queue that never started, or a torn-down stream.
            startCurrent(resumeAt: currentTime)
        } else {
            streamBroken = false
            engine.play()
            isPlaying = true
        }
        // The muted picture follows the engine transport.
        syncMusicVideo()
        syncNowPlaying()
        pushLiveActivity(force: true)
    }

    /// Re-attempt the current track after a stream failure.
    func retry() {
        guard current != nil else { return }
        abortCrossfade()
        errorMessage = nil
        startCurrent(resumeAt: currentTime)
    }

    func seek(to seconds: Double) {
        let target = max(0, duration > 0 ? min(seconds, duration) : seconds)
        engine.seek(
            to: CMTime(seconds: target, preferredTimescale: 600),
            toleranceBefore: .zero,
            toleranceAfter: .zero
        )
        currentTime = target
        // The muted picture jumps with the audio (a forced seek, not a trim).
        syncMusicVideo(forceSeek: true)
        syncNowPlaying()
        pushLiveActivity(force: true)
    }

    func skipForward() { seek(to: currentTime + 15) }
    func skipBackward() { seek(to: currentTime > 10 ? currentTime - 10 : 0) }

    func next() { advance(manual: true) }

    func previous() {
        abortCrossfade()
        if currentTime > 3 {
            seek(to: 0)
        } else if currentIndex > 0 {
            currentIndex -= 1
            startCurrent(resumeAt: 0)
        } else {
            seek(to: 0)
        }
    }

    /// Queue panel "Clear": keep the current song playing, drop everything
    /// queued after it (Apple Music / frontend `clearQueue` semantics).
    func clearUpcoming() {
        guard let current else { return }
        queue = [current]
        currentIndex = 0
        persistQueue()
    }

    func stop() {
        abortCrossfade()
        stopRadio()
        lyricTask?.cancel()
        relatedTask?.cancel()
        motionTask?.cancel()
        directResolveTask?.cancel()
        disableMusicVideo()
        musicVideoAvailable = nil
        musicVideoError = nil
        engine.pause()
        engine.replaceCurrentItem(with: nil)
        isPlaying = false
        isBuffering = false
        streamBroken = false
        playbackSource = nil
        currentTime = 0
        duration = 0
        queue = []
        currentIndex = 0
        lyrics = nil
        related = []
        relatedVideoId = nil
        relatedLoading = false
        motionArtworkURL = nil
        adaptiveColorHex = nil
        errorMessage = nil
        UserDefaults.standard.removeObject(forKey: resumeKey)
        UserDefaults.standard.removeObject(forKey: queueKey)
        LyricActivityController.shared.end()
        syncNowPlaying()
        if showNowPlaying { closePlayer() }
    }

    // MARK: - Stations / watch

    /// "Play similar" — `/watch?videoId=…&radio=true` builds a station around
    /// the seed track (same as the web client's radio button).
    /// Start an endless radio station seeded from any song (Phase 6).
    /// The seed plays now and the queue chains onward from each track's
    /// related songs (`continueWithRelated` at every queue end) until the
    /// user stops the station or plays something else by hand. Music
    /// only — episodes have no related-songs station. This replaces the
    /// old finite `/watch?radio=true` list: a station must not run dry.
    func startRadio(seed: Track) {
        guard PodcastStore.shared.episode(for: seed.videoId) == nil else { return }
        radioSeed = seed
        persistRadioSeed()
        if current?.videoId == seed.videoId {
            // Already playing: the station just starts here, and anything
            // lined up after it belongs to the old queue, not the station.
            queue = [seed]
            currentIndex = 0
            persistQueue()
            return
        }
        queue = [seed]
        currentIndex = 0
        startCurrent(resumeAt: 0)
    }

    /// Stop the running station — the queue then ends as usual.
    func stopRadio() {
        guard radioSeed != nil else { return }
        radioSeed = nil
        UserDefaults.standard.removeObject(forKey: Self.radioSeedKey)
    }

    private func persistRadioSeed() {
        guard let seed = radioSeed,
              let data = try? JSONEncoder().encode(seed)
        else { return }
        UserDefaults.standard.set(data, forKey: Self.radioSeedKey)
    }

    /// Station / playlist queue from a card tap (`RD…` mix ids, `VL…` lists).
    func playWatch(videoId: String? = nil, playlistId: String? = nil, radio: Bool = false) {
        Task { await loadWatch(videoId: videoId, playlistId: playlistId, radio: radio, prefer: videoId) }
    }

    /// Queue an album/playlist/related list starting from `track` when given.
    func play(_ tracks: [Track], startingAt track: Track?) {
        guard !tracks.isEmpty else { return }
        stopRadio()
        if let track, let index = tracks.firstIndex(where: { $0.videoId == track.videoId }) {
            play(tracks, startAt: index)
        } else {
            play(tracks, startAt: 0)
        }
    }

    private func loadWatch(videoId: String?, playlistId: String?, radio: Bool, prefer: String?) async {
        errorMessage = nil
        isBuffering = true
        defer { isBuffering = false }
        do {
            let tracks = try await api.watch(videoId: videoId, playlistId: playlistId, radio: radio)
            guard !tracks.isEmpty else {
                errorMessage = "No playable tracks came back."
                return
            }
            if let prefer, let index = tracks.firstIndex(where: { $0.videoId == prefer }) {
                play(tracks, startAt: index)
            } else {
                play(tracks, startAt: 0)
            }
        } catch is CancellationError {
            // superseded by another tap
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    // MARK: - Engine plumbing

    private func configureAudioSession() {
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playback, mode: .default)
        try? session.setActive(true)
    }

    /// Everything about starting a track except the source itself:
    /// state reset, persistence, media-session sync, lyrics / related /
    /// motion. Shared by `startCurrent` and the crossfade adoption,
    /// which must not re-run the source chain (its item already plays).
    private func prepareTrack(_ track: Track, resumeAt seconds: Double) {
        errorMessage = nil
        streamBroken = false
        // Fresh track — its source is unknown until the item starts (or
        // the crossfade adoption sets it below), so the label clears
        // instead of naming the previous song's source while buffering.
        playbackSource = nil
        // A new track starts audio-only: the picture never carries
        // across (the next song needs its own resolve), and the
        // availability is re-derived from this track's own /player
        // answer (see startCurrent).
        disableMusicVideo()
        musicVideoAvailable = nil
        musicVideoError = nil
        if !pendingAutoRetry { streamAutoRetries = 0 }
        pendingAutoRetry = false
        isBuffering = true
        lyrics = nil
        currentTime = max(0, seconds)
        duration = Double(track.durationSeconds ?? parseDurationSeconds(track.durationLabel) ?? 0)
        persistQueue()
        persistResume()
        syncNowPlaying()
        pushLiveActivity(force: true)
        // Episodes and audiobook chapters have no lyrics, no related
        // station and no motion artwork — the feed already carries
        // everything the player shows.
        if !isSpeechVideoId(track.videoId) {
            loadLyrics(for: track)
            loadRelated(for: track)
            resolveMotionArtwork(for: track)
        }
        updateRemoteCommands()
        DebugLog.log(
            "player",
            "start \(track.videoId) “\(track.title)” (offline: \(DownloadsStore.shared.isDownloaded(track.videoId)))"
        )
        // Build the Live Activity's embedded cover once, then push it so the
        // Lock Screen card never comes up without its thumb.
        Task { [weak self] in
            guard await ArtworkThumbCache.shared.prepare(for: track) != nil else { return }
            guard let self, self.current?.videoId == track.videoId else { return }
            self.pushLiveActivity(force: true)
        }
    }

    /// The remote leg of the source chain, shared by the normal start and
    /// the crossfade: direct InnerTube URL first, server stream second —
    /// gated by the Settings playback-source mode (Auto = that order,
    /// YouTube Music = direct only, Render Relay = server stream only).
    /// Returns the URL *and* which source it is, so the caller can set
    /// the Now Playing label from the same answer.
    private func resolveRemoteURL(videoId: String) async -> (url: URL, source: PlaybackSource)? {
        let mode = SettingsStore.shared.playbackSourceMode
        if mode != .render {
            if let direct = await InnerTubeClient.shared.resolveDirectURL(videoId: videoId),
                let cached = API.cachedURL(forRemote: direct)
            {
                return (cached, .direct)
            }
            if mode == .ytmusic {
                // YouTube Music mode is direct-only: no relay fallback.
                // (Native app, no CORS — unlike the web, where the same
                // mode falls back to the Render relay; see the web's
                // `playbackSource.ts`.)
                DebugLog.log(
                    "player",
                    "direct resolve failed for \(videoId), YouTube Music mode — no relay fallback"
                )
                return nil
            }
            // Direct resolution failed — fall back to the existing server
            // stream path unchanged.
            DebugLog.log(
                "player", "direct resolve failed for \(videoId), using server stream"
            )
        }
        guard let stream = api.cachedStreamURL(videoId: videoId) else { return nil }
        return (stream, .streamSource(forBaseURL: SettingsStore.shared.apiBaseURL))
    }

    private func startCurrent(resumeAt seconds: Double) {
        guard let track = current else { return }
        prepareTrack(track, resumeAt: seconds)

        // Source chain: downloaded file → direct InnerTube URL (resolved on
        // the device, Spotless-style) → server `carmen-cache://` (disk
        // cache) → failure. A saved song never touches the network again.
        if let local = DownloadsStore.shared.audioURL(videoId: track.videoId) {
            playbackSource = .downloaded
            startItem(AVPlayerItem(url: local), for: track)
            return
        }

        // Podcast episode: the enclosure straight from the publisher's
        // feed — no InnerTube resolve, no relay, no stream cache. The
        // playback-source mode does not apply to it. An audiobook
        // chapter is the same, with the badge reading "Audiobook".
        if let episodeURL = PodcastStore.shared.enclosureURL(for: track.videoId) {
            playbackSource = isAudiobookVideoId(track.videoId) ? .audiobook : .podcast
            loadSponsorBlock(for: track)
            startItem(AVPlayerItem(url: episodeURL), for: track)
            return
        }

        // The direct resolve is a network round trip, so it runs async while
        // the buffering spinner is already up. The outgoing track is paused
        // now so it does not keep playing under the new one, and a newer
        // start supersedes a resolve still in flight.
        engine.pause()
        directResolveTask?.cancel()
        directResolveTask = Task { [weak self] in
            guard let self else { return }
            guard let resolved = await self.resolveRemoteURL(videoId: track.videoId) else {
                self.handleStreamFailure(for: track, detail: "missing stream url")
                return
            }
            if Task.isCancelled { return }
            guard self.current?.videoId == track.videoId else { return }
            self.playbackSource = resolved.source
            // The audio resolve already asked /player for this track —
            // its answer carries the video verdict too (nil when the
            // audio came from the server stream: unknown, not absent).
            self.musicVideoAvailable = await InnerTubeClient.shared.videoAvailability(
                for: track.videoId
            )
            let asset = AVURLAsset(url: resolved.url)
            // The delegate must be attached before the asset is ever used.
            asset.resourceLoader.setDelegate(self.streamLoader, queue: self.streamLoaderQueue)
            self.startItem(AVPlayerItem(asset: asset), for: track)
        }
    }

    /// Wire observers onto a built item and hand it to the engine.
    private func startItem(_ item: AVPlayerItem, for track: Track) {
        statusObservation?.invalidate()
        statusObservation = item.observe(\.status, options: [.new]) { [weak self] observed, _ in
            guard observed.status == .failed else { return }
            let message = observed.error.map { ($0 as NSError).localizedDescription } ?? ""
            Task { @MainActor in
                self?.handleStreamFailure(for: track, detail: message)
            }
        }

        if let endObserver {
            NotificationCenter.default.removeObserver(endObserver)
        }
        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                self?.advance(manual: false)
            }
        }

        // Speed + pitch preservation ride on the item, before it plays:
        // `defaultRate` is what `play()` below resumes at, so the song
        // never starts at 1× and jumps when the speed lands.
        item.audioTimePitchAlgorithm =
            AudioSettingsStore.shared.preservePitch ? .spectral : .varispeed
        engine.defaultRate = Float(AudioSettingsStore.shared.speed)
        engine.replaceCurrentItem(with: item)
        if currentTime > 0 {
            engine.seek(
                to: CMTime(seconds: currentTime, preferredTimescale: 600),
                toleranceBefore: .zero,
                toleranceAfter: .zero
            )
        }
        engine.play()
        isPlaying = true
        LibraryStore.shared.recordPlay(track)
    }

    private func handleStreamFailure(for track: Track, detail: String) {
        guard current?.videoId == track.videoId, !streamBroken else { return }
        streamBroken = true
        engine.pause()
        isPlaying = false
        isBuffering = false
        syncNowPlaying()
        DebugLog.log("player", "stream broken \(track.videoId): \(detail)")

        // A mobile connection that drops mid-transfer comes straight back —
        // restart on our own a couple of times before the user sees anything.
        if Self.isTransientStreamFailure(detail), streamAutoRetries < 2 {
            streamAutoRetries += 1
            let resumeAt = currentTime
            DebugLog.log("player", "auto-retry \(track.videoId) (\(streamAutoRetries))")
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(1.5))
                guard let self, self.current?.videoId == track.videoId else { return }
                self.pendingAutoRetry = true
                self.startCurrent(resumeAt: resumeAt)
            }
            return
        }

        // Probe the endpoint so the user sees the server's actual reason.
        Task { [weak self] in
            guard let self else { return }
            let probed = await self.api.streamError(videoId: track.videoId)
            guard self.current?.videoId == track.videoId else { return }
            let reason = probed ?? (detail.isEmpty ? "The stream stopped." : detail)
            DebugLog.log("player", "stream probe \(track.videoId): \(reason)")
            self.errorMessage = "Can't play “\(track.title)” — \(reason)"
        }
    }

    /// Network-shaped failures worth silently re-trying: a stalled mobile
    /// connection is indistinguishable from a dead server to AVPlayer, and it
    /// clears on its own far more often than not.
    private static func isTransientStreamFailure(_ detail: String) -> Bool {
        let text = detail.lowercased()
        return text.contains("timed out")
            || text.contains("connection was lost")
            || text.contains("cannot connect")
            || text.contains("not connected to the internet")
            || text.contains("network")
    }

    /// Connectivity returned and the current track never started (or died
    /// while offline): quietly try again. Called by RootView whenever
    /// NetworkMonitor flips back online.
    func retryIfBroken() {
        guard streamBroken, current != nil else { return }
        DebugLog.log("player", "back online — retrying \(current?.videoId ?? "?")")
        retry()
    }

    /// Smart-mode next index: the weighted pick from the queue (never the
    /// current track; favorites / recent plays up, same artist as the song
    /// just heard skipped while another artist is lined up). Nil when the
    /// pick misses — the caller falls through to the plain random pick.
    private func smartNextIndex() -> Int? {
        let favorites = Set(LibraryStore.shared.favorites.map(\.videoId))
        let recents = LibraryStore.shared.recents.map(\.videoId)
        let lastArtist = current.map { SmartShuffle.primaryArtist(of: $0) }
        let candidates = queue.enumerated()
            .filter { $0.offset != currentIndex }.map(\.element)
        if let pick = SmartShuffle.pickNext(
            from: candidates, playedIds: [], lastArtist: lastArtist,
            favorites: favorites, recents: recents
        ) {
            return queue.firstIndex(where: { $0.videoId == pick.videoId })
        }
        return nil
    }

    private func advance(manual: Bool) {
        guard !queue.isEmpty else { return }
        // A manual skip supersedes any fade in flight — and if the abort
        // itself already advanced (the outgoing track had ended), the
        // skip is done: advancing again would eat a track.
        if manual, abortCrossfade() { return }

        if repeatMode == .one, !manual {
            startCurrent(resumeAt: 0)
            return
        }

        if shuffleMode != .off, queue.count > 1 {
            if shuffleMode == .smart, let next = smartNextIndex() {
                currentIndex = next
                startCurrent(resumeAt: 0)
                return
            }
            var next = currentIndex
            while next == currentIndex { next = Int.random(in: 0..<queue.count) }
            currentIndex = next
            startCurrent(resumeAt: 0)
            return
        }

        if currentIndex + 1 < queue.count {
            currentIndex += 1
            startCurrent(resumeAt: 0)
        } else if manual {
            // The user explicitly skipped past the last track — wrap to the
            // start (Apple Music behaviour), unless a radio station is
            // running: then the station chains onward instead.
            if radioSeed != nil, continueWithRelated() {
            } else {
                currentIndex = 0
                startCurrent(resumeAt: 0)
            }
        } else if radioSeed != nil {
            // A radio station chains from the related list; when that list
            // is empty the station honestly ends instead of replaying history.
            if !continueWithRelated() {
                parkAtEnd()
            }
        } else if continueWithRelated() {
            // Frontend parity: the related list keeps the music going when
            // the queue runs out (starts playback internally).
        } else if repeatMode == .all {
            currentIndex = 0
            startCurrent(resumeAt: 0)
        } else {
            parkAtEnd()
        }
    }

    /// Natural end of the queue with nothing left to play: park at the end.
    private func parkAtEnd() {
        engine.pause()
        isPlaying = false
        currentTime = duration
        syncNowPlaying()
        pushLiveActivity(force: true)
    }

    // MARK: - Crossfade (Phase 2)

    /// The next queue index, without moving: the same order `advance`
    /// uses, minus the related fallback (a related track cannot be
    /// peeked — `continueWithRelated` starts it). Nil when the queue
    /// itself has nothing next; those endings fade nothing and advance
    /// as today.
    private func peekNextIndex() -> Int? {
        guard !queue.isEmpty else { return nil }
        if repeatMode == .one { return nil }
        if shuffle, queue.count > 1 {
            var next = currentIndex
            while next == currentIndex { next = Int.random(in: 0..<queue.count) }
            return next
        }
        if currentIndex + 1 < queue.count { return currentIndex + 1 }
        if repeatMode == .all { return 0 }
        return nil
    }

    /// Inside the last `crossfadeSeconds` of the song, start the next
    /// track on the second player and overlap them. Same guards as the
    /// web client: automatic endings only, repeat-one never fades, and
    /// only when the queue itself has a next track.
    private func maybeStartCrossfade() {
        let seconds = AudioSettingsStore.shared.crossfadeSeconds
        guard seconds > 0, crossfade == nil, isPlaying, repeatMode != .one else { return }
        guard duration > 0, currentTime > 0 else { return }
        // Speech does not crossfade: an episode on either side of the
        // boundary advances cleanly instead.
        if let track = current, isSpeechVideoId(track.videoId) { return }
        let remaining = duration - currentTime
        guard remaining <= seconds, remaining > 0.25 else { return }
        guard let next = peekNextIndex(), !isSpeechVideoId(queue[next].videoId) else { return }
        startCrossfade(to: next)
    }

    /// SponsorBlock segments for the current episode (YouTube twins
    /// only — RSS episodes carry no YouTube id, so this stays empty for
    /// them). Fetched once per episode, only when the setting is on.
    private func loadSponsorBlock(for track: Track) {
        sponsorBlockSegments = []
        sponsorBlockSkipped = []
        guard SettingsStore.shared.podcastSponsorBlock,
            let youtubeId = PodcastStore.shared.episode(for: track.videoId)?.youtubeVideoId
        else { return }
        Task {
            let segments = await SponsorBlock.fetchSegments(videoId: youtubeId)
            guard self.current?.videoId == track.videoId else { return }
            self.sponsorBlockSegments = segments
            self.sponsorBlockSkipped = segments.map { _ in false }
        }
    }

    /// Save the episode's playhead every 5 s while it plays, so a later
    /// session resumes where it stopped. A finished episode has its
    /// progress cleared by the store, so replaying starts from the top.
    private func maybeSaveEpisodeProgress() {
        guard let track = current, isSpeechVideoId(track.videoId), isPlaying else { return }
        guard Date().timeIntervalSince(lastEpisodeProgressSave) > 5 else { return }
        lastEpisodeProgressSave = Date()
        PodcastStore.shared.saveProgress(
            episodeId: track.videoId,
            position: currentTime,
            duration: duration > 0 ? duration : nil
        )
        // A finished chapter must stay finished: the progress clear
        // alone would make it look never-started (see
        // `audiobookBookResume`). Replaying a finished chapter
        // un-marks it, so its position is kept again.
        if isAudiobookVideoId(track.videoId) {
            let finished = isEpisodeFinished(
                positionSecs: currentTime,
                durationSecs: duration > 0 ? duration : nil
            )
            if finished {
                AudiobookStore.shared.markChapterFinished(track.videoId)
            } else if currentTime > 0 {
                AudiobookStore.shared.unmarkChapterFinished(track.videoId)
            }
        }
    }

    /// Skip the sponsor segment the playhead is inside (once per segment).
    private func maybeSkipSponsorSegment() {
        guard let track = current, isSpeechVideoId(track.videoId), isPlaying,
            !sponsorBlockSegments.isEmpty
        else { return }
        let index = SponsorBlock.skipAt(
            segments: sponsorBlockSegments,
            skipped: sponsorBlockSkipped,
            position: currentTime
        )
        guard let index else { return }
        sponsorBlockSkipped[index] = true
        seek(to: sponsorBlockSegments[index].end)
    }

    // MARK: - Music video (Phase 5)

    /// Whether the picture is showing instead of the artwork. The queue,
    /// lyrics and audio controls (EQ / speed / sleep timer) are untouched
    /// by video mode — the engine stays the master clock in both modes.
    private(set) var isMusicVideoMode = false
    /// Three-way availability for the current track: `true` = a playable
    /// video resolved, `false` = a /player OK answer carried no video
    /// format (the song has no music video), `nil` = no /player answer
    /// seen yet (audio came from a download or the server stream).
    private(set) var musicVideoAvailable: Bool?
    private(set) var musicVideoLoading = false
    private(set) var musicVideoError: String?
    /// The muted picture player (nil unless video mode is on). Its sound
    /// is off — what you hear is the engine, with the EQ / speed that
    /// already apply to it; the picture is stapled to the engine clock
    /// by `syncMusicVideo` (Spotless's rule: a seek costs ~1s of
    /// re-buffering, a rate change is nearly free).
    private(set) var musicVideoPlayer: AVPlayer?
    /// The PiP controller the video view builds around its player layer
    /// — the Now Playing PiP button drives it from here.
    var musicVideoPiPController: AVPictureInPictureController?
    private(set) var isMusicVideoPiPActive = false
    private var musicVideoTask: Task<Void, Never>?
    private var musicVideoSyncTimer: Timer?

    /// Show (or hide) the current song's music video. Speech (podcast
    /// episodes, audiobook chapters) has no music video, and a track
    /// proven video-less says so instead of opening anything. The video
    /// URL resolves on demand — a song's audio resolve may already have
    /// answered the availability question for free (see `startCurrent`).
    func setMusicVideoEnabled(_ enabled: Bool) {
        if !enabled {
            disableMusicVideo()
            return
        }
        guard let track = current, !isSpeechVideoId(track.videoId) else { return }
        if musicVideoAvailable == false {
            musicVideoError = "No music video for this song."
            return
        }
        // Already showing (or resolving) — a second tap is a no-op.
        if isMusicVideoMode || musicVideoLoading { return }
        musicVideoLoading = true
        musicVideoError = nil
        musicVideoTask?.cancel()
        musicVideoTask = Task { [weak self] in
            guard let self else { return }
            let videoId = track.videoId
            let stream = await InnerTubeClient.shared.resolveVideoURL(videoId: videoId)
            guard !Task.isCancelled else { return }
            guard self.current?.videoId == videoId else { return }
            self.musicVideoLoading = false
            guard let stream else {
                // The resolve records availability either way: false
                // means the /player answer had no video format.
                let available = await InnerTubeClient.shared.videoAvailability(for: videoId)
                self.musicVideoAvailable = available
                self.musicVideoError =
                    available == false
                    ? "No music video for this song."
                    : "The video could not be loaded."
                return
            }
            self.musicVideoAvailable = true
            self.startMusicVideo(stream: stream, for: track)
        }
    }

    private func startMusicVideo(stream: InnerTubeClient.VideoStream, for track: Track) {
        let videoPlayer = AVPlayer(playerItem: AVPlayerItem(url: stream.url))
        videoPlayer.isMuted = true
        videoPlayer.volume = 0
        videoPlayer.defaultRate = Float(AudioSettingsStore.shared.speed)
        // The video is a picture, not a second soundtrack: it never
        // becomes the audio session's player.
        videoPlayer.audiovisualBackgroundPlaybackPolicy = .continuesIfPossible
        musicVideoPlayer = videoPlayer
        isMusicVideoMode = true
        syncMusicVideo(forceSeek: true)
        // Keep the picture trimmed onto the engine clock, one step a
        // second while it shows.
        musicVideoSyncTimer?.invalidate()
        musicVideoSyncTimer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) {
            [weak self] _ in
            MainActor.assumeIsolated {
                self?.syncMusicVideo()
            }
        }
        DebugLog.log("player", "music video on \(track.videoId) (itag \(stream.itag))")
    }

    private func disableMusicVideo() {
        let wasOn = isMusicVideoMode
        musicVideoTask?.cancel()
        musicVideoTask = nil
        musicVideoSyncTimer?.invalidate()
        musicVideoSyncTimer = nil
        if let controller = musicVideoPiPController, controller.isPictureInPictureActive {
            controller.stopPictureInPicture()
        }
        musicVideoPiPController = nil
        musicVideoPlayer?.pause()
        musicVideoPlayer = nil
        isMusicVideoMode = false
        isMusicVideoPiPActive = false
        musicVideoLoading = false
        if wasOn {
            DebugLog.log("player", "music video off")
        }
    }

    /// One sync step for the muted picture player: play/pause with the
    /// engine, seek when the gap is too big to trim, trim the rate when
    /// it is small. The engine is the master clock; the picture never
    /// drives anything.
    private func syncMusicVideo(forceSeek: Bool = false) {
        guard isMusicVideoMode, let videoPlayer = musicVideoPlayer else { return }
        if !isPlaying {
            if videoPlayer.rate != 0 { videoPlayer.pause() }
            return
        }
        let engineRate = Double(AudioSettingsStore.shared.speed)
        if videoPlayer.rate == 0 {
            videoPlayer.defaultRate = Float(engineRate)
            videoPlayer.play()
        }
        let audioTime = currentTime
        let videoTime = videoPlayer.currentTime().seconds
        guard videoTime.isFinite, audioTime.isFinite else { return }
        let drift = videoTime - audioTime
        let gap = abs(drift)
        if forceSeek || gap > 1.0 {
            videoPlayer.seek(
                to: CMTime(seconds: max(0, audioTime), preferredTimescale: 600),
                toleranceBefore: .zero,
                toleranceAfter: .zero
            )
            videoPlayer.rate = Float(engineRate)
            return
        }
        if gap > 0.15 {
            let trim = max(-0.05, min(0.05, -drift * 0.25))
            videoPlayer.rate = Float(engineRate * (1 + trim))
        } else if abs(Double(videoPlayer.rate) - engineRate) > 0.001 {
            videoPlayer.rate = Float(engineRate)
        }
    }

    /// Called by the video view when PiP starts/stops (the OS overlay
    /// can close PiP too) — the button label follows it.
    func setMusicVideoPiPActive(_ active: Bool) {
        isMusicVideoPiPActive = active
    }

    /// Picture-in-picture for the music video. The button is the control:
    /// PiP keeps the picture playing while the app is backgrounded or the
    /// user browses elsewhere in the app (the audio background mode is
    /// already on), and the audio keeps playing from the engine either way.
    func toggleMusicVideoPiP() {
        guard isMusicVideoMode, let controller = musicVideoPiPController else {
            musicVideoError = "Picture-in-picture needs the video player — open the video first."
            return
        }
        guard AVPictureInPictureController.isPictureInPictureSupported() else {
            musicVideoError = "Picture-in-picture is not available on this device."
            return
        }
        if controller.isPictureInPictureActive {
            controller.stopPictureInPicture()
        } else {
            controller.startPictureInPicture()
        }
    }

    /// The AVPlayer for the inline video surface, when the current track
    /// is a video podcast episode — the same engine, so play/pause stay
    /// in sync with the Now Playing controls.
    var videoPlayer: AVPlayer? {
        guard let track = current,
            PodcastStore.shared.isVideoEpisode(videoId: track.videoId)
        else { return nil }
        return engine
    }

    /// Start the overlap into `queue[index]`: the track loads on the
    /// second player at volume 0, the ramp brings it up while the
    /// outgoing track falls, and `completeCrossfade` swaps the players.
    private func startCrossfade(to index: Int) {
        guard AudioSettingsStore.shared.crossfadeSeconds > 0,
            crossfade == nil, isPlaying, repeatMode != .one
        else { return }
        guard queue.indices.contains(index) else { return }
        let track = queue[index]
        crossfade = CrossfadeState(
            targetIndex: index, track: track, timer: nil, startedAt: Date(), adopted: false
        )
        if let local = DownloadsStore.shared.audioURL(videoId: track.videoId) {
            if var fade = crossfade, fade.targetIndex == index {
                fade.source = .downloaded
                crossfade = fade
            }
            beginCrossfadeRamp(item: AVPlayerItem(url: local), index: index)
            return
        }
        // Remote: resolve while the outgoing track keeps playing — the
        // fade starts once the item is ready, never before.
        Task { [weak self] in
            guard let self else { return }
            guard let resolved = await self.resolveRemoteURL(videoId: track.videoId) else {
                await MainActor.run { self.abortCrossfade() }
                return
            }
            guard self.crossfade?.targetIndex == index else { return }
            if var fade = self.crossfade, fade.targetIndex == index {
                fade.source = resolved.source
                self.crossfade = fade
            }
            let asset = AVURLAsset(url: resolved.url)
            asset.resourceLoader.setDelegate(self.streamLoader, queue: self.streamLoaderQueue)
            await MainActor.run {
                self.beginCrossfadeRamp(item: AVPlayerItem(asset: asset), index: index)
            }
        }
    }

    /// The crossfade item is built: wire its end + failure observers,
    /// start it silent at the right speed, and start the volume ramp.
    private func beginCrossfadeRamp(item: AVPlayerItem, index: Int) {
        guard let fade = crossfade, fade.targetIndex == index, !fade.adopted else { return }
        item.audioTimePitchAlgorithm =
            AudioSettingsStore.shared.preservePitch ? .spectral : .varispeed
        crossfadePlayer.defaultRate = Float(AudioSettingsStore.shared.speed)
        // The end observer follows the item that will be current after
        // the swap; the outgoing item's observer is replaced, and the
        // ramp tick below is what completes an early outgoing ending.
        if let endObserver {
            NotificationCenter.default.removeObserver(endObserver)
        }
        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                self?.advance(manual: false)
            }
        }
        // A crossfade item that fails must not take the queue down with
        // it: park the fade and let the outgoing track end normally.
        statusObservation?.invalidate()
        statusObservation = item.observe(\.status, options: [.new]) { [weak self] observed, _ in
            guard observed.status == .failed else { return }
            Task { @MainActor in
                self?.abortCrossfade()
            }
        }
        crossfadePlayer.replaceCurrentItem(with: item)
        crossfadePlayer.volume = 0
        crossfadePlayer.play()
        crossfade?.startedAt = Date()
        crossfade?.timer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.crossfadeTick()
            }
        }
    }

    /// One ramp step (0.1 s): equal-power volumes, like the web client.
    /// Completes early when the outgoing track ends mid-fade.
    private func crossfadeTick() {
        guard var fade = crossfade, !fade.adopted else { return }
        let seconds = AudioSettingsStore.shared.crossfadeSeconds
        let elapsed = Date().timeIntervalSince(fade.startedAt)
        let progress = seconds > 0 ? elapsed / seconds : 1
        let outgoingDone: Bool = {
            guard let item = engine.currentItem else { return true }
            let time = item.currentTime().seconds
            return duration > 0 && time.isFinite && time >= duration - 0.05
        }()
        if outgoingDone || progress >= 1 {
            fade.adopted = true
            crossfade = fade
            completeCrossfade()
            return
        }
        let angle = min(max(progress, 0), 1) * Double.pi / 2
        engine.volume = Float(cos(angle))
        crossfadePlayer.volume = Float(sin(angle))
    }

    /// The swap: the second player becomes the engine, the queue
    /// advances exactly as `advance` would, and the old player is parked
    /// for the next fade. The time observer moves to the new engine —
    /// it was attached to the old player object.
    private func completeCrossfade() {
        guard let fade = crossfade else { return }
        fade.timer?.invalidate()
        crossfade = nil
        let finished = engine
        engine = crossfadePlayer
        crossfadePlayer = finished
        crossfadePlayer.pause()
        crossfadePlayer.volume = 1
        crossfadePlayer.replaceCurrentItem(with: nil)
        engine.volume = 1
        currentIndex = fade.targetIndex
        // The adopted item already plays: only the state around it is
        // rebuilt (see `prepareTrack`), never a fresh start. The
        // playhead is the item's real position, not 0 — the fade already
        // played seconds of it.
        prepareTrack(fade.track, resumeAt: 0)
        // `prepareTrack` cleared the source (fresh track); the adopted
        // item's source was carried through the fade state — restore it
        // so the label names what is actually playing.
        playbackSource = fade.source
        let adoptedTime = engine.currentTime().seconds
        if adoptedTime.isFinite, adoptedTime > 0 {
            currentTime = adoptedTime
        }
        // `prepareTrack` raised the buffering flag; the time observer
        // clears it once the adopted item reports readyToPlay, so a
        // still-buffering adoption keeps its spinner instead of
        // claiming to play.
        isPlaying = true
        LibraryStore.shared.recordPlay(fade.track)
        applyPlaybackSpeed()
        moveTimeObserver(from: finished, to: engine)
        syncNowPlaying()
        pushLiveActivity(force: true)
    }

    /// Stop a fade in flight: park the second player, restore full
    /// volume, and let the outgoing track end normally. Called from
    /// every manual move (skip / previous / retry / stop) and from the
    /// fade's own failure paths. If the outgoing track already ended
    /// while the fade was starting, the normal advance runs instead of
    /// stranding the queue — and the return value says so, so a manual
    /// skip that triggered the abort does not advance twice.
    @discardableResult
    private func abortCrossfade() -> Bool {
        guard let fade = crossfade else { return false }
        fade.timer?.invalidate()
        crossfade = nil
        crossfadePlayer.pause()
        crossfadePlayer.replaceCurrentItem(with: nil)
        crossfadePlayer.volume = 1
        engine.volume = 1
        // The outgoing item's end observer was replaced by the fade's
        // own at fade start — if the track already ended, advance now.
        if duration > 0, currentTime >= duration - 0.1 {
            advance(manual: false)
            return true
        }
        return false
    }

    /// The 0.5 s tick, kept as a stored block so a crossfade adoption
    /// can move it between players: a periodic observer belongs to the
    /// player object it was added to, and a paused player never ticks.
    /// The block reads `self.engine`, so it always follows the swap.
    private var timeObserverBlock: ((CMTime) -> Void)?

    private func observePlayback() {
        let interval = CMTime(seconds: 0.5, preferredTimescale: 600)
        timeObserverBlock = { [weak self] time in
            MainActor.assumeIsolated {
                guard let self, self.hasQueue else { return }
                if time.seconds.isFinite {
                    self.currentTime = time.seconds
                }
                if let item = self.engine.currentItem {
                    let itemDuration = item.duration.seconds
                    if itemDuration.isFinite, itemDuration > 0 {
                        self.duration = itemDuration
                    }
                    if self.isBuffering, item.status == .readyToPlay {
                        self.isBuffering = false
                    }
                }
                self.syncNowPlayingThrottled()
                self.pushLiveActivity()
                if Date().timeIntervalSince(self.lastResumeSave) > 5 {
                    self.persistResume()
                }
                self.maybeSaveEpisodeProgress()
                self.maybeSkipSponsorSegment()
                self.maybeStartCrossfade()
            }
        }
        if let timeObserverBlock {
            timeObserver = engine.addPeriodicTimeObserver(
                forInterval: interval, queue: .main, using: timeObserverBlock
            )
        }
    }

    /// Re-attach the 0.5 s tick to the player that is now sounding
    /// (crossfade adoption). The old player is paused, so its observer
    /// would never fire again if left there.
    private func moveTimeObserver(from oldPlayer: AVPlayer, to player: AVPlayer) {
        guard let timeObserver, let timeObserverBlock else { return }
        oldPlayer.removeTimeObserver(timeObserver)
        self.timeObserver = player.addPeriodicTimeObserver(
            forInterval: CMTime(seconds: 0.5, preferredTimescale: 600),
            queue: .main,
            using: timeObserverBlock
        )
    }

    /// A 1 s tick for the lyric Live Activity, independent of AVPlayer's
    /// time observer. That observer can go quiet (a stalled item, a
    /// background hiccup) while playback is actually still rolling, and the
    /// Lock Screen is the one surface the user watches the whole time.
    private func startActivityPump() {
        Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                if Task.isCancelled { return }
                guard let self, self.hasQueue, self.isPlaying else { continue }
                self.pushLiveActivity(force: true)
            }
        }
    }

    // MARK: - Lyrics

    private func loadLyrics(for track: Track) {
        lyricTask?.cancel()
        let provider = SettingsStore.shared.lyricsProviderParam
        let wantSynced = syncedLyricsEnabled

        // Offline first: a downloaded song's `track.json` already carries its
        // lyrics — only fall back to the network when it has none (same rule
        // as the web client).
        if let offline = Self.resolveLyrics(
            DownloadsStore.shared.detail(videoId: track.videoId)?.lyrics,
            wantSynced: wantSynced
        ) {
            lyrics = offline
            pushLiveActivity(force: true)
            return
        }

        lyricTask = Task { [weak self] in
            guard let self else { return }
            // Small delay so rapid skips only fetch the track that sticks.
            try? await Task.sleep(for: .milliseconds(400))
            if Task.isCancelled { return }
            self.lyricsLoading = true
            defer { self.lyricsLoading = false }
            let started = Date()
            do {
                let detail = try await self.api.trackDetail(track.videoId, provider: provider)
                if Task.isCancelled { return }
                DebugLog.log(
                    "lyrics",
                    "\(track.videoId) → \(detail.lyrics?.synced?.count ?? 0) timed lines in \(String(format: "%.1f", Date().timeIntervalSince(started)))s"
                )
                // The payload carries a real duration the search results often
                // lack — a 0-length scrubber otherwise never moves.
                if self.duration <= 0,
                    let seconds = detail.track.durationSeconds
                        ?? parseDurationSeconds(detail.track.durationLabel)
                {
                    self.duration = Double(seconds)
                    self.syncNowPlaying()
                }
                self.lyrics = Self.resolveLyrics(detail.lyrics, wantSynced: wantSynced)
            } catch is CancellationError {
                return
            } catch {
                if Task.isCancelled { return }
                DebugLog.log("lyrics", "\(track.videoId) failed: \(error.localizedDescription)")
                self.lyrics = nil
            }
            self.pushLiveActivity(force: true)
        }
    }

    /// Re-fetch the current track's lyrics (after a provider switch).
    func reloadLyrics() {
        guard let track = current else { return }
        loadLyrics(for: track)
    }

    /// Synced lines when asked for (and available), else the plain text.
    private static func resolveLyrics(_ lyrics: Lyrics?, wantSynced: Bool) -> Lyrics? {
        guard var resolved = lyrics else { return nil }
        if !wantSynced, resolved.hasSyncedLines {
            let plain = resolved.plainText
            resolved.synced = nil
            resolved.unsynced = plain
        }
        return resolved
    }

    // MARK: - Remote commands & Now Playing info

    /// Command handlers don't document a delivery queue — hop safely.
    private nonisolated func onMain(_ work: @escaping @MainActor () -> Void) {
        if Thread.isMainThread {
            MainActor.assumeIsolated { work() }
        } else {
            DispatchQueue.main.async { MainActor.assumeIsolated { work() } }
        }
    }

    private func configureRemoteCommands() {
        let center = MPRemoteCommandCenter.shared()
        center.playCommand.addTarget { [weak self] _ in
            guard let self else { return .commandFailed }
            self.onMain {
                if self.hasQueue, !self.isPlaying { self.togglePlayPause() }
            }
            return .success
        }
        center.pauseCommand.addTarget { [weak self] _ in
            guard let self else { return .commandFailed }
            self.onMain {
                if self.hasQueue, self.isPlaying { self.togglePlayPause() }
            }
            return .success
        }
        center.togglePlayPauseCommand.addTarget { [weak self] _ in
            guard let self else { return .commandFailed }
            self.onMain { self.togglePlayPause() }
            return .success
        }
        center.nextTrackCommand.addTarget { [weak self] _ in
            guard let self else { return .commandFailed }
            self.onMain { self.next() }
            return .success
        }
        center.previousTrackCommand.addTarget { [weak self] _ in
            guard let self else { return .commandFailed }
            self.onMain { self.previous() }
            return .success
        }
        center.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let self, let event = event as? MPChangePlaybackPositionCommandEvent else {
                return .commandFailed
            }
            let target = event.positionTime
            self.onMain {
                if self.hasQueue { self.seek(to: target) }
            }
            return .success
        }
        updateRemoteCommands()
    }

    private func updateRemoteCommands() {
        let center = MPRemoteCommandCenter.shared()
        center.nextTrackCommand.isEnabled = hasQueue
        center.previousTrackCommand.isEnabled = hasQueue
        center.changePlaybackPositionCommand.isEnabled = hasQueue
        center.playCommand.isEnabled = true
        center.pauseCommand.isEnabled = hasQueue
    }

    private func syncNowPlayingThrottled() {
        guard Date().timeIntervalSince(lastNowPlayingSync) > 1 else { return }
        syncNowPlaying()
    }

    private func syncNowPlaying() {
        lastNowPlayingSync = Date()
        let info = MPNowPlayingInfoCenter.default()
        guard let track = current else {
            info.nowPlayingInfo = [:]
            return
        }
        var dict: [String: Any] = [
            MPMediaItemPropertyTitle: track.title,
            MPMediaItemPropertyArtist: track.artistLine,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: currentTime,
            MPNowPlayingInfoPropertyPlaybackRate: isPlaying ? 1.0 : 0.0,
            MPNowPlayingInfoPropertyDefaultPlaybackRate: 1.0,
        ]
        // A track whose length hasn't come back yet must not lock the session
        // into a 0:00 total: the system shows "--:--" until real duration
        // lands (which it does the moment the lyrics payload arrives).
        if duration > 0 {
            dict[MPMediaItemPropertyPlaybackDuration] = duration
        }
        if !track.albumName.isEmpty {
            dict[MPMediaItemPropertyAlbumTitle] = track.albumName
        }
        // The media session wants 1:1 — hand it the center crop, never the
        // raw 16:9 thumbnail (which renders stretched in Control Center).
        if let square = artworkCache[track.videoId] {
            dict[MPMediaItemPropertyArtwork] = MPMediaItemArtwork(boundsSize: square.size) { _ in square }
        }
        // iOS 26 lock-screen motion artwork, when the track has any.
        if let motionURL = motionArtworkURL {
            dict = animatedArtwork(dict, track: track, motionURL: motionURL)
        }
        info.nowPlayingInfo = dict
        // Connect the session the moment a song opens — the system then owns
        // the transport and shows the real clock (or "--:--" while duration
        // is still unknown) instead of waiting for the first time tick.
        info.playbackState = isPlaying ? .playing : .paused

        // Kick the artwork fetch once per track; the cache is consulted on
        // every later sync so the square crop lands as soon as it exists.
        if artworkCache[track.videoId] == nil, artworkPending.insert(track.videoId).inserted {
            Task { [weak self] in
                guard let self else { return }
                defer { self.artworkPending.remove(track.videoId) }
                _ = await self.squareArtwork(for: track)
            }
        }
    }

    /// Center-cropped square artwork for a track — the media session's 1:1
    /// image. Downloaded copy first (no network), then the payload artwork.
    /// Also where the adaptive accent is read out of the cover's pixels.
    func squareArtwork(for track: Track) async -> UIImage? {
        if let cached = artworkCache[track.videoId] { return cached }
        var image: UIImage?
        if let local = DownloadsStore.shared.artworkURL(videoId: track.videoId) {
            image = UIImage(contentsOfFile: local.path)
        }
        if image == nil, let remote = track.artwork ?? track.artworkAlt, let url = URL(string: remote),
            let (data, _) = try? await URLSession.shared.data(from: url)
        {
            image = UIImage(data: data)
        }
        guard let image else { return nil }
        let square = Self.centerSquare(of: image)
        artworkCache[track.videoId] = square
        if artworkCache.count > 30, let stale = artworkCache.keys.first(where: { $0 != track.videoId }) {
            artworkCache.removeValue(forKey: stale)
        }
        updateAdaptiveColor(videoId: track.videoId, image: square)
        if current?.videoId == track.videoId { syncNowPlaying() }
        return square
    }

    /// Read the cover's accent (ArtworkPalette — the frontend algorithm) and
    /// publish it for `Color.carmen`. Cached per videoId; "" means "no
    /// readable colour" so a grey cover is never re-scanned.
    private func updateAdaptiveColor(videoId: String, image: UIImage) {
        if let cached = adaptiveHexCache[videoId] {
            applyAdaptiveColor(hex: cached.isEmpty ? nil : cached)
            return
        }
        let hex = ArtworkPalette.accentHex(of: image) ?? ""
        adaptiveHexCache[videoId] = hex
        if adaptiveHexCache.count > 30 {
            adaptiveHexCache.removeValue(forKey: adaptiveHexCache.keys.first { $0 != videoId } ?? "")
        }
        DebugLog.log("palette", "\(videoId) → \(hex.isEmpty ? "none" : hex)")
        applyAdaptiveColor(hex: hex.isEmpty ? nil : hex)
    }

    private func applyAdaptiveColor(hex: String?) {
        guard current?.videoId != nil else { return }
        if adaptiveColorHex != hex {
            adaptiveColorHex = hex
        }
    }

    /// Crop a rectangle down to its centered square (what the system views
    /// expect for `MPMediaItemArtwork` and the 1×1 animated-artwork slot).
    private static func centerSquare(of image: UIImage) -> UIImage {
        guard let cg = image.cgImage else { return image }
        let side = min(cg.width, cg.height)
        let origin = CGPoint(x: (cg.width - side) / 2, y: (cg.height - side) / 2)
        guard let cropped = cg.cropping(to: CGRect(origin: origin, size: CGSize(width: side, height: side)))
        else { return image }
        return UIImage(cgImage: cropped, scale: image.scale, orientation: image.imageOrientation)
    }

    /// Attach an `MPMediaItemAnimatedArtwork` (iOS 26) when the track has
    /// motion artwork. The system calls the handlers later: the preview must
    /// return a square image fast; the video handler answers with a *local*
    /// file URL (MotionArtwork's disk cache, prefetched when the URL resolved).
    /// The object itself is cached — syncNowPlaying runs every second while
    /// playing, and rebuilding the artwork each time churns the lock screen.
    private func animatedArtwork(_ dict: [String: Any], track: Track, motionURL: String) -> [String: Any] {
        guard #available(iOS 26.0, *) else { return dict }
        guard MPNowPlayingInfoCenter.supportedAnimatedArtworkKeys.contains(
            MPNowPlayingInfoProperty1x1AnimatedArtwork
        ) else { return dict }

        let preview = artworkCache[track.videoId]
        let artworkID = "carmen.\(track.album?.id ?? track.videoId)"
        let cacheKey = "\(artworkID)|\(motionURL)"
        var updated = dict
        if let cached = animatedArtworkCache[cacheKey] as? MPMediaItemAnimatedArtwork {
            updated[MPNowPlayingInfoProperty1x1AnimatedArtwork] = cached
            return updated
        }
        let animated = MPMediaItemAnimatedArtwork(
            artworkID: artworkID,
            previewImageRequestHandler: { [weak self] _ in
                if let preview { return preview }
                guard let self else { return nil }
                return await self.squareArtwork(for: track)
            },
            videoAssetFileURLRequestHandler: { _ in
                await MotionArtwork.localFile(urlString: motionURL, id: artworkID)
            }
        )
        animatedArtworkCache[cacheKey] = animated
        if animatedArtworkCache.count > 8, let stale = animatedArtworkCache.keys.first(where: { $0 != cacheKey }) {
            animatedArtworkCache.removeValue(forKey: stale)
        }
        updated[MPNowPlayingInfoProperty1x1AnimatedArtwork] = animated
        return updated
    }

    // MARK: - Related songs

    /// Fetch `/browsing/related/{id}` for the current track (debounced so
    /// rapid skips only load the track that sticks). The first 10 feed the
    /// Home "Suggested for you" pool.
    private func loadRelated(for track: Track) {
        relatedTask?.cancel()
        relatedTask = Task { [weak self] in
            guard let self else { return }
            // Small delay so rapid skips only fetch the track that sticks.
            try? await Task.sleep(for: .milliseconds(400))
            if Task.isCancelled { return }
            self.relatedLoading = true
            do {
                let tracks = try await self.api.related(track.videoId, limit: 25)
                if Task.isCancelled { return }
                let cleaned = tracks.filter { $0.videoId != track.videoId }
                self.related = cleaned
                self.relatedVideoId = track.videoId
                self.relatedLoading = false
                LibraryStore.shared.addSuggestions(Array(cleaned.prefix(10)))
            } catch is CancellationError {
                self.relatedLoading = false
            } catch {
                if !Task.isCancelled {
                    self.related = []
                    self.relatedVideoId = track.videoId
                    self.relatedLoading = false
                }
            }
        }
    }

    /// Natural end of the queue → keep playing from the related list (the
    /// web client's buildNext: unplayed first, then the whole list again).
    @discardableResult private func continueWithRelated() -> Bool {
        guard relatedVideoId == current?.videoId, !related.isEmpty else { return false }
        let queued = Set(queue.map(\.videoId))
        let finished = current?.videoId
        var upcoming = related.filter { !queued.contains($0.videoId) && $0.videoId != finished }
        if upcoming.isEmpty {
            // Everything related is already queued — cycle the list anyway so
            // the music never just stops mid-session.
            upcoming = related.filter { $0.videoId != finished }
        }
        guard !upcoming.isEmpty else { return false }
        queue.append(contentsOf: upcoming)
        persistQueue()
        currentIndex += 1
        startCurrent(resumeAt: 0)
        return true
    }

    // MARK: - Motion artwork

    /// Walk the Apple-catalogue chain for the track's motion cover (album
    /// browse id → iTunes collection → mp4). "No motion art" caches too, so
    /// a track is only ever looked up once. The mp4 itself is prefetched the
    /// moment the URL resolves — the lock-screen handler then usually just
    /// re-checks the disk instead of downloading under a 30 s deadline.
    private func resolveMotionArtwork(for track: Track) {
        motionTask?.cancel()
        motionArtworkURL = nil
        motionTask = Task { [weak self] in
            guard let self else { return }
            let resolved = await self.motionURL(for: track)
            if Task.isCancelled { return }
            self.motionArtworkURL = resolved
            if let resolved {
                DebugLog.log("motion", "\(track.videoId) → \(resolved)")
                MotionArtwork.prefetch(urlString: resolved, id: "carmen.\(track.album?.id ?? track.videoId)")
            }
            self.syncNowPlaying()  // pick the animated artwork up (or drop it)
        }
    }

    private func motionURL(for track: Track) async -> String? {
        let key: String
        if let albumId = track.album?.id, !albumId.isEmpty {
            key = "album:\(albumId)"
        } else {
            key = "term:\(track.title)|\(track.artistLine)"
        }
        if let cached = motionURLCache[key] { return cached.isEmpty ? nil : cached }

        let api = self.api
        var resolved: String?
        do {
            var collectionId: Int?
            if let albumId = track.album?.id, albumId.hasPrefix("MPRE") {
                collectionId = try await api.itunesId(albumId)
            }
            if collectionId == nil {
                collectionId = try await api.itunesId(term: "\(track.title) - \(track.artistLine)", entity: "song")
            }
            if let collectionId {
                resolved = try await api.animatedArtwork(collectionId)
            }
        } catch is CancellationError {
            return nil
        } catch {
            resolved = nil
        }
        motionURLCache[key] = resolved ?? ""
        return resolved
    }

    // MARK: - Live Activity

    private func pushLiveActivity(force: Bool = false) {
        guard SettingsStore.shared.liveActivitiesEnabled else {
            if force { LyricActivityController.shared.end() }
            return
        }
        guard let track = current else {
            if force { LyricActivityController.shared.end() }
            return
        }
        if !force, Date().timeIntervalSince(lastActivityPush) < 1 { return }
        lastActivityPush = Date()

        let elapsedMs = Int((currentTime * 1000).rounded(.down))
        let active = lyrics?.displayLine(atMs: elapsedMs)
        let nextIndex = lyrics?.vocalLineIndex(atMs: elapsedMs)
        let nextLine = lyrics?.nextVocalLine(after: nextIndex)

        let state = LyricActivityAttributes.ContentState(
            line: active?.text ?? "",
            nextLine: nextLine?.text ?? "",
            title: track.title,
            artist: track.artistLine,
            artworkURL: track.artwork ?? track.artworkAlt,
            artworkData: ArtworkThumbCache.shared.cached(videoId: track.videoId),
            isPlaying: isPlaying,
            progress: progress,
            elapsed: currentTime,
            duration: duration
        )
        LyricActivityController.shared.update(state, videoId: track.videoId)
    }

    // MARK: - Persistence

    private func persistQueue() {
        guard let data = try? JSONEncoder().encode(queue) else { return }
        UserDefaults.standard.set(data, forKey: queueKey)
    }

    private func persistResume() {
        lastResumeSave = Date()
        guard let track = current else { return }
        let payload: [String: Any] = [
            "videoId": track.videoId,
            "time": currentTime,
            "index": currentIndex,
        ]
        UserDefaults.standard.set(payload, forKey: resumeKey)
    }

    /// Rehydrate the queue on launch. Playback itself never auto-starts
    /// (iOS requires user interaction) — the play button resumes from here.
    private func restorePersistedQueue() {
        defer { updateRemoteCommands() }
        guard let data = UserDefaults.standard.data(forKey: queueKey),
            let saved = try? JSONDecoder().decode([Track].self, from: data),
            !saved.isEmpty
        else { return }
        queue = saved
        let payload = UserDefaults.standard.dictionary(forKey: resumeKey) as? [String: Any]
        currentIndex = min(max(payload?["index"] as? Int ?? 0, 0), saved.count - 1)
        if let track = current {
            duration = Double(track.durationSeconds ?? parseDurationSeconds(track.durationLabel) ?? 0)
            if let time = payload?["time"] as? Double {
                currentTime = min(max(time, 0), duration)
            }
            syncNowPlaying()
        }
    }
}
