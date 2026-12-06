//
//  SpotifyImport.swift
//  Carmen — playlist import, Phase 8.
//
//  Three ways in, all without Spotify credentials (the Web API is out: a
//  development-mode app is capped at five users and only sees playlists the
//  user owns — Spotless's `spotify.rs` says the same and reads what Spotify
//  hands anyone instead):
//
//  - a YouTube / YouTube Music playlist link → the Carmen server's
//    `/playlists/{id}` (the same endpoint the detail views use);
//  - a Spotify playlist / album link → the public embed page
//    (`open.spotify.com/embed/<kind>/<id>`), whose `__NEXT_DATA__` JSON
//    carries the first 100 tracks (Spotless's `embed` + `parse_embed`);
//  - a Spotify data-export file (`Playlist*.json` / `YourLibrary.json`)
//    → parsed entirely on-device, same shapes as the web client.
//
//  Every track is then resolved to a YouTube Music song by title + artist
//  search through the existing `/search` endpoint. The match gate is the
//  web client's `resultMatchesSource`: the title or the artist has to share
//  a word, so an unrelated top hit never becomes the user's song. A track
//  with no overlapping result is reported `notFound` — never silently
//  dropped and never guessed.
//

import Foundation

// MARK: - Source model

/// One song as the source describes it. Everything but the title is optional.
struct SpotifySourceTrack: Sendable, Hashable {
    var title: String
    var artists: [String]
    var album: String?

    /// "Title — Artist, Artist" for the import report.
    var displayName: String {
        artists.isEmpty ? title : "\(title) — \(artists.joined(separator: ", "))"
    }
}

/// One playlist read off a link or an export file.
struct SpotifySourceList: Sendable {
    var name: String
    var tracks: [SpotifySourceTrack]
    /// Rows that aren't songs (episodes, audiobooks, blank rows).
    var skipped: Int
}

/// Everything one export file holds.
struct SpotifyExport: Sendable {
    var lists: [SpotifySourceList]
    /// Saved albums in `YourLibrary.json` — not imported (no saved-album library).
    var savedAlbums: Int
    /// Followed artists in `YourLibrary.json` — not imported, same reason.
    var followedArtists: Int
}

enum SpotifyImportError: LocalizedError {
    case notLink
    case privatePlaylist
    case emptyPlaylist
    case unreadableExport
    case historyFile
    case network(String)

    var errorDescription: String? {
        switch self {
        case .notLink:
            return "That link is not a Spotify or YouTube Music playlist link."
        case .privatePlaylist:
            return "That playlist is private or no longer exists."
        case .emptyPlaylist:
            return "That playlist has no songs in it."
        case .unreadableExport:
            return "That file is not a Spotify export playlist file."
        case .historyFile:
            return
                "That is a streaming-history file, not a playlist file — pick a Playlist file or YourLibrary.json."
        case .network(let message):
            return message
        }
    }
}

// MARK: - Link parsing (port of Spotless's `parse_link`)

enum SpotifyLinkKind: String, Sendable {
    case playlist
    case album
}

/// `open.spotify.com/playlist/<id>?si=…`, the `/intl-de/` and `/embed/`
/// forms, the old `/user/<name>/playlist/<id>`, a bare host with no scheme,
/// and `spotify:playlist:<id>`. Anything else is `nil`.
func parseSpotifyLink(_ input: String) -> (kind: SpotifyLinkKind, id: String)? {
    let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return nil }
    if let rest = text.stripPrefix("spotify:") {
        let parts = rest.split(separator: ":").map(String.init)
        guard parts.count == 2,
              let kind = SpotifyLinkKind(rawValue: parts[0]),
              !parts[1].isEmpty
        else {
            return nil
        }
        return (kind, parts[1])
    }
    let withScheme = text.contains("://") ? text : "https://\(text)"
    guard let url = URL(string: withScheme),
        let host = url.host,
        host == "open.spotify.com" || host == "play.spotify.com"
    else {
        return nil
    }
    var segments = url.pathComponents.filter { $0 != "/" }
    // `/intl-de/playlist/<id>` — the locale segment carries no meaning.
    if let first = segments.first, first.hasPrefix("intl-") {
        segments.removeFirst()
    }
    if segments.first == "embed" {
        segments.removeFirst()
    }
    // `/user/<name>/playlist/<id>` — the user segment is skipped.
    if segments.count >= 4, segments[0] == "user", segments[2] == "playlist" {
        return (.playlist, segments[3])
    }
    guard segments.count == 2, let kind = SpotifyLinkKind(rawValue: segments[0]) else {
        return nil
    }
    return (kind, segments[1])
}

/// A YouTube / YouTube Music playlist link (`music.youtube.com` or
/// `youtube.com` with a `list=` parameter), or a bare playlist id.
/// Returns the playlist id, or `nil`.
func parseYouTubeMusicPlaylistLink(_ input: String) -> String? {
    let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return nil }
    let withScheme = text.contains("://") ? text : "https://\(text)"
    if let url = URL(string: withScheme),
        let host = url.host,
        host.hasSuffix("youtube.com") || host.hasSuffix("music.youtube.com"),
        let components = URLComponents(url: url, resolvingAgainstBaseURL: false)
    {
        let list = components.queryItems?.first { $0.name == "list" }?.value
        if let list, !list.isEmpty { return list }
    }
    // A bare id (`PL…`, `OLAK…`, `RD…`, `VL…`) — the server says if it is bad.
    let bare = text
    if bare.range(of: "^(PL|OLAK|RD|VL)[A-Za-z0-9_-]+$", options: .regularExpression) != nil {
        return bare
    }
    return nil
}

// MARK: - Spotify embed page (port of Spotless's `embed` + `parse_embed`)

private let embedUserAgent =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"

/// Read a Spotify playlist / album off its link. The embed page carries the
/// first 100 tracks; a longer playlist imports truncated at 100 (the embed
/// simply has no more), and the dialog says so when the count hits 100.
func fetchSpotifyPlaylist(kind: SpotifyLinkKind, id: String) async throws -> SpotifySourceList {
    let url = URL(string: "https://open.spotify.com/embed/\(kind.rawValue)/\(id)")!
    var request = URLRequest(url: url)
    request.setValue(embedUserAgent, forHTTPHeaderField: "User-Agent")
    request.timeoutInterval = 20
    let data: Data
    let response: URLResponse
    do {
        (data, response) = try await URLSession.shared.data(for: request)
    } catch {
        throw SpotifyImportError.network(error.localizedDescription)
    }
    if let http = response as? HTTPURLResponse, http.statusCode == 404 {
        throw SpotifyImportError.privatePlaylist
    }
    guard let html = String(data: data, encoding: .utf8) else {
        throw SpotifyImportError.network("The Spotify page could not be read.")
    }
    return try parseSpotifyEmbed(html: html)
}

/// The embed page changed shape under us — the import cannot read it.
private let spotifyChangedMessage =
    "Spotify changed its page — this import cannot read it."

/// The JSON a Next.js page boots from. Everything the embed shows is in it.
private func parseSpotifyEmbed(html: String) throws -> SpotifySourceList {
    let open = "<script id=\"__NEXT_DATA__\" type=\"application/json\">"
    guard let startRange = html.range(of: open) else {
        throw SpotifyImportError.network(spotifyChangedMessage)
    }
    let afterOpen = html[startRange.upperBound...]
    guard let endRange = afterOpen.range(of: "</script>") else {
        throw SpotifyImportError.network(spotifyChangedMessage)
    }
    let jsonText = String(afterOpen[..<endRange.lowerBound])
    guard let jsonData = jsonText.data(using: .utf8),
        let root = try? JSONSerialization.jsonObject(with: jsonData) as? [String: Any]
    else {
        throw SpotifyImportError.network(spotifyChangedMessage)
    }
    let pageProps = (root["props"] as? [String: Any])?["pageProps"] as? [String: Any]
    // A private or deleted playlist is usually not a real 404: the page is a
    // 200 whose props say `status: 404` and carry no `state`.
    if (pageProps?["status"] as? Int) == 404 {
        throw SpotifyImportError.privatePlaylist
    }
    guard let entity = (pageProps?["state"] as? [String: Any])?["data"] as? [String: Any],
        let entity = entity["entity"] as? [String: Any]
    else {
        throw SpotifyImportError.privatePlaylist
    }
    let name = (entity["name"] as? String) ?? (entity["title"] as? String) ?? ""
    var tracks: [SpotifySourceTrack] = []
    var skipped = 0
    for raw in (entity["trackList"] as? [[String: Any]]) ?? [] {
        let entityType = (raw["entityType"] as? String) ?? "track"
        guard entityType == "track",
            let title = raw["title"] as? String, !title.isEmpty
        else {
            skipped += 1
            continue
        }
        let subtitle = (raw["subtitle"] as? String) ?? ""
        tracks.append(
            SpotifySourceTrack(
                title: title,
                artists: splitArtists(subtitle),
                album: nil
            ))
    }
    if tracks.isEmpty {
        throw SpotifyImportError.emptyPlaylist
    }
    return SpotifySourceList(name: name, tracks: tracks, skipped: skipped)
}

/// The embed's artist line is the names joined with ", ". Splitting it back
/// breaks a name that has a comma in it ("Tyler, The Creator"); the matcher
/// only uses it for overlap, where half a name still counts.
private func splitArtists(_ line: String) -> [String] {
    line.split(separator: ",")
        .map {
            $0.trimmingCharacters(
                in: CharacterSet.whitespacesAndNewlines.union(
                    CharacterSet(charactersIn: "\u{00a0}")))
        }
        .filter { !$0.isEmpty }
}

// MARK: - Data export (same shapes as the web client)

/// Parse one export JSON file (a `Playlist*.json` or `YourLibrary.json`).
/// The shape is told apart by its keys, not its filename.
func parseSpotifyExport(_ data: Data) throws -> SpotifyExport {
    guard let parsed = try? JSONSerialization.jsonObject(with: data) else {
        throw SpotifyImportError.unreadableExport
    }
    if parsed is [Any] {
        throw SpotifyImportError.historyFile
    }
    guard let root = parsed as? [String: Any] else {
        throw SpotifyImportError.unreadableExport
    }
    if root["playlists"] != nil {
        return SpotifyExport(
            lists: readExportPlaylists(root), savedAlbums: 0, followedArtists: 0
        )
    }
    if root["tracks"] != nil || root["artists"] != nil {
        return readExportLibrary(root)
    }
    throw SpotifyImportError.unreadableExport
}

private func nonEmpty(_ value: Any?) -> String? {
    guard let string = value as? String else { return nil }
    let trimmed = string.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
}

private func exportItemToTrack(_ item: Any) -> SpotifySourceTrack? {
    guard let row = item as? [String: Any] else { return nil }
    if let track = row["track"] as? [String: Any] {
        guard let title = nonEmpty(track["trackName"]) else { return nil }
        let artist = nonEmpty(track["artistName"])
        return SpotifySourceTrack(
            title: title,
            artists: artist.map { [$0] } ?? [],
            album: nonEmpty(track["albumName"])
        )
    }
    if let local = row["localTrack"] as? [String: Any],
        let uri = local["uri"] as? String
    {
        return parseLocalUri(uri)
    }
    return nil
}

/// `spotify:local:<artist>:<album>:<title>:<seconds>` — a file the user
/// added to Spotify themselves. The title may itself contain colons, so the
/// seconds are the last segment.
private func parseLocalUri(_ uri: String) -> SpotifySourceTrack? {
    guard uri.hasPrefix("spotify:local:") else { return nil }
    let rest = String(uri.dropFirst("spotify:local:".count))
    let parts = rest.split(separator: ":", omittingEmptySubsequences: false).map(String.init)
    guard parts.count >= 4 else { return nil }
    let decode: (String) -> String = { $0.removingPercentEncoding ?? $0 }
    let titleParts = parts[2..<(parts.count - 1)].joined(separator: ":")
    guard let title = nonEmpty(decode(titleParts)) else {
        return nil
    }
    let artist = nonEmpty(decode(parts[0]))
    return SpotifySourceTrack(
        title: title,
        artists: artist.map { [$0] } ?? [],
        album: nonEmpty(decode(parts[1]))
    )
}

private func readExportPlaylists(_ root: [String: Any]) -> [SpotifySourceList] {
    var lists: [SpotifySourceList] = []
    for raw in (root["playlists"] as? [[String: Any]]) ?? [] {
        let name = nonEmpty(raw["name"]) ?? "Untitled playlist"
        var tracks: [SpotifySourceTrack] = []
        var skipped = 0
        for item in (raw["items"] as? [Any]) ?? [] {
            if let track = exportItemToTrack(item) {
                tracks.append(track)
            } else {
                skipped += 1
            }
        }
        lists.append(SpotifySourceList(name: name, tracks: tracks, skipped: skipped))
    }
    return lists
}

private func readExportLibrary(_ root: [String: Any]) -> SpotifyExport {
    var liked: [SpotifySourceTrack] = []
    var skipped = 0
    for raw in (root["tracks"] as? [[String: Any]]) ?? [] {
        guard let title = nonEmpty(raw["track"]) else {
            skipped += 1
            continue
        }
        let artist = nonEmpty(raw["artist"])
        liked.append(
            SpotifySourceTrack(
                title: title,
                artists: artist.map { [$0] } ?? [],
                album: nonEmpty(raw["album"])
            ))
    }
    var lists: [SpotifySourceList] = []
    if !liked.isEmpty {
        lists.append(
            SpotifySourceList(
                name: "Liked Songs", tracks: liked, skipped: skipped
            )
        )
    }
    return SpotifyExport(
        lists: lists,
        savedAlbums: (root["albums"] as? [Any])?.count ?? 0,
        followedArtists: (root["artists"] as? [Any])?.count ?? 0
    )
}

// MARK: - Resolving (best-effort title + artist search)

enum SpotifyMatchStatus: Sendable {
    case matched
    case notFound
    case error
}

struct SpotifyResolveResult: Sendable {
    var source: SpotifySourceTrack
    var status: SpotifyMatchStatus
    var track: Track?
}

struct SpotifyResolveOutcome: Sendable {
    var results: [SpotifyResolveResult]
    var matched: Int { results.filter { $0.status == .matched }.count }
    var notFound: Int { results.filter { $0.status == .notFound }.count }
    var errors: Int { results.filter { $0.status == .error }.count }
}

private func words(_ value: String) -> [String] {
    value.lowercased()
        .components(separatedBy: CharacterSet.alphanumerics.inverted)
        .filter { $0.count >= 3 }
}

/// Does this search result actually look like the source track? The title
/// or the artist has to share a word — the top hit for a common title is
/// often a different song, and matching it anyway would be inventing the
/// user's library.
func resultMatchesSource(_ source: SpotifySourceTrack, candidate: Track) -> Bool {
    let titleWords = Set(words(source.title))
    if words(candidate.title).contains(where: { titleWords.contains($0) }) { return true }
    let artistLine = candidate.artistLine.lowercased()
    return source.artists.contains { artist in
        let name = artist.lowercased()
        if artistLine.contains(name) || name.contains(artistLine) { return true }
        return words(artist).contains { artistLine.contains($0) }
    }
}

private func resolveOne(
    _ source: SpotifySourceTrack,
    api: API
) async -> SpotifyResolveResult {
    let query = ([source.title] + source.artists).joined(separator: " ")
    do {
        let cards = try await api.search(query, filter: "songs", limit: 5)
        for card in cards where card.kind == .song {
            guard let candidate = card.track,
                  resultMatchesSource(source, candidate: candidate)
            else {
                continue
            }
            return SpotifyResolveResult(
                source: source, status: .matched, track: candidate
            )
        }
        return SpotifyResolveResult(source: source, status: .notFound, track: nil)
    } catch {
        return SpotifyResolveResult(source: source, status: .error, track: nil)
    }
}

/// Resolve every track of one source list, three searches at a time, in
/// playlist order. `onProgress` fires per track with the real counts.
func resolveSourceTracks(
    _ list: SpotifySourceList,
    api: API,
    onProgress: (@Sendable (Int, Int) -> Void)? = nil
) async -> SpotifyResolveOutcome {
    let total = list.tracks.count
    var results = [SpotifyResolveResult?](repeating: nil, count: total)
    var done = 0
    var index = 0
    while index < total {
        let batch = Array(index..<min(index + 3, total))
        index += batch.count
        let batchResults = await withTaskGroup(
            of: (Int, SpotifyResolveResult).self
        ) { group in
            for i in batch {
                group.addTask { (i, await resolveOne(list.tracks[i], api: api)) }
            }
            var collected: [(Int, SpotifyResolveResult)] = []
            for await pair in group {
                collected.append(pair)
            }
            return collected
        }
        for (i, result) in batchResults {
            results[i] = result
            done += 1
            onProgress?(done, total)
        }
    }
    let resolved = results.compactMap { $0 }
    return SpotifyResolveOutcome(results: resolved)
}

// MARK: - YouTube Music link import

/// Fetch a YouTube Music playlist off its link and save it as a local
/// playlist. Throws when the server cannot read it or it has no songs.
func importYouTubePlaylist(listId: String, api: API, library: LibraryStore) async throws
    -> LocalPlaylist
{
    let detail = try await api.playlist(listId, limit: 100)
    guard !detail.tracks.isEmpty else {
        throw SpotifyImportError.emptyPlaylist
    }
    let name = detail.title.isEmpty ? "Imported playlist" : detail.title
    return await library.createPlaylist(named: name, tracks: detail.tracks)
}
