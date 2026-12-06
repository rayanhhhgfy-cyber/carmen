//
//  InnerTube.swift
//  Carmen — direct YouTube Music InnerTube client (serverless stream tier).
//
//  Spotless origin (GPL-3.0): ported concepts from fjenn/spotless-publik —
//  the client identities (crates/innertube/clients.json, themselves copied
//  from Metrolist's YouTubeClient.kt), the visitorData flow
//  (crates/innertube/src/transport.rs), the /player request shape
//  (crates/innertube/src/models/context.rs + models/player.rs) and the
//  direct-audio format pick (crates/innertube/src/models/player.rs
//  find_format, as used by examples/resolve.rs). Rewritten in Swift for
//  URLSession; no Rust code is included. See also the matching server tier
//  (server/core.py resolve_stream_url_innertube).
//
//  Phase 1 ships ONE direct stream client: VISIONOS. Spotless's bundled
//  clients.json in this checkout contains no ANDROID_VR_1_43_32 or IOS
//  entries (only stale mentions in code comments), and its clients.rs
//  documents why: ANDROID_VR was removed 2026-09-22 (issue #292 — its URLs
//  are capped at the first mebibyte) and IOS is deliberately excluded from
//  STREAM_FALLBACK_ORDER (its URLs serve only bounded-Range requests).
//  TVHTML5_SIMPLY needs a PoToken + signature timestamp (Spotless Phase 2),
//  so it is not tried here either. When VISIONOS cannot resolve a track,
//  Player falls back to the existing server /stream path unchanged.
//

import Foundation

/// One YouTube client identity, copied verbatim from Spotless's
/// `crates/innertube/clients.json`.
private struct InnerTubeClientIdentity {
    let clientName: String
    let clientVersion: String
    /// Numeric id — goes in the `X-YouTube-Client-Name` header, not the name.
    let clientId: String
    let userAgent: String
    let osName: String?
    let osVersion: String?
    let deviceMake: String?
    let deviceModel: String?
}

private enum InnerTubeClients {
    /// The direct-URL stream client (Spotless STREAM_FALLBACK_ORDER[0]).
    static let visionOS = InnerTubeClientIdentity(
        clientName: "VISIONOS",
        clientVersion: "0.1",
        clientId: "101",
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
        osName: "visionOS",
        osVersion: "1.3.21O771",
        deviceMake: "Apple",
        deviceModel: "RealityDevice14,1"
    )

    /// WEB_REMIX — metadata client only. Its User-Agent is what the
    /// visitorData homepage fetch sends, matching the server tier
    /// (server/core.py `_fetch_visitor_data`).
    static let webRemix = InnerTubeClientIdentity(
        clientName: "WEB_REMIX",
        clientVersion: "1.20260213.01.00",
        clientId: "67",
        userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0",
        osName: nil,
        osVersion: nil,
        deviceMake: nil,
        deviceModel: nil
    )
}

/// Direct InnerTube stream resolution from the device — no Carmen server
/// involved. Anonymous + visitorData only: the iOS app holds no YouTube
/// login session, so there is no authenticated retry (that exists
/// server-side only).
actor InnerTubeClient {
    static let shared = InnerTubeClient()

    private static let baseURL = URL(string: "https://music.youtube.com/youtubei/v1/")!
    private static let homepageURL = URL(string: "https://music.youtube.com/")!
    /// Spotless's `SW_JS_DATA_URL` (`transport.rs`): the small config file
    /// the web app's service worker reads — the visitorData source, not
    /// the homepage (the homepage scrape below is only the fallback).
    private static let swJSDataURL = URL(string: "https://music.youtube.com/sw.js_data")!
    private static let origin = "https://music.youtube.com"

    /// The ANONYMOUS visitorData (Spotless's `anon_visitor` /
    /// `set_anon_visitor_data`): this client is VISIONOS-only — a client
    /// that never carries the account — so its visitorData must be a
    /// fresh anonymous one, never a signed-in account's. VISIONOS
    /// bot-checks "Topic" tracks on a missing or account-bound token
    /// and plays with a fresh anonymous one (measured 2026-11-17).
    /// Fetched once and reused until it goes stale (same 30-minute cache
    /// as the server tier). Kept in memory only, never on disk.
    private static let visitorDataTTL: TimeInterval = 30 * 60
    /// `"visitorData"\s*:\s*"([^"]+)"` — the same pattern as the server tier
    /// (`server/core.py _VISITOR_DATA_RE`). Written as NSRegularExpression
    /// rather than a `/.../` literal: bare regex literals need Swift 6
    /// language mode and this project builds in Swift 5 mode
    /// (ios/project.yml SWIFT_VERSION 5.0).
    private static let visitorDataPattern = try? NSRegularExpression(
        pattern: "\"visitorData\"\\s*:\\s*\"([^\"]+)\""
    )

    private let session: URLSession = {
        let configuration = URLSessionConfiguration.default
        configuration.timeoutIntervalForRequest = 10
        configuration.timeoutIntervalForResource = 30
        return URLSession(configuration: configuration)
    }()

    private var anonVisitorData: String?
    private var anonVisitorDataFetchedAt: Date?

    /// videoId → whether a `/player` OK answer carried a playable video
    /// format (mp4, plain URL, not live). Written whenever ANY /player
    /// answer is seen — the audio resolve informs the Watch button with
    /// no extra round trip. Nil = no answer seen yet (unknown).
    private var videoAvailability: [String: Bool] = [:]

    private init() {}

    // MARK: - Resolve

    /// Direct googlevideo audio URL for `videoId`, or nil when the direct
    /// path cannot resolve it (caller falls back to the server stream).
    ///
    /// First pass with the cached (or fresh) visitorData; when the client
    /// fails, the visitorData is refreshed once and retried — a stale token
    /// is the common cause (server/core.py does the same two-pass walk).
    func resolveDirectURL(videoId: String) async -> URL? {
        for forceRefresh in [false, true] {
            guard let visitorData = await self.visitorData(forceRefresh: forceRefresh) else {
                DebugLog.log("innertube", "no visitorData for \(videoId)")
                return nil
            }
            if let url = await player(
                videoId: videoId, client: InnerTubeClients.visionOS, visitorData: visitorData
            ) {
                return url
            }
            if !forceRefresh {
                DebugLog.log(
                    "innertube", "VISIONOS failed for \(videoId), refreshing visitorData"
                )
            }
        }
        return nil
    }

    // MARK: - Music video (Phase 5)

    /// One resolved music-video stream: the direct mp4 URL + its size.
    /// Video-only (no audio track) — the player mutes it and staples it
    /// to the audio engine's clock, Spotless-style.
    struct VideoStream: Sendable {
        let url: URL
        let itag: Int
        let width: Int
        let height: Int
    }

    /// Whether `videoId` is known to have a playable video (`true`), known
    /// to have none (`false` — a `/player` OK answer with no video format),
    /// or not yet known (`nil` — no /player answer seen for it).
    func videoAvailability(for videoId: String) -> Bool? {
        videoAvailability[videoId]
    }

    /// Direct video URL for `videoId`, or nil when the track has no
    /// playable video (or the direct path cannot resolve it). Same
    /// two-pass visitorData walk as `resolveDirectURL`; the availability
    /// is recorded either way, so a failed probe still answers the Watch
    /// button honestly.
    func resolveVideoURL(videoId: String) async -> VideoStream? {
        for forceRefresh in [false, true] {
            guard let visitorData = await self.visitorData(forceRefresh: forceRefresh) else {
                DebugLog.log("innertube", "no visitorData for video \(videoId)")
                return nil
            }
            if let response = await playerResponse(
                videoId: videoId, client: InnerTubeClients.visionOS, visitorData: visitorData
            ),
                let streamingData = response.streamingData,
                let picked = Self.pickVideo(from: streamingData),
                let urlString = picked.url, let url = URL(string: urlString)
            {
                DebugLog.log(
                    "innertube",
                    "resolved video \(videoId) via VISIONOS (itag \(picked.itag))"
                )
                return VideoStream(
                    url: url, itag: picked.itag,
                    width: picked.width ?? 0, height: picked.height ?? 0
                )
            }
            if !forceRefresh {
                DebugLog.log(
                    "innertube", "VISIONOS video failed for \(videoId), refreshing visitorData"
                )
            }
        }
        return nil
    }

    /// Record whether `response` carries a playable video for `videoId`:
    /// not a live stream (a live picture cannot be seeked onto the audio
    /// clock) and a video format picked. A response with no streamingData
    /// is not "unavailable" — it is no answer at all, and leaves a
    /// previous verdict alone.
    private func noteVideoAvailability(videoId: String, response: PlayerResponse) {
        guard let streamingData = response.streamingData else { return }
        if response.videoDetails?.isLiveContent == true {
            videoAvailability[videoId] = false
            return
        }
        videoAvailability[videoId] = Self.pickVideo(from: streamingData) != nil
    }

    // MARK: - visitorData

    private func visitorData(forceRefresh: Bool) async -> String? {
        if !forceRefresh, let cached = anonVisitorData, let fetchedAt = anonVisitorDataFetchedAt,
            Date().timeIntervalSince(fetchedAt) < Self.visitorDataTTL
        {
            return cached
        }
        do {
            let fresh = try await fetchVisitorData()
            anonVisitorData = fresh
            anonVisitorDataFetchedAt = Date()
            return fresh
        } catch {
            DebugLog.log("innertube", "visitorData fetch failed: \(error.localizedDescription)")
            return nil
        }
    }

    /// Fetch a fresh ANONYMOUS visitorData from `sw.js_data` (Spotless
    /// `fetch_web_config`): strip the `)]}'` guard, parse JSON, take the
    /// `[0][2]` string starting Cgt/Cgs. Sent with `SOCS=CAI` (the EU
    /// consent choice, as yt-dlp sends it) — without one an EU IP can be
    /// answered with the consent interstitial instead of the config.
    /// Falls back to the homepage scrape when sw.js_data yields nothing.
    private func fetchVisitorData() async throws -> String {
        do {
            var request = URLRequest(url: Self.swJSDataURL)
            request.setValue(InnerTubeClients.webRemix.userAgent, forHTTPHeaderField: "User-Agent")
            request.setValue("text/html,application/json", forHTTPHeaderField: "Accept")
            request.setValue("SOCS=CAI", forHTTPHeaderField: "Cookie")
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode)
            else {
                throw InnerTubeError.homepage(status: (response as? HTTPURLResponse)?.statusCode ?? -1)
            }
            let body = String(decoding: data, as: UTF8.self)
            if let token = Self.parseVisitorData(fromSwJSData: body) {
                return token
            }
            DebugLog.log("innertube", "no visitorData in sw.js_data, falling back to homepage")
        } catch {
            DebugLog.log(
                "innertube", "sw.js_data fetch failed (\(error.localizedDescription)), falling back to homepage"
            )
        }
        return try await fetchVisitorDataFromHomepage()
    }

    /// The `[0][2]` Cgt/Cgs string in a sw.js_data body, or nil.
    private static func parseVisitorData(fromSwJSData body: String) -> String? {
        guard let jsonStart = body.firstIndex(of: "[") else { return nil }
        let jsonText = String(body[jsonStart...])
        guard let data = jsonText.data(using: .utf8),
            let json = try? JSONSerialization.jsonObject(with: data),
            let outer = json as? [Any],
            let first = outer.first as? [Any],
            first.count > 2,
            let strings = first[2] as? [String]
        else {
            return nil
        }
        return strings.first { $0.hasPrefix("Cgt") || $0.hasPrefix("Cgs") }
    }

    /// GET the YouTube Music homepage and pull `"visitorData"` out of the
    /// page, mirroring server/core.py `_fetch_visitor_data` (same regex).
    /// The server falls back to a WEB_REMIX search call when the page
    /// carries no token; this client does not — the server stream path is
    /// the fallback here.
    private func fetchVisitorDataFromHomepage() async throws -> String {
        var request = URLRequest(url: Self.homepageURL)
        request.setValue(InnerTubeClients.webRemix.userAgent, forHTTPHeaderField: "User-Agent")
        request.setValue("text/html,application/json", forHTTPHeaderField: "Accept")
        request.setValue("en-US,en;q=0.9", forHTTPHeaderField: "Accept-Language")
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
            throw InnerTubeError.homepage(status: (response as? HTTPURLResponse)?.statusCode ?? -1)
        }
        let page = String(decoding: data, as: UTF8.self)
        guard let pattern = Self.visitorDataPattern,
            let match = pattern.firstMatch(
                in: page, range: NSRange(location: 0, length: page.utf16.count)
            ),
            match.numberOfRanges > 1,
            let tokenRange = Range(match.range(at: 1), in: page)
        else {
            throw InnerTubeError.noVisitorData
        }
        return String(page[tokenRange])
    }

    // MARK: - /player

    /// One /player attempt with one client: the decoded response, or nil.
    /// Logs why it failed — the caller decides whether to retry or fall
    /// back. A successful (OK) answer also records whether the track has
    /// a playable video, so the audio resolve informs the Watch button
    /// with no extra round trip.
    private func playerResponse(
        videoId: String, client: InnerTubeClientIdentity, visitorData: String
    ) async -> PlayerResponse? {
        do {
            let response = try await postPlayer(
                videoId: videoId, client: client, visitorData: visitorData
            )
            let status = response.playabilityStatus?.status
            guard status == "OK" else {
                let reason = response.playabilityStatus?.reason ?? status ?? "unknown"
                DebugLog.log(
                    "innertube", "\(client.clientName) not playable for \(videoId): \(reason)"
                )
                return nil
            }
            noteVideoAvailability(videoId: videoId, response: response)
            return response
        } catch {
            DebugLog.log(
                "innertube",
                "\(client.clientName) /player failed for \(videoId): \(error.localizedDescription)"
            )
            return nil
        }
    }

    /// One /player attempt with one client, audio URL only. Logs why it
    /// failed and returns nil — the caller decides whether to retry or
    /// fall back.
    private func player(
        videoId: String, client: InnerTubeClientIdentity, visitorData: String
    ) async -> URL? {
        guard let response = await playerResponse(
            videoId: videoId, client: client, visitorData: visitorData
        ),
            let streamingData = response.streamingData,
            let picked = Self.pickAudio(from: streamingData),
            let urlString = picked.url, let url = URL(string: urlString)
        else {
            DebugLog.log(
                "innertube",
                "\(client.clientName) OK for \(videoId) but no direct audio format"
            )
            return nil
        }
        DebugLog.log(
            "innertube", "resolved \(videoId) via \(client.clientName) (itag \(picked.itag))"
        )
        return url
    }

    /// POST youtubei/v1/player. Body shape mirrors Spotless's PlayerBody
    /// (models/player.rs) with no playbackContext (needs STS/cipher) and no
    /// serviceIntegrityDimensions (needs PoToken) — both are Phase 2 seams.
    /// Headers mirror Spotless's transport headers() plus the Origin the
    /// server tier sends.
    private func postPlayer(
        videoId: String, client: InnerTubeClientIdentity, visitorData: String
    ) async throws -> PlayerResponse {
        var clientDict: [String: Any] = [
            "clientName": client.clientName,
            "clientVersion": client.clientVersion,
            "hl": "en",
            "gl": "US",
            "visitorData": visitorData,
        ]
        if let osName = client.osName { clientDict["osName"] = osName }
        if let osVersion = client.osVersion { clientDict["osVersion"] = osVersion }
        if let deviceMake = client.deviceMake { clientDict["deviceMake"] = deviceMake }
        if let deviceModel = client.deviceModel { clientDict["deviceModel"] = deviceModel }

        let body: [String: Any] = [
            "context": [
                "client": clientDict,
                "request": ["internalExperimentFlags": [String](), "useSsl": true],
                "user": ["lockedSafetyMode": false],
            ],
            "videoId": videoId,
            "contentCheckOk": true,
            "racyCheckOk": true,
        ]
        let bodyData = try JSONSerialization.data(withJSONObject: body)

        var components = URLComponents(
            url: Self.baseURL.appendingPathComponent("player"), resolvingAgainstBaseURL: false
        )
        components?.queryItems = [URLQueryItem(name: "prettyPrint", value: "false")]
        guard let url = components?.url else { throw InnerTubeError.player(status: -1) }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.httpBody = bodyData
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("1", forHTTPHeaderField: "X-Goog-Api-Format-Version")
        request.setValue(client.clientId, forHTTPHeaderField: "X-YouTube-Client-Name")
        request.setValue(client.clientVersion, forHTTPHeaderField: "X-YouTube-Client-Version")
        request.setValue(Self.origin, forHTTPHeaderField: "X-Origin")
        request.setValue(Self.origin, forHTTPHeaderField: "Origin")
        request.setValue(Self.origin + "/", forHTTPHeaderField: "Referer")
        request.setValue(client.userAgent, forHTTPHeaderField: "User-Agent")
        request.setValue(visitorData, forHTTPHeaderField: "X-Goog-Visitor-Id")
        request.setValue("en-US,en;q=0.9", forHTTPHeaderField: "Accept-Language")

        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
            throw InnerTubeError.player(status: (response as? HTTPURLResponse)?.statusCode ?? -1)
        }
        do {
            return try JSONDecoder().decode(PlayerResponse.self, from: data)
        } catch {
            throw InnerTubeError.notJSON
        }
    }

    // MARK: - Format pick

    /// Best direct audio URL in a /player response, or nil.
    /// Mirror of server/core.py `_pick_innertube_audio`: only formats
    /// carrying a plain `url` count — ciphered ones (`signatureCipher`)
    /// need the player-JS decipher step, which this resolver deliberately
    /// does not reimplement (that is yt-dlp's job, one tier down).
    /// itag 140 (m4a 128k) is preferred for player compatibility; otherwise
    /// the highest-bitrate direct audio format wins.
    private static func pickAudio(from streamingData: PlayerResponse.StreamingData) -> PlayerResponse
        .StreamingData.Format?
    {
        let formats = (streamingData.adaptiveFormats ?? []) + (streamingData.formats ?? [])
        let audio = formats.filter { format in
            guard let mime = format.mimeType, mime.hasPrefix("audio/") else { return false }
            guard let url = format.url, !url.isEmpty else { return false }
            return format.signatureCipher == nil && format.cipher == nil
        }
        guard !audio.isEmpty else { return nil }
        if let preferred = audio.first(where: { $0.itag == 140 }) {
            return preferred
        }
        return audio.max(by: { ($0.bitrate ?? 0) < ($1.bitrate ?? 0) })
    }

    /// Best direct video URL in a /player response, or nil — the video
    /// twin of `pickAudio`, same rule as the web client's
    /// `pickDirectVideoFormat` (`frontend/src/player/musicVideo.ts`)
    /// and the proxy (`api/innertube/player.ts`): only mp4 (`avc1`)
    /// video-only formats carrying a plain `url` count. The clients
    /// that answer without a PoToken return NO progressive formats at
    /// all (measured 2026-12-06 — VISIONOS answers for q4Rz_DnoA-M,
    /// JGwWNGJdvx8, RYUsdVmMxxc carry adaptive video-only + audio-only
    /// only), VP9 is excluded (AVPlayer cannot decode it), and ciphered
    /// formats are excluded like the audio pick. itag 136 (720p) wins;
    /// otherwise the tallest format at or under 720p; otherwise the
    /// smallest mp4 video format there is.
    private static func pickVideo(from streamingData: PlayerResponse.StreamingData) -> PlayerResponse
        .StreamingData.Format?
    {
        let formats = (streamingData.adaptiveFormats ?? []) + (streamingData.formats ?? [])
        let video = formats.filter { format in
            guard let mime = format.mimeType, mime.hasPrefix("video/mp4") else { return false }
            guard let url = format.url, !url.isEmpty else { return false }
            return format.signatureCipher == nil && format.cipher == nil
        }
        guard !video.isEmpty else { return nil }
        if let preferred = video.first(where: { $0.itag == 136 }) {
            return preferred
        }
        let withHeight = video.filter { ($0.height ?? 0) > 0 }
            .sorted { ($0.height ?? 0) < ($1.height ?? 0) }
        if let tallestUnder = withHeight.filter({ ($0.height ?? 0) <= 720 }).last {
            return tallestUnder
        }
        if let smallest = withHeight.first {
            return smallest
        }
        return video.first
    }
}

// MARK: - Models

private enum InnerTubeError: Error, LocalizedError {
    case homepage(status: Int)
    case noVisitorData
    case player(status: Int)
    case notJSON

    var errorDescription: String? {
        switch self {
        case .homepage(let status):
            return "visitorData homepage fetch failed (\(status))"
        case .noVisitorData:
            return "no visitorData in homepage"
        case .player(let status):
            return "/player failed (\(status))"
        case .notJSON:
            return "/player answer was not JSON"
        }
    }
}

/// A JSON number that may arrive as a string — VISIONOS sends `bitrate` as
/// `"128000"` (Spotless models/player.rs `deserialize_i64_lenient`: "a
/// client quirk doesn't fail the whole response"). `itag` gets the same
/// treatment so one quirk can't sink the response.
private struct LenientInt: Decodable {
    let value: Int

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let number = try? container.decode(Int.self) {
            value = number
        } else if let text = try? container.decode(String.self), let number = Int(text) {
            value = number
        } else {
            throw DecodingError.typeMismatch(
                Int.self,
                DecodingError.Context(
                    codingPath: decoder.codingPath,
                    debugDescription: "expected an integer or a numeric string"
                )
            )
        }
    }
}

private struct PlayerResponse: Decodable {
    struct PlayabilityStatus: Decodable {
        let status: String?
        let reason: String?
    }

    struct StreamingData: Decodable {
        struct Format: Decodable {
            let itag: Int
            let url: String?
            let mimeType: String?
            let bitrate: Int?
            let width: Int?
            let height: Int?
            let signatureCipher: String?
            let cipher: String?

            private enum CodingKeys: String, CodingKey {
                case itag, url, mimeType, bitrate, width, height, signatureCipher, cipher
            }

            /// Manual decode so one odd field (a string where a number
            /// belongs, a missing bitrate) drops that format instead of the
            /// whole response.
            init(from decoder: Decoder) throws {
                let container = try decoder.container(keyedBy: CodingKeys.self)
                itag = (try? container.decode(LenientInt.self, forKey: .itag))?.value ?? 0
                url = try? container.decode(String.self, forKey: .url)
                mimeType = try? container.decode(String.self, forKey: .mimeType)
                bitrate = (try? container.decode(LenientInt.self, forKey: .bitrate))?.value
                width = (try? container.decode(LenientInt.self, forKey: .width))?.value
                height = (try? container.decode(LenientInt.self, forKey: .height))?.value
                signatureCipher = try? container.decode(String.self, forKey: .signatureCipher)
                cipher = try? container.decode(String.self, forKey: .cipher)
            }
        }

        let adaptiveFormats: [Format]?
        let formats: [Format]?
    }

    /// The video the /player answer is about — only `isLiveContent` is
    /// read (a live picture cannot be seeked onto the audio clock, so a
    /// live track has no music video here).
    struct VideoDetails: Decodable {
        let isLiveContent: Bool?
    }

    let playabilityStatus: PlayabilityStatus?
    let streamingData: StreamingData?
    let videoDetails: VideoDetails?
}
