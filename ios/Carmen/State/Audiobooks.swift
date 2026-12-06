//
//  Audiobooks.swift
//  Carmen — free public-domain audiobooks (Phase 4, Spotless audiobooks,
//  ported).
//
//  The approach is Spotless's — LibriVox / Internet Archive, IA
//  advancedsearch for discovery, IA metadata for the chapter files,
//  LibriVox's API for narrator/genres — the code here is Carmen's own
//  (Foundation URLSession / JSONSerialization, no Rust).
//
//  A chapter is a `PodcastEpisode` with show id `abook:<identifier>`
//  and id `ABOOK:` + the first 16 hex chars of sha256(chapter file
//  URL) — the iOS podcast id scheme, so the Player resolves it
//  straight to the archive.org file (no InnerTube, no relay), the
//  5-second progress saver keeps its resume position, and
//  `DownloadsStore.downloadEpisode` saves it offline. The `ABOOK:`
//  prefix (vs the podcast `PODURL:`) is what makes the badge read
//  "Audiobook" instead of "Podcast" (see `Player.PlaybackSource`).
//

import CryptoKit
import Foundation

// MARK: - Models

struct Audiobook: Codable, Hashable, Identifiable, Sendable {
    /// Internet Archive identifier — the book's stable id.
    var id: String
    var title: String
    var author: String
    var narrator: String?
    var description: String?
    var thumbnail: String?
    /// Total runtime in seconds, when the catalog gives one.
    var durationSecs: Double?
    var chapterCount: Int?
    var language: String?
    var genres: [String]
    /// LibriVox project id, when the Archive item names one.
    var librivoxId: String?
    var librivoxURL: String?
    var saved: Bool = false
}

struct AudiobookPage: Codable, Hashable, Sendable {
    var book: Audiobook
    var chapters: [PodcastEpisode]
    var librivoxURL: String?
}

/// One saved book, as stored (the snapshot is refreshed on page fetch).
struct AudiobookSaved: Codable, Hashable, Sendable {
    var id: String
    var title: String
    var author: String
    var thumbnail: String?
    var savedAt: Date
}

/// `ABOOK:` + first 16 hex chars of sha256(chapter file URL).
func audiobookChapterId(for fileURL: String) -> String {
    let digest = SHA256.hash(data: Data(fileURL.utf8))
    let hex = digest.prefix(8).map { String(format: "%02x", $0) }.joined()
    return "ABOOK:\(hex)"
}

func isAudiobookVideoId(_ videoId: String) -> Bool {
    videoId.hasPrefix("ABOOK:")
}

/// The book's show id for its chapters (`abook:<identifier>`).
func audiobookShowId(_ bookId: String) -> String {
    "abook:\(bookId)"
}

// MARK: - Genres & languages

/// Genre shelves and tiles: (IA subject, label, tile colour).
let audiobookGenres: [(subject: String, label: String, color: String)] = [
    ("mystery", "Mystery", "#be123c"),
    ("romance", "Romance", "#15803d"),
    ("adventure", "Adventure", "#9d2bb0"),
    ("science fiction", "Science fiction", "#0e6ba8"),
    ("fantasy", "Fantasy", "#a16207"),
    ("horror", "Horror", "#3f7d20"),
    ("children", "Kids", "#b0279f"),
    ("humor", "Comedy", "#d6246e"),
    ("history", "History", "#0b7a75"),
    ("biography", "Biography", "#6a2fd8"),
    ("philosophy", "Philosophy", "#1f4fa8"),
    ("poetry", "Poetry", "#c2410c"),
]

/// Browse languages: (IA language value, label). Arabic included — Rayyan reads Arabic.
let audiobookLanguages: [(code: String, label: String)] = [
    ("eng", "English"),
    ("ara", "العربية"),
    ("fre", "French"),
    ("ger", "German"),
    ("spa", "Spanish"),
    ("ita", "Italian"),
    ("dut", "Dutch"),
    ("lat", "Latin"),
]

func audiobookGenreLabel(_ subject: String) -> String? {
    audiobookGenres.first { $0.subject.lowercased() == subject.lowercased() }?.label
}

/// Card art: the Archive's item tile (LibriVox uploads the cover as the tile).
func audiobookTileURL(_ id: String) -> String {
    "https://archive.org/services/img/\(id)"
}

// MARK: - Parsing (pure, fixture-shaped like the web port)

/// Lucene-safe user text: letters, digits and spaces only (quotes and operators can't break out).
func audiobookCleanQuery(_ query: String) -> String {
    let cleaned = query.map { $0.isLetter || $0.isNumber || $0 == "'" ? $0 : " " }
    return String(cleaned).split(separator: " ", omittingEmptySubsequences: true).joined(separator: " ")
}

/// `"13:06:44"` / `"18:52"` / `"1132.5"` → seconds.
func audiobookParseLength(_ text: String) -> Double? {
    let t = text.trimmingCharacters(in: .whitespaces)
    if t.contains(":") {
        let parts = t.split(separator: ":").compactMap { Double($0) }
        guard parts.count == t.split(separator: ":").count, !parts.isEmpty else { return nil }
        var total = 0.0
        for part in parts { total = total * 60 + part }
        return total > 0 ? total : nil
    }
    guard let num = Double(t), num > 0 else { return nil }
    return num.rounded()
}

func audiobookGenresOf(_ subjects: [String]) -> [String] {
    audiobookGenres
        .filter { genre in subjects.contains { $0.trimmingCharacters(in: .whitespaces).lowercased() == genre.subject } }
        .map { $0.label }
        .prefix(3)
        .map { $0 }
}

func audiobookLanguageName(_ code: String) -> String {
    switch code.lowercased() {
    case "eng", "en", "english": return "English"
    case "ara", "ar", "arabic": return "العربية"
    case "ger", "deu", "de", "german": return "German"
    case "fre", "fra", "fr", "french": return "French"
    case "spa", "es", "spanish": return "Spanish"
    case "ita", "it", "italian": return "Italian"
    case "dut", "nld", "nl", "dutch": return "Dutch"
    case "lat", "la", "latin": return "Latin"
    default: return code
    }
}

/// `"Pride and Prejudice (version 3)"` → `"pride and prejudice"`: one card per book on a shelf.
func audiobookTitleKey(_ title: String) -> String {
    var t = title.lowercased()
    if let at = t.range(of: " (version") { t = String(t[..<at.lowerBound]) }
    if let at = t.range(of: ", by ") { t = String(t[..<at.lowerBound]) }
    let kept = t.filter { $0.isLetter || $0.isNumber || $0.isWhitespace }
    return kept.split(separator: " ", omittingEmptySubsequences: true).joined(separator: " ")
}

/// Keep the most downloaded recording of each title (the list arrives most downloaded first).
func audiobookDedupe(_ books: [Audiobook]) -> [Audiobook] {
    var seen = Set<String>()
    return books.filter { book in
        seen.insert("\(audiobookTitleKey(book.title))|\(book.author.lowercased())").inserted
    }
}

private func jsonString(_ dict: [String: Any], _ key: String) -> String? {
    if let value = dict[key] as? String {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
    if let values = dict[key] as? [String] {
        return values.first(where: { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty })?
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
    if let num = dict[key] as? NSNumber { return num.stringValue }
    return nil
}

private func jsonStringList(_ dict: [String: Any], _ key: String) -> [String] {
    if let value = dict[key] as? String {
        return value.split(separator: ";").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    }
    if let values = dict[key] as? [String] { return values }
    return []
}

/// LibriVox boilerplate the Archive puts around the summary.
private func audiobookStripBoilerplate(_ text: String) -> String {
    let drop = { (paragraph: String) -> Bool in
        let lower = paragraph.lowercased()
        return lower.contains("librivox recording of")
            || lower.contains("for more information on our readers")
            || lower.contains("for more free audiobooks")
            || lower.contains("download m4b")
            || lower.hasPrefix("http")
    }
    return text
        .components(separatedBy: .newlines)
        .map { $0.trimmingCharacters(in: .whitespaces) }
        .filter { !$0.isEmpty && !drop($0) }
        .joined(separator: "\n")
}

/// `<em>Pride and Prejudice</em> is…<br />(Summary from Wikipedia)` → plain text.
func audiobookPlain(_ html: String) -> String {
    let withBreaks = html
        .replacingOccurrences(of: "<br />", with: "\n")
        .replacingOccurrences(of: "<br/>", with: "\n")
        .replacingOccurrences(of: "<br>", with: "\n")
        .replacingOccurrences(of: "</div>", with: "\n")
        .replacingOccurrences(of: "</p>", with: "\n")
    return withBreaks
        .components(separatedBy: .newlines)
        .map { line in
            var out = ""
            var inTag = false
            for ch in line {
                if ch == "<" {
                    inTag = true
                    continue
                }
                if ch == ">" {
                    inTag = false
                    continue
                }
                if !inTag { out.append(ch) }
            }
            return out.trimmingCharacters(in: .whitespaces)
        }
        .joined(separator: "\n")
}

/// advancedsearch docs → books (card fields only).
func audiobookParseSearch(_ payload: [String: Any]) -> [Audiobook] {
    guard let docs = (payload["response"] as? [String: Any])?["docs"] as? [[String: Any]] else { return [] }
    return docs.compactMap { doc in
        guard let id = jsonString(doc, "identifier"), let title = jsonString(doc, "title") else { return nil }
        return Audiobook(
            id: id,
            title: title,
            author: jsonString(doc, "creator") ?? "",
            narrator: nil,
            description: nil,
            thumbnail: audiobookTileURL(id),
            durationSecs: jsonString(doc, "runtime").flatMap(audiobookParseLength),
            chapterCount: nil,
            language: jsonString(doc, "language").map(audiobookLanguageName),
            genres: audiobookGenresOf(jsonStringList(doc, "subject")),
            librivoxId: nil,
            librivoxURL: nil
        )
    }
}

private func audiobookFileFormat(_ file: [String: Any]) -> String {
    file["format"] as? String ?? ""
}

/// The chapter files: one MP3 derivative per chapter, in reading order.
private func audiobookChapterFiles(_ files: [[String: Any]]) -> [[String: Any]] {
    let pick = ["64Kbps MP3", "VBR MP3", "128Kbps MP3"]
        .first { want in files.contains { audiobookFileFormat($0) == want } } ?? "64Kbps MP3"
    var out = files.filter { audiobookFileFormat($0) == pick }
    func track(_ file: [String: Any]) -> UInt32? {
        let direct = jsonString(file, "track")
        let fromOriginal: String? = {
            guard let original = jsonString(file, "original") else { return nil }
            return files.first { jsonString($0, "name") == original }.flatMap { jsonString($0, "track") }
        }()
        guard let value = direct ?? fromOriginal else { return nil }
        return UInt32(value.split(separator: "/").first?.trimmingCharacters(in: .whitespaces) ?? "")
    }
    out.sort {
        let ta = track($0) ?? UInt32.max
        let tb = track($1) ?? UInt32.max
        if ta != tb { return ta < tb }
        return (jsonString($0, "name") ?? "") < (jsonString($1, "name") ?? "")
    }
    return out
}

/// The cover image: the uploaded JPEG (not its thumb), else the item tile.
private func audiobookCover(_ id: String, _ files: [[String: Any]]) -> String {
    for file in files where jsonString(file, "format") == "JPEG" {
        if let name = jsonString(file, "name"), !name.hasPrefix("__") {
            return "https://archive.org/download/\(id)/\(name.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? name)"
        }
    }
    return audiobookTileURL(id)
}

// `archive.org/metadata/<id>` → the book page (no narrator yet;
// `audiobookApplyLibrivox` adds it). Also returns the LibriVox
// project id (`call_number`) for that lookup. Nil when the item has
// no chapters.
func audiobookParseMetadata(_ payload: [String: Any]) -> (page: AudiobookPage, librivoxId: String?)? {
    guard let meta = payload["metadata"] as? [String: Any],
        let id = jsonString(meta, "identifier")
    else { return nil }
    let files = (payload["files"] as? [[String: Any]]) ?? []
    let thumb = audiobookCover(id, files)
    let title = jsonString(meta, "title") ?? id
    let showId = audiobookShowId(id)
    var chapters: [PodcastEpisode] = []
    for (index, file) in audiobookChapterFiles(files).enumerated() {
        guard let name = jsonString(file, "name") else { continue }
        let encoded = name.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? name
        let url = "https://archive.org/download/\(id)/\(encoded)"
        chapters.append(PodcastEpisode(
            id: audiobookChapterId(for: url),
            showId: showId,
            showTitle: title,
            title: jsonString(file, "title") ?? "Chapter \(index + 1)",
            description: nil,
            publishedAt: nil,
            durationSecs: jsonString(file, "length").flatMap(audiobookParseLength),
            enclosureURL: url,
            isVideo: false,
            thumbnail: thumb,
            guid: nil,
            chaptersURL: nil,
            youtubeVideoId: nil
        ))
    }
    guard !chapters.isEmpty else { return nil }
    let total = chapters.compactMap(\.durationSecs).reduce(0, +)
    let description = jsonString(meta, "description").map { audiobookStripBoilerplate(audiobookPlain($0)) }
    let runtime = jsonString(meta, "runtime").flatMap(audiobookParseLength)
    let book = Audiobook(
        id: id,
        title: title,
        author: jsonString(meta, "creator") ?? "",
        narrator: nil,
        description: description.flatMap { $0.isEmpty ? nil : $0 },
        thumbnail: thumb,
        durationSecs: runtime ?? (total > 0 ? total : nil),
        chapterCount: chapters.count,
        language: jsonString(meta, "language").map(audiobookLanguageName),
        genres: audiobookGenresOf(jsonStringList(meta, "subject")),
        librivoxId: nil,
        librivoxURL: nil
    )
    let callNumber = jsonString(meta, "call_number")
    let librivoxId = callNumber.flatMap { $0.allSatisfy(\.isNumber) ? $0 : nil }
    return (AudiobookPage(book: book, chapters: chapters, librivoxURL: nil), librivoxId)
}

/// "Kristen McQuillin" for a solo reading, "A and B" for two, else "Various narrators".
func audiobookNarrator(_ readers: [String]) -> String? {
    var uniq: [String] = []
    for reader in readers where !uniq.contains(reader) { uniq.append(reader) }
    switch uniq.count {
    case 0: return nil
    case 1: return uniq[0]
    case 2: return "\(uniq[0]) and \(uniq[1])"
    default: return "Various narrators"
    }
}

/// Reader names drop LibriVox's "(1969-2023)" life dates.
private func audiobookReaderName(_ name: String) -> String {
    if let at = name.range(of: " ("), name.hasSuffix(")") {
        return String(name[..<at.lowerBound]).trimmingCharacters(in: .whitespaces)
    }
    return name.trimmingCharacters(in: .whitespaces)
}

/// Add LibriVox's narrator, genres and clean summary to a page built from the Archive.
func audiobookApplyLibrivox(_ page: inout AudiobookPage, _ payload: [String: Any]) {
    guard let book = (payload["books"] as? [[String: Any]])?.first else { return }
    var readers: [String] = []
    for section in (book["sections"] as? [[String: Any]]) ?? [] {
        for reader in (section["readers"] as? [[String: Any]]) ?? [] {
            if let display = jsonString(reader, "display_name") {
                readers.append(audiobookReaderName(display))
            }
        }
    }
    if let name = audiobookNarrator(readers) { page.book.narrator = name }
    let genres = ((book["genres"] as? [[String: Any]]) ?? [])
        .compactMap { jsonString($0, "name") }
        .prefix(3)
        .map { $0 }
    if !genres.isEmpty { page.book.genres = genres }
    if let description = jsonString(book, "description") {
        let clean = audiobookPlain(description).trimmingCharacters(in: .whitespacesAndNewlines)
        if !clean.isEmpty { page.book.description = clean }
    }
    if let url = jsonString(book, "url_librivox") {
        page.librivoxURL = url
        page.book.librivoxURL = url
    }
    if let id = jsonString(book, "id") { page.book.librivoxId = id }
}

// MARK: - URLs

private func audiobookSearchURL(query: String, rows: Int, page: Int) -> URL? {
    let base = "collection:librivoxaudio AND mediatype:audio AND NOT identifier:Librivox* AND (\(query))"
    var components = URLComponents(string: "https://archive.org/advancedsearch.php")!
    components.queryItems = [
        URLQueryItem(name: "q", value: base),
        URLQueryItem(name: "fl[]", value: "identifier"),
        URLQueryItem(name: "fl[]", value: "title"),
        URLQueryItem(name: "fl[]", value: "creator"),
        URLQueryItem(name: "fl[]", value: "runtime"),
        URLQueryItem(name: "fl[]", value: "language"),
        URLQueryItem(name: "fl[]", value: "subject"),
        URLQueryItem(name: "sort[]", value: "downloads desc"),
        URLQueryItem(name: "rows", value: String(rows)),
        URLQueryItem(name: "page", value: String(page)),
        URLQueryItem(name: "output", value: "json"),
    ]
    return components.url
}

/// Books whose title or author matches `query`. Nil when the query has no searchable text.
func audiobookQueryURL(_ query: String, rows: Int) -> URL? {
    let q = audiobookCleanQuery(query)
    guard !q.isEmpty else { return nil }
    return audiobookSearchURL(query: "title:(\(q)) OR creator:(\(q))", rows: rows, page: 1)
}

/// English books, most downloaded first; with a subject for a genre shelf, with a language code.
func audiobookPopularURL(subject: String?, rows: Int, page: Int, language: String? = nil) -> URL? {
    let lang = language.map { "language:(\($0))" } ?? "language:(eng OR english)"
    if let subject {
        return audiobookSearchURL(query: "\(lang) AND subject:\"\(audiobookCleanQuery(subject))\"", rows: rows, page: page)
    }
    return audiobookSearchURL(query: lang, rows: rows, page: page)
}

func audiobookMetadataURL(_ id: String) -> URL? {
    URL(string: "https://archive.org/metadata/\(id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id)")
}

func audiobookLibrivoxURL(_ librivoxId: String) -> URL? {
    URL(string: "https://librivox.org/api/feed/audiobooks?id=\(librivoxId)&extended=1&format=json")
}

// MARK: - Network

private func audiobookFetchJSON(url: URL, timeout: TimeInterval) async throws -> [String: Any] {
    var request = URLRequest(url: url)
    request.timeoutInterval = timeout
    request.setValue("Carmen/1.0", forHTTPHeaderField: "User-Agent")
    let (data, response) = try await URLSession.shared.data(for: request)
    guard (response as? HTTPURLResponse)?.statusCode == 200 else {
        throw PodcastFeedError.httpStatus((response as? HTTPURLResponse)?.statusCode ?? 0)
    }
    guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        throw PodcastFeedError.notAFeed
    }
    return json
}

/// Books whose title or author matches, most downloaded first (every recording of a title).
func searchAudiobooks(term: String) async throws -> [Audiobook] {
    guard let url = audiobookQueryURL(term, rows: 30) else { return [] }
    let payload = try await audiobookFetchJSON(url: url, timeout: 12)
    return audiobookParseSearch(payload)
}

/// A genre's books, one card per title, `page` from 1.
func fetchAudiobooksByGenre(_ genre: String, page: Int = 1, rows: Int = 60) async throws -> [Audiobook] {
    let subject = genre.trimmingCharacters(in: .whitespaces)
    let url = audiobookPopularURL(subject: subject.isEmpty || subject == "popular" ? nil : subject, rows: rows, page: max(1, page))
    guard let url else { return [] }
    let payload = try await audiobookFetchJSON(url: url, timeout: 12)
    return audiobookDedupe(audiobookParseSearch(payload))
}

/// Popular books (most downloaded), one card per title.
func fetchPopularAudiobooks(rows: Int = 16) async throws -> [Audiobook] {
    guard let url = audiobookPopularURL(subject: nil, rows: rows * 2, page: 1) else { return [] }
    let payload = try await audiobookFetchJSON(url: url, timeout: 12)
    return Array(audiobookDedupe(audiobookParseSearch(payload)).prefix(rows))
}

/// Books in a language (IA language code, e.g. `ara` for Arabic).
func fetchAudiobooksByLanguage(_ language: String, rows: Int = 30) async throws -> [Audiobook] {
    guard let url = audiobookPopularURL(subject: nil, rows: rows, page: 1, language: language) else { return [] }
    let payload = try await audiobookFetchJSON(url: url, timeout: 12)
    return audiobookDedupe(audiobookParseSearch(payload))
}

// The book page: IA metadata → chapters, then LibriVox by-id for the
// narrator/genres/summary (best-effort, 6 s — a slow LibriVox must not
// block the chapters). Throws when the item has no playable chapters.
func fetchAudiobookPage(bookId: String) async throws -> AudiobookPage {
    guard let url = audiobookMetadataURL(bookId) else { throw PodcastFeedError.notAFeed }
    let payload = try await audiobookFetchJSON(url: url, timeout: 15)
    guard var parsed = audiobookParseMetadata(payload) else {
        throw PodcastFeedError.notAFeed
    }
    if let librivoxId = parsed.librivoxId, let lvURL = audiobookLibrivoxURL(librivoxId) {
        if let lv = try? await audiobookFetchJSON(url: lvURL, timeout: 6) {
            audiobookApplyLibrivox(&parsed.page, lv)
        }
    }
    return parsed.page
}

// MARK: - Book progress / resume (from the podcast store's chapter positions)

/// The book's listened fraction, 0..1, from its chapters' saved positions. Nil when nothing started.
func audiobookBookProgress(_ page: AudiobookPage) -> Double? {
    let podcasts = PodcastStore.shared
    let audiobooks = AudiobookStore.shared
    var listened = 0.0
    var total = 0.0
    var started = false
    for chapter in page.chapters {
        guard let duration = chapter.durationSecs, duration > 0 else { continue }
        total += duration
        if audiobooks.isChapterFinished(chapter.id) {
            started = true
            listened += duration
            continue
        }
        let saved = podcasts.progress[chapter.id]
        if let saved, saved.positionSecs > 0 {
            started = true
            listened += min(saved.positionSecs, duration)
        }
    }
    guard started, total > 0 else { return nil }
    return min(1, listened / total)
}

/// True once every chapter with a known duration is finished.
func audiobookIsBookFinished(_ page: AudiobookPage) -> Bool {
    let withDuration = page.chapters.filter { ($0.durationSecs ?? 0) > 0 }
    guard !withDuration.isEmpty else { return false }
    return withDuration.allSatisfy { AudiobookStore.shared.isChapterFinished($0.id) }
}

// Where Play continues: the first unfinished chapter with a saved
// position (resume mid-chapter), else the first unfinished chapter
// with no saved position at all, else nil (the whole book is finished).
func audiobookBookResume(_ page: AudiobookPage) -> (chapter: PodcastEpisode, positionSecs: Double)? {
    let podcasts = PodcastStore.shared
    let audiobooks = AudiobookStore.shared
    var firstUnstarted: PodcastEpisode?
    for chapter in page.chapters {
        if audiobooks.isChapterFinished(chapter.id) { continue }
        if let saved = podcasts.progress[chapter.id], saved.positionSecs > 10 {
            if !isEpisodeFinished(positionSecs: saved.positionSecs, durationSecs: saved.durationSecs) {
                return (chapter, saved.positionSecs)
            }
            continue
        }
        if podcasts.progress[chapter.id] == nil, firstUnstarted == nil {
            firstUnstarted = chapter
        }
    }
    if let firstUnstarted { return (firstUnstarted, 0) }
    return nil
}

// MARK: - Store

/// Saved books, finished chapters and cached book pages — one JSON file
/// under Documents, read at launch. Per-chapter resume positions live
/// in the *podcast* store (chapters are `ABOOK:` podcast episodes),
/// so this store never duplicates them.
@MainActor
@Observable
final class AudiobookStore {
    static let shared = AudiobookStore()

    private(set) var saved: [AudiobookSaved] = []
    /// Chapter ids (`ABOOK:…`) played to the end. The podcast store
    /// *clears* a finished episode's position, so without this set a
    /// finished chapter would look never-started.
    private(set) var finishedChapters: Set<String> = []
    private var cachedPages: [String: AudiobookPage] = [:]

    private struct PersistedState: Codable {
        var saved: [AudiobookSaved]
        var finishedChapters: [String]
        var pages: [AudiobookPage]
    }

    private var fileURL: URL {
        FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("audiobooks/store.json")
    }

    private init() {
        load()
    }

    // MARK: Queries

    func isSaved(bookId: String) -> Bool {
        saved.contains { $0.id == bookId }
    }

    func isChapterFinished(_ chapterId: String) -> Bool {
        finishedChapters.contains(chapterId)
    }

    func cachedPage(bookId: String) -> AudiobookPage? {
        cachedPages[bookId]
    }

    /// Continue listening: saved books with progress, most recently saved first.
    func continueListening() -> [(book: AudiobookSaved, progress: Double)] {
        saved.compactMap { entry in
            guard let page = cachedPages[entry.id],
                let progress = audiobookBookProgress(page),
                progress > 0, progress < 1
            else { return nil }
            return (entry, progress)
        }
    }

    // MARK: Mutations

    func save(_ book: Audiobook) {
        guard !isSaved(bookId: book.id) else { return }
        saved.insert(
            AudiobookSaved(id: book.id, title: book.title, author: book.author, thumbnail: book.thumbnail, savedAt: Date()),
            at: 0
        )
        persist()
    }

    func unsave(bookId: String) {
        saved.removeAll { $0.id == bookId }
        persist()
    }

    func markChapterFinished(_ chapterId: String) {
        guard !finishedChapters.contains(chapterId) else { return }
        finishedChapters.insert(chapterId)
        persist()
    }

    func unmarkChapterFinished(_ chapterId: String) {
        guard finishedChapters.contains(chapterId) else { return }
        finishedChapters.remove(chapterId)
        persist()
    }

    func rememberPage(_ page: AudiobookPage) {
        cachedPages[page.book.id] = page
        // Register the chapters with the podcast store, so the Player
        // can resolve their ids to enclosure URLs and keep their
        // resume positions (see PodcastStore.rememberEpisodes).
        PodcastStore.shared.rememberEpisodes(page.chapters)
        persist()
    }

    // MARK: Internals

    private func persist() {
        let state = PersistedState(
            saved: saved,
            finishedChapters: Array(finishedChapters),
            pages: Array(cachedPages.values)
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
        saved = state.saved
        finishedChapters = Set(state.finishedChapters)
        for page in state.pages {
            cachedPages[page.book.id] = page
            PodcastStore.shared.rememberEpisodes(page.chapters)
        }
    }
}
