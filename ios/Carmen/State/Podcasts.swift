//
//  Podcasts.swift
//  Carmen — full podcast support (Phase 3, Spotless stream E, ported).
//
//  The approach is Spotless's — RSS shows keyed by feed URL, episodes as
//  `PODURL:` ids, keyless iTunes Search for discovery, OPML subscriptions,
//  SponsorBlock for YouTube-backed episodes, Podlove JSON chapters — the
//  code here is Carmen's own (Foundation XMLParser / URLSession, no Rust).
//
//  An episode plays through the normal Player as a `Track` whose videoId
//  is `PODURL:` + the first 16 hex chars of sha256(enclosure URL): a
//  filesystem-safe id (Downloads stores audio under the videoId). The
//  enclosure URL itself lives in the store's id→URL map, persisted with
//  the follows. The Player resolves that id straight to the enclosure —
//  podcast audio comes from the publisher's feed, never from InnerTube
//  or the Render relay, so the playback-source mode does not apply to it
//  (see Player.startCurrent).
//

import CryptoKit
import Foundation

// MARK: - Models

struct PodcastShow: Codable, Hashable, Identifiable, Sendable {
    /// The feed URL — the show's stable id.
    var id: String { feedURL }
    var title: String
    var author: String
    var description: String?
    var thumbnail: String?
    var feedURL: String
    var itunesId: Int?
    var episodeCount: Int?
    var serial: Bool = false
}

struct PodcastEpisode: Codable, Hashable, Identifiable, Sendable {
    /// `PODURL:` + 16 hex chars of sha256(enclosure URL).
    var id: String
    var showId: String
    var showTitle: String
    var title: String
    var description: String?
    /// Unix seconds.
    var publishedAt: Double?
    var durationSecs: Double?
    var enclosureURL: String
    var isVideo: Bool
    var thumbnail: String?
    var guid: String?
    /// Podcasting 2.0 `<podcast:chapters>` JSON URL, when the feed gives one.
    var chaptersURL: String?
    /// YouTube video id when the episode is a YouTube twin (SponsorBlock key).
    var youtubeVideoId: String?

    /// The episode as the Player sees it: show = artist, episode = title.
    func asTrack() -> Track {
        Track(
            videoId: id,
            title: title,
            artists: showTitle.isEmpty ? [] : [ArtistRef(name: showTitle)],
            durationSeconds: durationSecs.map(Int.init),
            artwork: thumbnail,
            year: publishedAt.map {
                let year = Calendar.current.component(.year, from: Date(timeIntervalSince1970: $0))
                return String(year)
            }
        )
    }
}

struct PodcastChapter: Codable, Hashable, Identifiable, Sendable {
    var id: String { "\(startSecs)-\(title)" }
    var startSecs: Double
    var endSecs: Double?
    var title: String
    var startLabel: String
    var durationLabel: String
    var img: String?
    var url: String?
}

struct SponsorBlockSegment: Codable, Hashable, Sendable {
    var start: Double
    var end: Double
    var category: String
}

struct PodcastFollow: Codable, Hashable, Sendable {
    var feedURL: String
    var title: String
    var author: String
    var thumbnail: String?
    var followedAt: Date
    var etag: String?
    var lastModified: String?
}

struct EpisodeProgress: Codable, Hashable, Sendable {
    var episodeId: String
    var positionSecs: Double
    var durationSecs: Double?
    var played: Bool
    var updatedAt: Date
}

/// `PODURL:` + first 16 hex chars of sha256(enclosure URL).
func podcastEpisodeId(for enclosureURL: String) -> String {
    let digest = SHA256.hash(data: Data(enclosureURL.utf8))
    let hex = digest.prefix(8).map { String(format: "%02x", $0) }.joined()
    return "PODURL:\(hex)"
}

func isPodcastVideoId(_ videoId: String) -> Bool {
    videoId.hasPrefix("PODURL:")
}

/// A direct-enclosure track: a podcast episode or an audiobook chapter.
/// Speech never crossfades, carries no lyrics / related / motion
/// artwork, and its progress is saved by the same 5 s saver.
func isSpeechVideoId(_ videoId: String) -> Bool {
    isPodcastVideoId(videoId) || isAudiobookVideoId(videoId)
}

/// Played when the playhead is past 95% or within 60 s of the end.
func isEpisodeFinished(positionSecs: Double, durationSecs: Double?) -> Bool {
    guard let durationSecs, durationSecs > 0 else { return false }
    return positionSecs >= durationSecs - 60 || positionSecs / durationSecs >= 0.95
}

func formatPodcastDuration(_ totalSecs: Double) -> String {
    let secs = max(0, Int(totalSecs))
    let h = secs / 3600
    let m = (secs % 3600) / 60
    let s = secs % 60
    if h > 0 { return String(format: "%d:%02d:%02d", h, m, s) }
    return String(format: "%d:%02d", m, s)
}

// MARK: - RSS parsing (Foundation XMLParser)

enum PodcastFeedError: Error, Sendable {
    case notAFeed
    case httpStatus(Int)
    case tooLarge
    case timeout
}

/// `MM:SS` / `H:MM:SS` / plain seconds → seconds.
func parseItunesDuration(_ raw: String?) -> Double? {
    guard let raw else { return nil }
    let text = raw.trimmingCharacters(in: .whitespaces)
    guard !text.isEmpty else { return nil }
    if text.contains(":") {
        let parts = text.split(separator: ":").compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
        guard parts.count == text.split(separator: ":").count else { return nil }
        switch parts.count {
        case 2: return parts[0] * 60 + parts[1]
        case 3: return parts[0] * 3600 + parts[1] * 60 + parts[2]
        default: return nil
        }
    }
    return Double(text).map { max(0, $0) }
}

func stripHTML(_ html: String) -> String {
    // Feed notes are shown as plain text — tags stripped, entities decoded
    // by the XML parser already having run over the feed itself.
    var out = html
    while let start = out.range(of: "<"), let end = out.range(of: ">", range: start.upperBound..<out.endIndex) {
        out.removeSubrange(start.lowerBound..<end.upperBound)
    }
    return out
        .replacingOccurrences(of: "&amp;", with: "&")
        .replacingOccurrences(of: "&lt;", with: "<")
        .replacingOccurrences(of: "&gt;", with: ">")
        .replacingOccurrences(of: "&quot;", with: "\"")
        .replacingOccurrences(of: "&#038;", with: "&")
        .replacingOccurrences(of: "&#38;", with: "&")
        .replacingOccurrences(of: "&apos;", with: "'")
        .components(separatedBy: .whitespacesAndNewlines)
        .filter { !$0.isEmpty }
        .joined(separator: " ")
}

/// One `<item>` / `<entry>` being built by the parser.
private struct ItemBuilder {
    var title = ""
    var enclosureURL: String?
    var enclosureIsVideo = false
    var pubDate = ""
    var durationRaw: String?
    var description = ""
    var contentEncoded = ""
    var guid = ""
    var image: String?
    var chaptersURL: String?
}

private final class RSSFeedParserDelegate: NSObject, XMLParserDelegate {
    private(set) var showTitle = ""
    private(set) var showAuthor = ""
    private(set) var showDescription = ""
    private(set) var showThumbnail: String?
    private(set) var showSerial = false
    private(set) var episodes: [PodcastEpisode] = []

    private var inChannel = false
    private var inItem = false
    /// Element stack: text accumulates per open element, so markup nested
    /// inside a description (`<b>`, `<p>`) cannot wipe the text around it.
    private var textStack: [(element: String, text: String)] = []
    private var currentItem = ItemBuilder()
    private var sawChannel = false
    private var sawFeed = false
    private var feedURL: String

    init(feedURL: String) {
        self.feedURL = feedURL
    }

    func parser(
        _ parser: XMLParser,
        didStartElement elementName: String,
        namespaceURI: String?,
        qualifiedName qName: String?,
        attributes attributeDict: [String: String] = [:]
    ) {
        textStack.append((element: elementName, text: ""))
        switch elementName {
        case "channel":
            inChannel = true
            sawChannel = true
        case "feed":
            sawFeed = true
        case "item", "entry":
            inItem = true
            currentItem = ItemBuilder()
        case "enclosure":
            if inItem, let url = attributeDict["url"], !url.isEmpty {
                let type = (attributeDict["type"] ?? "").lowercased()
                if type.isEmpty || type.hasPrefix("audio") || type.hasPrefix("video") {
                    currentItem.enclosureURL = url
                    currentItem.enclosureIsVideo = type.hasPrefix("video")
                }
            }
        case "link":
            if inItem, attributeDict["rel"] == "enclosure",
                let url = attributeDict["href"], !url.isEmpty
            {
                let type = (attributeDict["type"] ?? "").lowercased()
                if type.isEmpty || type.hasPrefix("audio") || type.hasPrefix("video") {
                    currentItem.enclosureURL = url
                    currentItem.enclosureIsVideo = type.hasPrefix("video")
                }
            }
        case "media:content":
            if inItem, currentItem.enclosureURL == nil,
                let url = attributeDict["url"], !url.isEmpty
            {
                let type = (attributeDict["type"] ?? attributeDict["medium"] ?? "").lowercased()
                if type.isEmpty || type.hasPrefix("audio") || type.hasPrefix("video") {
                    currentItem.enclosureURL = url
                    currentItem.enclosureIsVideo = type.hasPrefix("video") || type == "video"
                }
            }
        case "itunes:image":
            if let href = attributeDict["href"], !href.isEmpty {
                if inItem { currentItem.image = href } else if inChannel { showThumbnail = href }
            }
        case "media:thumbnail":
            if inItem, let url = attributeDict["url"], !url.isEmpty, currentItem.image == nil {
                currentItem.image = url
            }
        case "podcast:chapters":
            if inItem, let url = attributeDict["url"], url.hasPrefix("http") {
                currentItem.chaptersURL = url
            }
        default:
            break
        }
    }

    func parser(_ parser: XMLParser, foundCharacters string: String) {
        guard !textStack.isEmpty else { return }
        textStack[textStack.count - 1].text += string
    }

    func parser(_ parser: XMLParser, foundCDATA cdataBlock: Data) {
        if let string = String(data: cdataBlock, encoding: .utf8), !textStack.isEmpty {
            textStack[textStack.count - 1].text += string
        }
    }

    func parser(
        _ parser: XMLParser,
        didEndElement elementName: String,
        namespaceURI: String?,
        qualifiedName qName: String?
    ) {
        guard let top = textStack.popLast() else { return }
        // Text of a nested element belongs to its parent too.
        if !textStack.isEmpty, top.element != elementName {
            // Mismatched stack (should not happen) — keep the text anyway.
            textStack[textStack.count - 1].text += top.text
        } else if !textStack.isEmpty {
            textStack[textStack.count - 1].text += top.text
        }
        let text = top.text.trimmingCharacters(in: .whitespacesAndNewlines)
        if inItem {
            switch elementName {
            case "title": if currentItem.title.isEmpty { currentItem.title = text }
            case "pubDate", "updated", "published":
                if currentItem.pubDate.isEmpty { currentItem.pubDate = text }
            case "itunes:duration": if currentItem.durationRaw == nil { currentItem.durationRaw = text }
            case "description": if currentItem.description.isEmpty { currentItem.description = text }
            case "content:encoded": if currentItem.contentEncoded.isEmpty { currentItem.contentEncoded = text }
            case "guid": if currentItem.guid.isEmpty { currentItem.guid = text }
            case "item", "entry":
                inItem = false
                if let episode = buildEpisode() { episodes.append(episode) }
            default: break
            }
        } else if inChannel {
            switch elementName {
            case "title": if showTitle.isEmpty { showTitle = text }
            case "itunes:author", "author": if showAuthor.isEmpty { showAuthor = text }
            case "description", "subtitle": if showDescription.isEmpty { showDescription = text }
            case "itunes:type": if text.lowercased() == "serial" { showSerial = true }
            case "channel": inChannel = false
            default: break
            }
        } else if elementName == "title", showTitle.isEmpty {
            showTitle = text
        }
    }

    private func buildEpisode() -> PodcastEpisode? {
        guard let url = currentItem.enclosureURL, !url.isEmpty else { return nil }
        let notes = currentItem.contentEncoded.isEmpty
            ? currentItem.description
            : currentItem.contentEncoded
        let duration = parseItunesDuration(currentItem.durationRaw)
        let published: Double? = {
            guard !currentItem.pubDate.isEmpty else { return nil }
            let formatter = DateFormatter()
            formatter.locale = Locale(identifier: "en_US_POSIX")
            for format in ["EEE, dd MMM yyyy HH:mm:ss zzz", "EEE, dd MMM yyyy HH:mm:ss Z", "yyyy-MM-dd'T'HH:mm:ssZ", "yyyy-MM-dd'T'HH:mm:ss.SSSZ"] {
                formatter.dateFormat = format
                if let date = formatter.date(from: currentItem.pubDate) {
                    return date.timeIntervalSince1970
                }
            }
            return ISO8601DateFormatter().date(from: currentItem.pubDate)?.timeIntervalSince1970
        }()
        return PodcastEpisode(
            id: podcastEpisodeId(for: url),
            showId: feedURL,
            showTitle: showTitle,
            title: currentItem.title.isEmpty ? "Untitled episode" : currentItem.title,
            description: notes.isEmpty ? nil : stripHTML(notes),
            publishedAt: published,
            durationSecs: duration.flatMap { $0 > 0 ? $0 : nil },
            enclosureURL: url,
            isVideo: currentItem.enclosureIsVideo,
            thumbnail: currentItem.image ?? showThumbnail,
            guid: currentItem.guid.isEmpty ? nil : currentItem.guid,
            chaptersURL: currentItem.chaptersURL,
            youtubeVideoId: nil,
        )
    }

    var isFeed: Bool { sawChannel || sawFeed }
}

/// Parse feed bytes into the show and its playable episodes.
func parsePodcastFeed(feedURL: String, data: Data) -> (show: PodcastShow, episodes: [PodcastEpisode])? {
    let delegate = RSSFeedParserDelegate(feedURL: feedURL)
    let parser = XMLParser(data: data)
    parser.delegate = delegate
    parser.shouldProcessNamespaces = false
    guard parser.parse(), delegate.isFeed else { return nil }
    let show = PodcastShow(
        title: delegate.showTitle.isEmpty ? feedURL : delegate.showTitle,
        author: delegate.showAuthor,
        description: delegate.showDescription.isEmpty ? nil : stripHTML(delegate.showDescription),
        thumbnail: delegate.showThumbnail,
        feedURL: feedURL,
        itunesId: nil,
        episodeCount: nil,
        serial: delegate.showSerial
    )
    return (show, delegate.episodes)
}

// MARK: - Feed fetching

let podcastUserAgent = "Carmen/1.0 (podcast player)"
let maxFeedBytes = 40 * 1024 * 1024

/// GET a feed, conditionally when validators are given (nil = 304).
func fetchPodcastFeed(
    url: String,
    etag: String? = nil,
    lastModified: String? = nil
) async throws -> (show: PodcastShow, episodes: [PodcastEpisode], etag: String?, lastModified: String?)? {
    guard let feedURL = URL(string: url) else { throw PodcastFeedError.notAFeed }
    var request = URLRequest(url: feedURL)
    request.setValue(podcastUserAgent, forHTTPHeaderField: "User-Agent")
    request.setValue(
        "application/rss+xml, application/atom+xml, application/xml;q=0.9, */*;q=0.8",
        forHTTPHeaderField: "Accept"
    )
    if let etag { request.setValue(etag, forHTTPHeaderField: "If-None-Match") }
    if let lastModified { request.setValue(lastModified, forHTTPHeaderField: "If-Modified-Since") }
    request.timeoutInterval = 30
    let (data, response) = try await URLSession.shared.data(for: request)
    guard let http = response as? HTTPURLResponse else { throw PodcastFeedError.notAFeed }
    if http.statusCode == 304 { return nil }
    guard (200..<300).contains(http.statusCode) else {
        throw PodcastFeedError.httpStatus(http.statusCode)
    }
    guard data.count <= maxFeedBytes else { throw PodcastFeedError.tooLarge }
    guard let parsed = parsePodcastFeed(feedURL: url, data: data) else {
        throw PodcastFeedError.notAFeed
    }
    return (
        parsed.show,
        parsed.episodes,
        http.value(forHTTPHeaderField: "etag"),
        http.value(forHTTPHeaderField: "last-modified")
    )
}

// MARK: - iTunes Search (keyless Apple Podcasts directory)

func searchPodcastShows(term: String, limit: Int = 25) async throws -> [PodcastShow] {
    let query = term.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !query.isEmpty else { return [] }
    var components = URLComponents(string: "https://itunes.apple.com/search")!
    components.queryItems = [
        URLQueryItem(name: "media", value: "podcast"),
        URLQueryItem(name: "entity", value: "podcast"),
        URLQueryItem(name: "term", value: query),
        URLQueryItem(name: "limit", value: String(limit)),
    ]
    let (data, response) = try await URLSession.shared.data(from: components.url!)
    guard (response as? HTTPURLResponse)?.statusCode == 200 else {
        throw PodcastFeedError.httpStatus((response as? HTTPURLResponse)?.statusCode ?? 0)
    }
    let json = try JSONSerialization.jsonObject(with: data) as? [String: Any]
    let results = json?["results"] as? [[String: Any]] ?? []
    var seen = Set<String>()
    var shows: [PodcastShow] = []
    for result in results {
        guard let feedURL = result["feedUrl"] as? String,
            let title = result["collectionName"] as? String,
            seen.insert(feedURL).inserted
        else { continue }
        shows.append(
            PodcastShow(
                title: title,
            author: result["artistName"] as? String ?? "",
            description: nil,
            thumbnail: result["artworkUrl600"] as? String ?? result["artworkUrl100"] as? String,
            feedURL: feedURL,
            itunesId: result["collectionId"] as? Int,
            episodeCount: result["trackCount"] as? Int,
            serial: false
        ))
    }
    return shows
}

func searchPodcastEpisodes(term: String, limit: Int = 25) async throws -> [PodcastEpisode] {
    let query = term.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !query.isEmpty else { return [] }
    var components = URLComponents(string: "https://itunes.apple.com/search")!
    components.queryItems = [
        URLQueryItem(name: "media", value: "podcast"),
        URLQueryItem(name: "entity", value: "podcastEpisode"),
        URLQueryItem(name: "term", value: query),
        URLQueryItem(name: "limit", value: String(limit)),
    ]
    let (data, response) = try await URLSession.shared.data(from: components.url!)
    guard (response as? HTTPURLResponse)?.statusCode == 200 else {
        throw PodcastFeedError.httpStatus((response as? HTTPURLResponse)?.statusCode ?? 0)
    }
    let json = try JSONSerialization.jsonObject(with: data) as? [String: Any]
    let results = json?["results"] as? [[String: Any]] ?? []
    var seen = Set<String>()
    var episodes: [PodcastEpisode] = []
    for result in results {
        guard result["wrapperType"] as? String == "podcastEpisode",
            let url = result["episodeUrl"] as? String,
            let title = result["trackName"] as? String
        else { continue }
        let episode = PodcastEpisode(
            id: podcastEpisodeId(for: url),
            showId: result["feedUrl"] as? String ?? "",
            showTitle: result["collectionName"] as? String ?? "",
            title: title,
            description: result["description"] as? String,
            publishedAt: (result["releaseDate"] as? String).flatMap {
                ISO8601DateFormatter().date(from: $0)?.timeIntervalSince1970
            },
            durationSecs: (result["trackTimeMillis"] as? Double).map { $0 / 1000 },
            enclosureURL: url,
            isVideo: result["episodeContentType"] as? String == "video",
            thumbnail: result["artworkUrl600"] as? String ?? result["artworkUrl160"] as? String,
            guid: result["episodeGuid"] as? String,
            chaptersURL: nil,
            youtubeVideoId: nil
        )
        if seen.insert(episode.id).inserted { episodes.append(episode) }
    }
    return episodes
}

// MARK: - OPML

struct OpmlEntry: Hashable, Sendable {
    var title: String
    var feedURL: String
}

func exportPodcastOpml(follows: [PodcastFollow]) -> String {
    var outlines = follows
        .filter { $0.feedURL.hasPrefix("http") }
        .map { follow in
            let title = escapeXML(follow.title)
            return "    <outline text=\"\(title)\" title=\"\(title)\" type=\"rss\" xmlUrl=\"\(escapeXML(follow.feedURL))\" />"
        }
    if outlines.isEmpty { outlines.append("    <outline text=\"No subscriptions\" />") }
    return [
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
        "<opml version=\"2.0\">",
        "  <head>",
        "    <title>Carmen podcast subscriptions</title>",
        "  </head>",
        "  <body>",
    ] + outlines + ["  </body>", "</opml>", ""]
        .joined(separator: "\n")
}

private func escapeXML(_ value: String) -> String {
    value
        .replacingOccurrences(of: "&", with: "&amp;")
        .replacingOccurrences(of: "<", with: "&lt;")
        .replacingOccurrences(of: ">", with: "&gt;")
        .replacingOccurrences(of: "\"", with: "&quot;")
}

private func unescapeXML(_ value: String) -> String {
    value
        .replacingOccurrences(of: "&lt;", with: "<")
        .replacingOccurrences(of: "&gt;", with: ">")
        .replacingOccurrences(of: "&quot;", with: "\"")
        .replacingOccurrences(of: "&apos;", with: "'")
        .replacingOccurrences(of: "&amp;", with: "&")
}

private final class OpmlParserDelegate: NSObject, XMLParserDelegate {
    private(set) var entries: [OpmlEntry] = []
    private(set) var failed = false

    func parser(
        _ parser: XMLParser,
        didStartElement elementName: String,
        namespaceURI: String?,
        qualifiedName qName: String?,
        attributes attributeDict: [String: String] = [:]
    ) {
        guard elementName == "outline", let url = attributeDict["xmlUrl"] else { return }
        let title = attributeDict["title"] ?? attributeDict["text"] ?? ""
        entries.append(OpmlEntry(title: title, feedURL: url))
    }

    func parser(_ parser: XMLParser, parseErrorOccurred parseError: Error) {
        failed = true
    }
}

/// Every feed in an OPML file, nested folders included, deduplicated.
/// Falls back to a plain attribute scan when the file isn't strict OPML.
func importPodcastOpml(_ xml: String) -> [OpmlEntry] {
    var out: [OpmlEntry] = []
    if let data = xml.data(using: .utf8) {
        let delegate = OpmlParserDelegate()
        let parser = XMLParser(data: data)
        parser.delegate = delegate
        if parser.parse(), !delegate.failed {
            out = delegate.entries
        }
    }
    if out.isEmpty {
        // Attribute scan for slightly broken exports.
        let tagPattern = try? NSRegularExpression(pattern: "<outline\\b[^>]*>", options: [.caseInsensitive])
        let attrPattern = try? NSRegularExpression(
            pattern: #"\b(xmlUrl|text|title)\s*=\s*"([^"]*)""#,
            options: [.caseInsensitive]
        )
        let range = NSRange(xml.startIndex..., in: xml)
        for tag in tagPattern?.matches(in: xml, range: range) ?? [] {
            guard let tagRange = Range(tag.range, in: xml) else { continue }
            let tagText = String(xml[tagRange])
            var url: String?
            var text = ""
            let tagNSRange = NSRange(tagText.startIndex..., in: tagText)
            for attr in attrPattern?.matches(in: tagText, range: tagNSRange) ?? [] {
                guard let keyRange = Range(attr.range(at: 1), in: tagText),
                    let valueRange = Range(attr.range(at: 2), in: tagText)
                else { continue }
                let value = unescapeXML(String(tagText[valueRange]))
                if tagText[keyRange].lowercased() == "xmlurl" {
                    url = value
                } else if text.isEmpty {
                    text = value
                }
            }
            if let url { out.append(OpmlEntry(title: text, feedURL: url)) }
        }
    }
    var seen = Set<String>()
    return out.filter { $0.feedURL.hasPrefix("http") && seen.insert($0.feedURL).inserted }
}

// MARK: - Chapters

func formatChapterLength(_ secs: Double) -> String {
    let mins = max(1, Int((max(0, secs) / 60).rounded()))
    let h = mins / 60
    let m = mins % 60
    if h == 0 { return "\(m)min" }
    if m == 0 { return "\(h)hr" }
    return "\(h)hr \(m)min"
}

func cleanPodcastChapters(_ list: [PodcastChapter], durationSecs: Double?) -> [PodcastChapter] {
    let duration = durationSecs.flatMap { $0 > 0 ? $0 : nil }
    var cleaned = list
        .map { chapter -> PodcastChapter in
            var copy = chapter
            copy.title = chapter.title.split(separator: " ").joined(separator: " ")
            return copy
        }
        .filter { chapter in
            chapter.startSecs.isFinite && chapter.startSecs >= 0 && !chapter.title.isEmpty
                && !(duration.map { chapter.startSecs >= $0 - 1 } ?? false)
        }
        .sorted { $0.startSecs < $1.startSecs }
    cleaned = cleaned.enumerated().filter { index, chapter in
        index == 0 || chapter.startSecs - cleaned[index - 1].startSecs >= 1
    }.map(\.element)
    guard cleaned.count >= 2 else { return [] }
    let starts = cleaned.map(\.startSecs)
    for i in cleaned.indices {
        cleaned[i].endSecs = starts.indices.contains(i + 1) ? starts[i + 1] : duration
        cleaned[i].startLabel = formatPodcastDuration(cleaned[i].startSecs)
        cleaned[i].durationLabel = cleaned[i].endSecs.map { formatChapterLength($0 - cleaned[i].startSecs) } ?? ""
    }
    return cleaned
}

func parseJsonChapters(_ data: Data) -> [PodcastChapter] {
    guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
        let raw = json["chapters"] as? [[String: Any]]
    else { return [] }
    return raw.compactMap { entry in
        guard entry["toc"] as? Bool != false,
            let start = entry["startTime"] as? Double,
            let title = entry["title"] as? String, !title.trimmingCharacters(in: .whitespaces).isEmpty
        else { return nil }
        return PodcastChapter(
            startSecs: start,
            endSecs: nil,
            title: title,
            startLabel: "",
            durationLabel: "",
            img: entry["img"] as? String,
            url: entry["url"] as? String
        )
    }
}

func parseDescriptionChapters(_ notes: String?) -> [PodcastChapter] {
    guard let notes else { return [] }
    let pattern = #"^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\s*[-–—.)\s]*\s*(.+?)\s*$"#
    guard let regex = try? NSRegularExpression(pattern: pattern) else { return [] }
    var out: [PodcastChapter] = []
    for line in notes.components(separatedBy: .newlines) {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        let range = NSRange(trimmed.startIndex..., in: trimmed)
        guard let match = regex.firstMatch(in: trimmed, range: range) else { continue }
        func group(_ i: Int) -> String? {
            guard let r = Range(match.range(at: i), in: trimmed) else { return nil }
            return String(trimmed[r])
        }
        let hours = group(1).flatMap(Double.init) ?? 0
        guard let minutes = group(2).flatMap(Double.init),
            let seconds = group(3).flatMap(Double.init),
            let title = group(4)?.trimmingCharacters(in: .whitespaces), !title.isEmpty,
            title.count <= 120
        else { continue }
        out.append(
            PodcastChapter(
                startSecs: hours * 3600 + minutes * 60 + seconds,
            endSecs: nil,
            title: title,
            startLabel: "",
            durationLabel: "",
            img: nil,
            url: nil
        ))
    }
    return out
}

func fetchJsonChapters(url: String) async -> [PodcastChapter] {
    guard let remote = URL(string: url),
        let (data, response) = try? await URLSession.shared.data(from: remote),
        (response as? HTTPURLResponse)?.statusCode == 200
    else { return [] }
    return parseJsonChapters(data)
}

func chapter(at position: Double, in chapters: [PodcastChapter]) -> PodcastChapter? {
    var current: PodcastChapter?
    for chapter in chapters {
        if position >= chapter.startSecs { current = chapter } else { break }
    }
    return current
}

// MARK: - SponsorBlock

/// SponsorBlock for YouTube-backed episodes — the privacy-preserving
/// lookup (only the first 4 hex chars of sha256(videoId) leave the
/// device). Same scope limit as the web client: the database is keyed
/// by YouTube video id, and RSS episodes have none, so for them this
/// is dormant — shipped, tested by the same mapping rules, off by
/// default (`SettingsStore.podcastSponsorBlock`).
enum SponsorBlock {
    static let apiBase = "https://sponsor.ajay.app/api/skipSegments"
    static let defaultCategories = ["sponsor", "selfpromo", "interaction"]
    static let minSegmentSecs = 1.0

    static func hashPrefix(videoId: String) -> String {
        let digest = SHA256.hash(data: Data(videoId.utf8))
        return digest.prefix(2).map { String(format: "%02x", $0) }.joined()
    }

    static func parseSegments(_ payload: [[String: Any]], videoId: String, categories: [String]) -> [SponsorBlockSegment] {
        var out: [SponsorBlockSegment] = []
        for entry in payload {
            guard entry["videoID"] as? String == videoId,
                let segments = entry["segments"] as? [[String: Any]]
            else { continue }
            for segment in segments {
                guard segment["actionType"] as? String == "skip",
                    let category = segment["category"] as? String,
                    categories.contains(category),
                    let pair = segment["segment"] as? [Double], pair.count == 2
                else { continue }
                guard pair[1] - pair[0] >= minSegmentSecs else { continue }
                out.append(SponsorBlockSegment(start: pair[0], end: pair[1], category: category))
            }
        }
        return out.sorted { $0.start < $1.start }
    }

    static func skipAt(segments: [SponsorBlockSegment], skipped: [Bool], position: Double) -> Int? {
        for (index, segment) in segments.enumerated() {
            if skipped.indices.contains(index), skipped[index] { continue }
            if position >= segment.start && position < segment.end - 0.5 { return index }
        }
        return nil
    }

    /// Empty list on any error — SponsorBlock never blocks playback.
    static func fetchSegments(videoId: String, categories: [String] = defaultCategories) async -> [SponsorBlockSegment] {
        let allCategories = ["sponsor", "selfpromo", "interaction", "intro", "outro", "preview", "music_offtopic", "filler", "chapter"]
        var components = URLComponents(string: "\(apiBase)/\(hashPrefix(videoId: videoId))")!
        components.queryItems = [
            URLQueryItem(name: "categories", value: (try? String(data: JSONSerialization.data(withJSONObject: allCategories), encoding: .utf8)) ?? "[]"),
            URLQueryItem(name: "actionTypes", value: "[\"skip\",\"mute\",\"chapter\"]"),
        ]
        guard let url = components.url,
            let (data, response) = try? await URLSession.shared.data(from: url),
            (response as? HTTPURLResponse)?.statusCode == 200,
            let payload = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]]
        else { return [] }
        return parseSegments(payload, videoId: videoId, categories: categories)
    }
}

// MARK: - Store

/// Follows, resume positions, the id→enclosure map and the cached
/// episode lists — one JSON file under Documents, read at launch.
@MainActor
@Observable
final class PodcastStore {
    static let shared = PodcastStore()

    private(set) var follows: [PodcastFollow] = []
    private(set) var progress: [String: EpisodeProgress] = [:]
    private(set) var episodesById: [String: PodcastEpisode] = [:]

    private struct PersistedState: Codable {
        var follows: [PodcastFollow]
        var progress: [String: EpisodeProgress]
        var urlMap: [String: String]
        var episodes: [PodcastEpisode]
    }

    private var urlMap: [String: String] = [:]
    private var cachedEpisodes: [String: [PodcastEpisode]] = [:]

    private var fileURL: URL {
        FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("podcasts/store.json")
    }

    private init() {
        load()
    }

    // MARK: Queries

    func isEpisode(videoId: String) -> Bool { isPodcastVideoId(videoId) }

    func enclosureURL(for videoId: String) -> URL? {
        guard let raw = urlMap[videoId] else { return nil }
        return URL(string: raw)
    }

    func episode(for videoId: String) -> PodcastEpisode? {
        episodesById[videoId]
    }

    func isVideoEpisode(videoId: String) -> Bool {
        episodesById[videoId]?.isVideo ?? false
    }

    /// Register episodes whose ids the Player must resolve (audiobook
    /// chapters): their enclosure URLs land in the id→URL map, exactly
    /// like a fetched feed's episodes. The show id is their cache key.
    func rememberEpisodes(_ episodes: [PodcastEpisode]) {
        guard let showId = episodes.first?.showId else { return }
        remember(episodes, feedURL: showId)
    }

    func isFollowed(feedURL: String) -> Bool {
        follows.contains { $0.feedURL == feedURL }
    }

    func position(for episodeId: String) -> Double {
        let saved = progress[episodeId]
        guard let saved, !saved.played,
            saved.positionSecs > 10,
            !isEpisodeFinished(positionSecs: saved.positionSecs, durationSecs: saved.durationSecs)
        else { return 0 }
        return saved.positionSecs
    }

    func cachedEpisodes(for feedURL: String) -> [PodcastEpisode] {
        cachedEpisodes[feedURL] ?? []
    }

    // MARK: Mutations

    func follow(_ show: PodcastShow) {
        guard !isFollowed(feedURL: show.feedURL) else { return }
        follows.append(
            PodcastFollow(
                feedURL: show.feedURL,
            title: show.title,
            author: show.author,
            thumbnail: show.thumbnail,
            followedAt: Date(),
            etag: nil,
            lastModified: nil
        ))
        persist()
    }

    func unfollow(feedURL: String) {
        follows.removeAll { $0.feedURL == feedURL }
        cachedEpisodes.removeValue(forKey: feedURL)
        persist()
    }

    func saveProgress(episodeId: String, position: Double, duration: Double?) {
        if isEpisodeFinished(positionSecs: position, durationSecs: duration) {
            progress.removeValue(forKey: episodeId)
        } else if position > 0 {
            progress[episodeId] = EpisodeProgress(
                episodeId: episodeId,
                positionSecs: position,
                durationSecs: duration,
                played: false,
                updatedAt: Date()
            )
        }
        persist()
    }

    func markPlayed(episodeId: String) {
        progress.removeValue(forKey: episodeId)
        persist()
    }

    // MARK: Network

    /// Refresh every followed feed (conditional GET) and return the merged
    /// new-episodes list, newest first. A 304 keeps the cached episodes.
    func refreshFollowed() async -> [PodcastEpisode] {
        var all: [PodcastEpisode] = []
        for follow in follows {
            do {
                if let fetched = try await fetchPodcastFeed(
                    url: follow.feedURL, etag: follow.etag, lastModified: follow.lastModified
                ) {
                    remember(fetched.episodes, feedURL: follow.feedURL)
                    updateValidators(feedURL: follow.feedURL, etag: fetched.etag, lastModified: fetched.lastModified)
                    all.append(contentsOf: fetched.episodes)
                } else if let cached = cachedEpisodes[follow.feedURL] {
                    all.append(contentsOf: cached)
                }
            } catch {
                if let cached = cachedEpisodes[follow.feedURL] {
                    all.append(contentsOf: cached)
                }
                DebugLog.log("podcasts", "refresh failed \(follow.feedURL): \(error.localizedDescription)")
            }
        }
        all.sort { ($0.publishedAt ?? 0) > ($1.publishedAt ?? 0) }
        return all
    }

    func fetchShow(feedURL: String) async throws -> (show: PodcastShow, episodes: [PodcastEpisode]) {
        guard let fetched = try await fetchPodcastFeed(url: feedURL) else {
            throw PodcastFeedError.notAFeed
        }
        remember(fetched.episodes, feedURL: feedURL)
        return (fetched.show, fetched.episodes)
    }

    func chapters(for episode: PodcastEpisode) async -> [PodcastChapter] {
        var list: [PodcastChapter] = []
        if let url = episode.chaptersURL {
            list = await fetchJsonChapters(url: url)
        }
        if list.isEmpty {
            list = parseDescriptionChapters(episode.description)
        }
        return cleanPodcastChapters(list, durationSecs: episode.durationSecs)
    }

    // MARK: Internals

    private func remember(_ episodes: [PodcastEpisode], feedURL: String) {
        cachedEpisodes[feedURL] = episodes
        for episode in episodes {
            episodesById[episode.id] = episode
            urlMap[episode.id] = episode.enclosureURL
        }
        persist()
    }

    private func updateValidators(feedURL: String, etag: String?, lastModified: String?) {
        guard let index = follows.firstIndex(where: { $0.feedURL == feedURL }) else { return }
        follows[index].etag = etag
        follows[index].lastModified = lastModified
        persist()
    }

    private func persist() {
        let state = PersistedState(
            follows: follows,
            progress: progress,
            urlMap: urlMap,
            episodes: Array(episodesById.values)
        )
        guard let data = try? JSONEncoder().encode(state) else { return }
        let url = fileURL
        try? FileManager.default.createDirectory(
            at: url.deletingLastPathComponent(), withIntermediateDirectories: true
        )
        try? data.write(to: url, options: .atomic)
    }

    private func load() {
        guard let data = try? Data(contentsOf: fileURL),
            let state = try? JSONDecoder().decode(PersistedState.self, from: data)
        else { return }
        follows = state.follows
        progress = state.progress
        urlMap = state.urlMap
        for episode in state.episodes {
            episodesById[episode.id] = episode
        }
        var byFeed: [String: [PodcastEpisode]] = [:]
        for episode in state.episodes {
            byFeed[episode.showId, default: []].append(episode)
        }
        cachedEpisodes = byFeed
    }
}
