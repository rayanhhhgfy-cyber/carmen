//
//  PodcastViews.swift
//  Carmen — the Podcasts tab: following feed, directory search, show
//  detail with chapters, OPML import / export.
//
//  Episodes play through the normal Player (`asTrack()`): speed, queue
//  and the sleep timer are the Player's own, and the badge reads
//  "Podcast" because the audio comes from the publisher's feed. Video
//  episodes also get an inline video player in the expanded episode.
//

import AVKit
import SwiftUI
import UniformTypeIdentifiers

struct PodcastsView: View {
    @Environment(PodcastStore.self) private var podcasts
    @Environment(Player.self) private var player
    @Environment(DownloadsStore.self) private var downloads

    @State private var tab = 0
    @State private var feedEpisodes: [PodcastEpisode] = []
    @State private var feedLoading = true
    @State private var feedError: String?
    @State private var refreshing = false

    @State private var query = ""
    @State private var rssURL = ""
    @State private var searching = false
    @State private var searchError: String?
    @State private var foundShows: [PodcastShow] = []
    @State private var foundEpisodes: [PodcastEpisode] = []

    @State private var showImporter = false
    @State private var shareItem: ShareItem?

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 16) {
                Picker("Podcasts", selection: $tab) {
                    Text("Following (\(podcasts.follows.count))").tag(0)
                    Text("Search").tag(1)
                    Text("Audiobooks").tag(2)
                }
                .pickerStyle(.segmented)

                if tab == 0 {
                    followingSection
                } else if tab == 1 {
                    searchSection
                } else {
                    AudiobooksView()
                }
            }
            .padding(.vertical, 8)
        }
        .navigationTitle(tab == 2 ? "Audiobooks" : "Podcasts")
        .navigationBarTitleDisplayMode(.large)
        .navigationDestination(for: String.self) { feedURL in
            PodcastShowDetailView(feedURL: feedURL)
        }
        .toolbar {
            // The OPML menu and feed refresh belong to podcasts, not to
            // the Audiobooks segment.
            if tab != 2 {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button("Import OPML…") { showImporter = true }
                        Button("Export OPML") { exportOpml() }
                    } label: {
                        Label("Subscriptions", systemImage: "ellipsis.circle")
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        Task { await refreshFeed() }
                    } label: {
                        Label("Refresh", systemImage: "arrow.clockwise")
                    }
                    .disabled(refreshing)
                }
            }
        }
        .fileImporter(
            isPresented: $showImporter,
            allowedContentTypes: [.xml, .init(filenameExtension: "opml") ?? .xml],
            allowsMultipleSelection: false
        ) { result in
            switch result {
            case .success(let urls):
                guard let url = urls.first else { return }
                Task { await importOpml(from: url) }
            case .failure(let error):
                feedError = error.localizedDescription
            }
        }
        .sheet(item: $shareItem) { item in
            ShareSheet(url: item.url)
        }
        .task {
            await loadFeed()
        }
    }

    // MARK: - Following

    private var followingSection: some View {
        Group {
            if refreshing {
                Text("Refreshing feeds…").font(.caption).foregroundStyle(.secondary)
            }
            if let feedError {
                ErrorState(message: feedError) {
                    Task { await refreshFeed() }
                }
            }
            if feedLoading && feedEpisodes.isEmpty {
                LoadingState(label: "Loading podcasts…")
            } else if feedEpisodes.isEmpty {
                EmptyState(
                    title: "No podcasts yet",
                    hint: "Search for a show, or paste an RSS feed URL — then follow it and new episodes will appear here."
                )
                Button("Search podcasts") { tab = 1 }
                    .buttonStyle(.borderedProminent)
            } else {
                ForEach(feedEpisodes) { episode in
                    EpisodeRowView(episode: episode, siblings: feedEpisodes)
                }
            }
            if !podcasts.follows.isEmpty {
                Text("Followed shows").font(.headline)
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(podcasts.follows, id: \.feedURL) { follow in
                        NavigationLink(value: follow.feedURL) {
                            Text(follow.title)
                        }
                        .buttonStyle(.bordered)
                    }
                }
            }
        }
    }

    // MARK: - Search

    private var searchSection: some View {
        Group {
            TextField("Search Apple Podcasts…", text: $query)
                .textFieldStyle(.roundedBorder)
                .autocorrectionDisabled()
                .onSubmit { Task { await runSearch() } }
            TextField("Or paste an RSS feed URL…", text: $rssURL)
                .textFieldStyle(.roundedBorder)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                .onSubmit { Task { await addFeedURL() } }
            HStack {
                Button("Search") { Task { await runSearch() } }
                    .buttonStyle(.borderedProminent)
                    .disabled(query.trimmingCharacters(in: .whitespaces).isEmpty || searching)
                Button("Add feed") { Task { await addFeedURL() } }
                    .buttonStyle(.bordered)
                    .disabled(rssURL.trimmingCharacters(in: .whitespaces).isEmpty || searching)
            }
            if searching {
                LoadingState(label: "Searching…")
            }
            if let searchError {
                ErrorState(message: searchError) {
                    Task { await runSearch() }
                }
            }
            if !foundShows.isEmpty {
                Text("Shows").font(.headline)
                ForEach(foundShows) { show in
                    NavigationLink(value: show.feedURL) {
                        ShowRowView(show: show)
                    }
                    .buttonStyle(.plain)
                }
            }
            if !foundEpisodes.isEmpty {
                Text("Episodes").font(.headline)
                ForEach(foundEpisodes) { episode in
                    EpisodeRowView(episode: episode, siblings: foundEpisodes)
                }
            }
            if !searching && searchError == nil && foundShows.isEmpty && foundEpisodes.isEmpty {
                Text("Search Apple Podcasts by show or episode name — no account, no key.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
        }
    }

    // MARK: - Loading

    private func loadFeed() async {
        feedLoading = true
        feedError = nil
        // Cached episodes paint instantly, then a refresh replaces them.
        var cached: [PodcastEpisode] = []
        for follow in podcasts.follows {
            cached.append(contentsOf: podcasts.cachedEpisodes(for: follow.feedURL))
        }
        cached.sort { ($0.publishedAt ?? 0) > ($1.publishedAt ?? 0) }
        feedEpisodes = cached
        feedLoading = false
        await refreshFeed()
    }

    private func refreshFeed() async {
        guard !podcasts.follows.isEmpty else { return }
        refreshing = true
        defer { refreshing = false }
        feedEpisodes = await podcasts.refreshFollowed()
    }

    private func runSearch() async {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !term.isEmpty else { return }
        searching = true
        searchError = nil
        do {
            async let shows = searchPodcastShows(term: term)
            async let episodes = searchPodcastEpisodes(term: term)
            foundShows = try await shows
            foundEpisodes = try await episodes
        } catch {
            searchError = error.localizedDescription
        }
        searching = false
    }

    private func addFeedURL() async {
        let url = rssURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard url.hasPrefix("http") else {
            searchError = "Paste a full feed URL starting with http(s)://"
            return
        }
        searching = true
        searchError = nil
        do {
            let fetched = try await podcasts.fetchShow(feedURL: url)
            foundShows = [fetched.show]
            foundEpisodes = fetched.episodes
        } catch {
            searchError = error.localizedDescription
        }
        searching = false
    }

    // MARK: - OPML

    private func importOpml(from url: URL) async {
        guard url.startAccessingSecurityScopedResource() else { return }
        defer { url.stopAccessingSecurityScopedResource() }
        guard let text = try? String(contentsOf: url) else {
            feedError = "Could not read that OPML file."
            return
        }
        let entries = importPodcastOpml(text)
        guard !entries.isEmpty else {
            feedError = "No podcast feeds found in that OPML file."
            return
        }
        for entry in entries {
            podcasts.follow(
                PodcastShow(
                    title: entry.title,
                author: "",
                description: nil,
                thumbnail: nil,
                feedURL: entry.feedURL,
                itunesId: nil,
                episodeCount: nil,
                serial: false
            ))
        }
        await refreshFeed()
    }

    private func exportOpml() {
        let xml = exportPodcastOpml(follows: podcasts.follows)
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("carmen-podcasts.opml")
        try? xml.write(to: url, atomically: true, encoding: .utf8)
        shareItem = ShareItem(url: url)
    }
}

// MARK: - Rows

private struct ShowRowView: View {
    var show: PodcastShow

    var body: some View {
        HStack(spacing: 12) {
            ArtworkView(url: show.thumbnail)
                                .frame(width: 48, height: 48)
            VStack(alignment: .leading, spacing: 2) {
                Text(show.title).font(.subheadline).bold().lineLimit(1)
                Text(show.author).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                if let count = show.episodeCount {
                    Text("\(count) episodes").font(.caption).foregroundStyle(.secondary)
                }
            }
            Spacer()
            Image(systemName: "chevron.right").foregroundStyle(.secondary)
        }
        .padding(12)
        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 16))
    }
}

struct EpisodeRowView: View {
    var episode: PodcastEpisode
    var siblings: [PodcastEpisode]

    @Environment(PodcastStore.self) private var podcasts
    @Environment(Player.self) private var player
    @Environment(DownloadsStore.self) private var downloads

    @State private var expanded = false
    @State private var chapters: [PodcastChapter]?
    @State private var chaptersLoading = false

    private var progress: EpisodeProgress? { podcasts.progress[episode.id] }
    private var isCurrent: Bool { player.current?.videoId == episode.id }
    private var downloaded: Bool { downloads.isDownloaded(episode.id) }
    private var downloadState: DownloadsStore.State? { downloads.state(for: episode.id) }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 12) {
                ArtworkView(url: episode.thumbnail)
                    .frame(width: 56, height: 56)
                VStack(alignment: .leading, spacing: 2) {
                    Button {
                        expanded.toggle()
                        if expanded { Task { await loadChapters() } }
                    } label: {
                        Text(episode.title).font(.subheadline).bold().lineLimit(2)
                    }
                    .buttonStyle(.plain)
                    Text(episode.showTitle).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    Text(metaLine).font(.caption).foregroundStyle(.secondary)
                    if let progress, !progress.played, progress.positionSecs > 0 {
                        ProgressView(value: progressFraction(progress))
                            .tint(Color.carmen)
                    }
                    if progress?.played == true {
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
                            playEpisode()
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
                        downloads.downloadEpisode(episode)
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
            if expanded {
                expandedContent
            }
        }
        .padding(12)
        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 16))
    }

    private var metaLine: String {
        var parts: [String] = []
        if let publishedAt = episode.publishedAt {
            let formatter = DateFormatter()
            formatter.dateStyle = .medium
            formatter.timeStyle = .none
            parts.append(formatter.string(from: Date(timeIntervalSince1970: publishedAt)))
        }
        if let duration = episode.durationSecs {
            parts.append(formatPodcastDuration(duration))
        }
        if episode.isVideo { parts.append("Video") }
        return parts.joined(separator: " · ")
    }

    private func progressFraction(_ progress: EpisodeProgress) -> Double {
        guard let duration = progress.durationSecs, duration > 0 else { return 0 }
        return min(max(progress.positionSecs / duration, 0), 1)
    }

    private var expandedContent: some View {
        VStack(alignment: .leading, spacing: 12) {
            if episode.isVideo, let url = URL(string: episode.enclosureURL) {
                VideoPlayer(player: AVPlayer(url: url))
                    .frame(height: 200)
                    .clipShape(RoundedRectangle(cornerRadius: 12))
                    .onAppear {
                        // Watching the video replaces the audio player's sound.
                        if player.isPlaying { player.togglePlayPause() }
                    }
            }
            if let description = episode.description {
                Text(description)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            Text("Chapters").font(.headline)
            if chaptersLoading {
                LoadingState(label: "Loading chapters…")
            } else if let chapters, !chapters.isEmpty {
                ForEach(chapters) { chapter in
                    Button {
                        playEpisode(at: chapter.startSecs)
                    } label: {
                        HStack {
                            Text(chapter.startLabel)
                                .font(.caption)
                                .monospaced()
                                .foregroundStyle(Color.carmen)
                                .frame(width: 56, alignment: .leading)
                            Text(chapter.title).font(.subheadline).lineLimit(1)
                            Spacer()
                            Text(chapter.durationLabel)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .buttonStyle(.plain)
                }
            } else {
                Text("No chapters for this episode — the feed does not provide any.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Button(playButtonLabel) {
                playEpisode()
            }
            .buttonStyle(.borderedProminent)
        }
        .padding(.top, 4)
    }

    private var playButtonLabel: String {
        if let progress, !progress.played, progress.positionSecs > 10 {
            return "Resume from \(formatPodcastDuration(progress.positionSecs))"
        }
        return "Play episode"
    }

    private func playEpisode(at seconds: Double? = nil) {
        let startAt = seconds ?? podcasts.position(for: episode.id)
        player.play(
            episode.asTrack(),
            startAt: startAt,
            queue: siblings.map(\.asTrack)
        )
    }

    private func loadChapters() async {
        guard chapters == nil else { return }
        chaptersLoading = true
        defer { chaptersLoading = false }
        chapters = await podcasts.chapters(for: episode)
    }
}

// MARK: - Show detail

struct PodcastShowDetailView: View {
    var feedURL: String

    @Environment(PodcastStore.self) private var podcasts

    @State private var show: PodcastShow?
    @State private var episodes: [PodcastEpisode] = []
    @State private var loading = true
    @State private var errorMessage: String?

    private var followed: Bool { podcasts.isFollowed(feedURL: feedURL) }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 16) {
                if let show {
                    HStack(alignment: .top, spacing: 16) {
                        ArtworkView(url: show.thumbnail)
                        .frame(width: 96, height: 96)
                        VStack(alignment: .leading, spacing: 4) {
                            Text(show.title).font(.title3).bold()
                            Text(show.author).font(.subheadline).foregroundStyle(.secondary)
                            if let description = show.description {
                                Text(description).font(.caption).foregroundStyle(.secondary).lineLimit(3)
                            }
                            Button(followed ? "Following ✓ — Unfollow" : "Follow") {
                                if followed {
                                    podcasts.unfollow(feedURL: feedURL)
                                } else {
                                    podcasts.follow(show)
                                }
                            }
                            .buttonStyle(.borderedProminent)
                        }
                    }
                }
                if loading && episodes.isEmpty {
                    LoadingState(label: "Loading show…")
                } else if let errorMessage {
                    ErrorState(message: errorMessage) {
                        Task { await load() }
                    }
                } else if episodes.isEmpty {
                    EmptyState(title: "No episodes", hint: "This feed has no playable episodes.")
                } else {
                    ForEach(episodes) { episode in
                        EpisodeRowView(episode: episode, siblings: episodes)
                    }
                }
            }
            .padding(.vertical, 8)
        }
        .navigationTitle(show?.title ?? "Podcast")
        .navigationBarTitleDisplayMode(.inline)
        .task { await load() }
    }

    private func load() async {
        loading = true
        errorMessage = nil
        episodes = podcasts.cachedEpisodes(for: feedURL)
        do {
            let fetched = try await podcasts.fetchShow(feedURL: feedURL)
            show = fetched.show
            episodes = fetched.episodes
        } catch {
            if show == nil { show = podcasts.follows.first { $0.feedURL == feedURL }.map { follow in
                PodcastShow(
                    title: follow.title,
                    author: follow.author,
                    description: nil,
                    thumbnail: follow.thumbnail,
                    feedURL: follow.feedURL,
                    itunesId: nil,
                    episodeCount: nil,
                    serial: false
                )
            }
        }
            if episodes.isEmpty {
                errorMessage = error.localizedDescription
            }
        }
        loading = false
    }
}

// MARK: - Small pieces

private struct ShareItem: Identifiable {
    var url: URL
    var id: String { url.absoluteString }
}

private struct ShareSheet: UIViewControllerRepresentable {
    var url: URL

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [url], applicationActivities: nil)
    }

    func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}
