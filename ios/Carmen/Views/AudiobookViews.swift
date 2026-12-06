//
//  AudiobookViews.swift
//  Carmen — the Audiobooks tab: free public-domain audiobooks from
//  LibriVox / Internet Archive, with chapters and resume.
//
//  Chapters play through the normal Player (`asTrack()`): speed, queue
//  and the sleep timer are the Player's own, and the badge reads
//  "Audiobook" because the file comes from archive.org, never from a
//  Carmen server. Resume positions are the podcast store's per-chapter
//  positions, so reopening a book continues where it stopped.
//

import SwiftUI

struct AudiobooksView: View {
    @Environment(AudiobookStore.self) private var audiobooks

    @State private var tab = 0

    @State private var popular: [Audiobook] = []
    @State private var popularLoading = true
    @State private var popularError: String?

    @State private var genre: String?
    @State private var genreBooks: [Audiobook] = []
    @State private var genreLoading = false
    @State private var genrePage = 1
    @State private var genreHasMore = true

    @State private var language: String?
    @State private var languageBooks: [Audiobook] = []
    @State private var languageLoading = false

    @State private var query = ""
    @State private var searching = false
    @State private var searchError: String?
    @State private var found: [Audiobook] = []

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 16) {
                Picker("Audiobooks", selection: $tab) {
                    Text("Browse").tag(0)
                    Text("Search").tag(1)
                    Text("Library (\(audiobooks.saved.count))").tag(2)
                }
                .pickerStyle(.segmented)

                if tab == 0 {
                    browseSection
                } else if tab == 1 {
                    searchSection
                } else {
                    librarySection
                }
            }
            .padding(.vertical, 8)
        }
        .task { await loadPopular() }
    }

    // MARK: - Browse

    private var browseSection: some View {
        VStack(alignment: .leading, spacing: 16) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    Button("All languages") { Task { await pickLanguage(nil) } }
                        .buttonStyle(.bordered)
                        .tint(language == nil ? Color.carmen : .secondary)
                    ForEach(audiobookLanguages.indices, id: \.self) { index in
                        let entry = audiobookLanguages[index]
                        Button(entry.label) { Task { await pickLanguage(entry.code) } }
                            .buttonStyle(.bordered)
                            .tint(language == entry.code ? Color.carmen : .secondary)
                    }
                }
            }

            if language != nil {
                if languageLoading && languageBooks.isEmpty {
                    LoadingState(label: "Loading books…")
                } else if languageBooks.isEmpty {
                    EmptyState(title: "No books", hint: "No audiobooks in this language yet.")
                } else {
                    ForEach(languageBooks) { book in
                        AudiobookCardView(book: book)
                    }
                }
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        Button("Popular") { pickGenre(nil) }
                            .buttonStyle(.bordered)
                            .tint(genre == nil ? Color.carmen : .secondary)
                        ForEach(audiobookGenres.indices, id: \.self) { index in
                            let entry = audiobookGenres[index]
                            Button(entry.label) { pickGenre(entry.subject) }
                                .buttonStyle(.bordered)
                                .tint(genre == entry.subject ? Color.carmen : .secondary)
                        }
                    }
                }

                if let genre {
                    if genreBooks.isEmpty && genreLoading {
                        LoadingState(label: "Loading books…")
                    } else if genreBooks.isEmpty {
                        EmptyState(title: "No books", hint: "No books in this genre yet.")
                    } else {
                        ForEach(genreBooks) { book in
                            AudiobookCardView(book: book)
                        }
                        if genreHasMore {
                            Button("Load more") {
                                Task { await loadGenre(genre, page: genrePage + 1) }
                            }
                            .buttonStyle(.bordered)
                            .disabled(genreLoading)
                            .frame(maxWidth: .infinity)
                        }
                    }
                } else {
                    if popularLoading && popular.isEmpty {
                        LoadingState(label: "Loading audiobooks…")
                    } else if let popularError {
                        ErrorState(message: popularError) {
                            Task { await loadPopular() }
                        }
                    } else {
                        ForEach(popular) { book in
                            AudiobookCardView(book: book)
                        }
                    }
                }
            }
        }
    }

    // MARK: - Search

    private var searchSection: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                TextField("Search by title or author…", text: $query)
                    .textFieldStyle(.roundedBorder)
                    .autocorrectionDisabled()
                    .onSubmit { Task { await runSearch() } }
                Button("Search") { Task { await runSearch() } }
                    .buttonStyle(.borderedProminent)
                    .disabled(searching || query.trimmingCharacters(in: .whitespaces).isEmpty)
            }
            if searching {
                LoadingState(label: "Searching…")
            } else if let searchError {
                ErrorState(message: searchError) {
                    Task { await runSearch() }
                }
            } else if !found.isEmpty {
                ForEach(found) { book in
                    AudiobookCardView(book: book)
                }
            } else {
                EmptyState(
                    title: "Search LibriVox",
                    hint: "Search by book title or author — no account, no key."
                )
            }
        }
    }

    // MARK: - Library

    private var librarySection: some View {
        VStack(alignment: .leading, spacing: 16) {
            let continuing = audiobooks.continueListening()
            if !continuing.isEmpty {
                Text("Continue listening").font(.headline)
                ForEach(continuing.indices, id: \.self) { index in
                    let entry = continuing[index]
                    AudiobookCardView(
                        book: Audiobook(
                            id: entry.book.id, title: entry.book.title, author: entry.book.author,
                            narrator: nil, description: nil, thumbnail: entry.book.thumbnail,
                            durationSecs: nil, chapterCount: nil, language: nil, genres: [],
                            librivoxId: nil, librivoxURL: nil
                        ),
                        progress: entry.progress
                    )
                }
            }
            Text("Your audiobooks").font(.headline)
            if audiobooks.saved.isEmpty {
                EmptyState(
                    title: "No audiobooks yet",
                    hint: "Browse or search, open a book and save it — it will wait for you here, with your place kept."
                )
            } else {
                ForEach(audiobooks.saved) { entry in
                    AudiobookCardView(
                        book: Audiobook(
                            id: entry.id, title: entry.title, author: entry.author,
                            narrator: nil, description: nil, thumbnail: entry.thumbnail,
                            durationSecs: nil, chapterCount: nil, language: nil, genres: [],
                            librivoxId: nil, librivoxURL: nil
                        ),
                        progress: audiobooks.cachedPage(bookId: entry.id)
                            .flatMap { audiobookBookProgress($0) }
                    )
                }
            }
        }
    }

    // MARK: - Loading

    private func loadPopular() async {
        if !popular.isEmpty { return }
        popularLoading = true
        popularError = nil
        do {
            popular = try await fetchPopularAudiobooks()
        } catch {
            popularError = error.localizedDescription
            DebugLog.log("audiobooks", "popular failed: \(error.localizedDescription)")
        }
        popularLoading = false
    }

    private func pickGenre(_ next: String?) {
        genre = next
        genreBooks = []
        genrePage = 1
        genreHasMore = true
        if let next {
            Task { await loadGenre(next, page: 1) }
        }
    }

    private func loadGenre(_ genre: String, page: Int) async {
        genreLoading = true
        do {
            let books = try await fetchAudiobooksByGenre(genre, page: page)
            if page == 1 {
                genreBooks = books
            } else {
                genreBooks.append(contentsOf: books)
            }
            genreHasMore = books.count >= 60
            genrePage = page
        } catch {
            if page == 1 { genreBooks = [] }
            genreHasMore = false
            DebugLog.log("audiobooks", "genre \(genre) failed: \(error.localizedDescription)")
        }
        genreLoading = false
    }

    private func pickLanguage(_ code: String?) async {
        language = code
        languageBooks = []
        guard let code else { return }
        languageLoading = true
        do {
            languageBooks = try await fetchAudiobooksByLanguage(code)
        } catch {
            languageBooks = []
            DebugLog.log("audiobooks", "language \(code) failed: \(error.localizedDescription)")
        }
        languageLoading = false
    }

    private func runSearch() async {
        let term = query.trimmingCharacters(in: .whitespaces)
        guard !term.isEmpty else { return }
        searching = true
        searchError = nil
        do {
            found = try await searchAudiobooks(term: term)
        } catch {
            searchError = error.localizedDescription
            DebugLog.log("audiobooks", "search failed: \(error.localizedDescription)")
        }
        searching = false
    }
}

// MARK: - Book card

struct AudiobookCardView: View {
    var book: Audiobook
    var progress: Double?

    var body: some View {
        NavigationLink {
            AudiobookDetailView(bookId: book.id)
        } label: {
            HStack(alignment: .top, spacing: 12) {
                ArtworkView(url: book.thumbnail)
                    .frame(width: 64, height: 64)
                VStack(alignment: .leading, spacing: 2) {
                    Text(book.title).font(.subheadline).bold().lineLimit(2)
                    Text(metaLine).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    if let progress, progress > 0 {
                        ProgressView(value: progress)
                            .tint(Color.carmen)
                    }
                }
                Spacer()
                Image(systemName: "chevron.right").foregroundStyle(.secondary)
            }
            .padding(12)
            .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 16))
        }
        .buttonStyle(.plain)
    }

    private var metaLine: String {
        var parts: [String] = []
        if !book.author.isEmpty { parts.append(book.author) }
        if let duration = book.durationSecs { parts.append(formatPodcastDuration(duration)) }
        if let count = book.chapterCount { parts.append("\(count) chapters") }
        if let language = book.language { parts.append(language) }
        return parts.joined(separator: " · ")
    }
}

// MARK: - Book detail

struct AudiobookDetailView: View {
    var bookId: String

    @Environment(AudiobookStore.self) private var audiobooks
    @Environment(PodcastStore.self) private var podcasts
    @Environment(Player.self) private var player
    @Environment(DownloadsStore.self) private var downloads

    @State private var page: AudiobookPage?
    @State private var loading = true
    @State private var errorMessage: String?
    @State private var downloadingBook = false

    private var saved: Bool { audiobooks.isSaved(bookId: bookId) }
    private var resume: (chapter: PodcastEpisode, positionSecs: Double)? {
        page.flatMap { audiobookBookResume($0) }
    }
    private var finished: Bool { page.map { audiobookIsBookFinished($0) } ?? false }
    private var fraction: Double? { page.flatMap { audiobookBookProgress($0) } }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 16) {
                if let page {
                    HStack(alignment: .top, spacing: 16) {
                        ArtworkView(url: page.book.thumbnail)
                            .frame(width: 112, height: 112)
                        VStack(alignment: .leading, spacing: 4) {
                            Text(page.book.title).font(.title3).bold()
                            Text(page.book.author).font(.subheadline).foregroundStyle(.secondary)
                            if let narrator = page.book.narrator {
                                Text("Narrated by \(narrator)")
                                    .font(.subheadline)
                                    .foregroundStyle(.secondary)
                            }
                            Text(metaLine(for: page)).font(.caption).foregroundStyle(.secondary)
                            if let description = page.book.description {
                                Text(description).font(.caption).foregroundStyle(.secondary).lineLimit(4)
                            }
                        }
                    }
                    HStack(spacing: 8) {
                        Button(playButtonLabel) { playResume() }
                            .buttonStyle(.borderedProminent)
                        Button(saved ? "Saved ✓ — Remove" : "Save to library") {
                            if saved {
                                audiobooks.unsave(bookId: bookId)
                            } else {
                                audiobooks.save(page.book)
                            }
                        }
                        .buttonStyle(.bordered)
                        Button(downloadingBook ? "Downloading book…" : "Download book") {
                            Task { await downloadBook() }
                        }
                        .buttonStyle(.bordered)
                        .disabled(downloadingBook)
                    }
                    if let fraction, fraction > 0 {
                        ProgressView(value: fraction)
                            .tint(Color.carmen)
                    }
                    Text("Chapters").font(.headline)
                    ForEach(Array(page.chapters.enumerated()), id: \.element.id) { index, chapter in
                        AudiobookChapterRowView(chapter: chapter, index: index, siblings: page.chapters)
                    }
                }
                if loading && page == nil {
                    LoadingState(label: "Loading audiobook…")
                } else if let errorMessage, page == nil {
                    ErrorState(message: errorMessage) {
                        Task { await load() }
                    }
                } else if page == nil {
                    EmptyState(title: "No chapters", hint: "This audiobook has no playable chapters.")
                }
            }
            .padding(.vertical, 8)
        }
        .navigationTitle(page?.book.title ?? "Audiobook")
        .navigationBarTitleDisplayMode(.inline)
        .task { await load() }
    }

    private func metaLine(for page: AudiobookPage) -> String {
        var parts: [String] = []
        if let language = page.book.language { parts.append(language) }
        if !page.book.genres.isEmpty { parts.append(page.book.genres.joined(separator: ", ")) }
        if let duration = page.book.durationSecs { parts.append(formatPodcastDuration(duration)) }
        parts.append("\(page.chapters.count) chapters")
        return parts.joined(separator: " · ")
    }

    private var playButtonLabel: String {
        if finished { return "Listen again" }
        if let resume, resume.positionSecs > 10 {
            return "Resume from \(formatPodcastDuration(resume.positionSecs))"
        }
        return "Play book"
    }

    private func playResume() {
        guard let page else { return }
        if let resume {
            playChapter(resume.chapter, at: resume.positionSecs)
        } else if let first = page.chapters.first {
            playChapter(first, at: 0)
        }
    }

    private func playChapter(_ chapter: PodcastEpisode, at seconds: Double) {
        guard let page else { return }
        player.play(chapter.asTrack(), startAt: seconds, queue: page.chapters.map(\.asTrack))
    }

    private func downloadBook() async {
        guard let page, !downloadingBook else { return }
        downloadingBook = true
        // The background session queues the chapters; skipping the ones
        // already on the device keeps a re-tap cheap.
        for chapter in page.chapters where !downloads.isDownloaded(chapter.id) {
            downloads.downloadEpisode(chapter)
        }
        downloadingBook = false
    }

    private func load() async {
        loading = true
        errorMessage = nil
        if let cached = audiobooks.cachedPage(bookId: bookId) {
            page = cached
            loading = false
        }
        do {
            let fresh = try await fetchAudiobookPage(bookId: bookId)
            audiobooks.rememberPage(fresh)
            page = fresh
        } catch {
            if page == nil { errorMessage = error.localizedDescription }
            DebugLog.log("audiobooks", "page \(bookId) failed: \(error.localizedDescription)")
        }
        loading = false
    }
}

// MARK: - Chapter row

struct AudiobookChapterRowView: View {
    var chapter: PodcastEpisode
    var index: Int
    var siblings: [PodcastEpisode]

    @Environment(AudiobookStore.self) private var audiobooks
    @Environment(PodcastStore.self) private var podcasts
    @Environment(Player.self) private var player
    @Environment(DownloadsStore.self) private var downloads

    private var progress: EpisodeProgress? { podcasts.progress[chapter.id] }
    private var finished: Bool { audiobooks.isChapterFinished(chapter.id) }
    private var isCurrent: Bool { player.current?.videoId == chapter.id }
    private var downloaded: Bool { downloads.isDownloaded(chapter.id) }
    private var downloadState: DownloadsStore.State? { downloads.state(for: chapter.id) }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 12) {
                Text("\(index + 1)")
                    .font(.caption)
                    .monospaced()
                    .foregroundStyle(.secondary)
                    .frame(width: 28, alignment: .center)
                VStack(alignment: .leading, spacing: 2) {
                    Button {
                        playChapter()
                    } label: {
                        Text(chapter.title).font(.subheadline).bold().lineLimit(2)
                    }
                    .buttonStyle(.plain)
                    Text(metaLine).font(.caption).foregroundStyle(.secondary)
                    if let progress, !finished, progress.positionSecs > 0 {
                        ProgressView(value: progressFraction(progress))
                            .tint(Color.carmen)
                    }
                    if finished {
                        Text("✓ Played").font(.caption).bold().foregroundStyle(Color.carmen)
                    } else if let progress, progress.positionSecs > 10 {
                        Text("Resume from \(formatPodcastDuration(progress.positionSecs))")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                Spacer()
                HStack(spacing: 4) {
                    Button {
                        if isCurrent {
                            player.togglePlayPause()
                        } else {
                            playChapter()
                        }
                    } label: {
                        Label(
                            isCurrent && player.isPlaying ? "Pause" : "Play",
                            systemImage: isCurrent && player.isPlaying ? "pause.fill" : "play.fill"
                        )
                        .labelStyle(.iconOnly)
                    }
                    .buttonStyle(.bordered)
                    Button {
                        downloads.downloadEpisode(chapter)
                    } label: {
                        Label(
                            downloaded ? "Downloaded" : "Download",
                            systemImage: downloaded ? "checkmark" : "arrow.down"
                        )
                        .labelStyle(.iconOnly)
                    }
                    .buttonStyle(.bordered)
                    .disabled(downloaded || downloadState != nil)
                }
            }
            if let downloadState, case .running(let progressValue) = downloadState {
                ProgressView(value: progressValue)
            }
        }
        .padding(12)
        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 16))
    }

    private var metaLine: String {
        var parts: [String] = []
        if let duration = chapter.durationSecs { parts.append(formatPodcastDuration(duration)) }
        return parts.joined(separator: " · ")
    }

    private func progressFraction(_ progress: EpisodeProgress) -> Double {
        guard let duration = progress.durationSecs, duration > 0 else { return 0 }
        return min(max(progress.positionSecs / duration, 0), 1)
    }

    private func playChapter(at seconds: Double? = nil) {
        let startAt = seconds ?? podcasts.position(for: chapter.id)
        player.play(
            chapter.asTrack(),
            startAt: startAt,
            queue: siblings.map(\.asTrack)
        )
    }
}
