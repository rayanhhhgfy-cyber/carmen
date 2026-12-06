//
//  SpotifyImportView.swift
//  Carmen — playlist import sheet, Phase 8.
//
//  Three ways in, matching the web client's import dialog:
//
//  - paste a YouTube / YouTube Music playlist link → the server's
//    `/playlists/{id}` (no conversion: the playlist arrives as-is);
//  - paste a Spotify playlist / album link → the public embed page, then
//    each track is matched to YouTube Music by title + artist search;
//  - pick a Spotify data-export file (`Playlist*.json` / `YourLibrary.json`)
//    → parsed on-device, then matched the same way.
//
//  The result is always the honest report: how many tracks matched, how
//  many did not (listed by name), and the playlist that was created from
//  the matches. Nothing is faked and nothing is silently dropped.
//

import SwiftUI
import UniformTypeIdentifiers

/// One finished import, for the report step.
private struct ImportReport: Identifiable {
    let id = UUID()
    var name: String
    var playlistId: UUID?
    var matched: Int
    var total: Int
    var skipped: Int
    var errors: Int
    /// Tracks that did not resolve, by name — never silently dropped.
    var notFound: [SpotifySourceTrack]
    /// A Spotify link import stops at the embed page's first 100 tracks.
    var truncated: Bool
}

struct ImportSheet: View {
    /// Open the newly created playlist in the Library (the parent owns it).
    var onOpenPlaylist: (UUID) -> Void

    @Environment(LibraryStore.self) private var library
    @Environment(SettingsStore.self) private var settings
    @Environment(\.dismiss) private var dismiss

    private enum Step {
        case input
        case resolving
        case done
    }

    @State private var link = ""
    @State private var step = Step.input
    @State private var errorMessage: String?
    @State private var progressDone = 0
    @State private var progressTotal = 0
    @State private var progressName = ""
    @State private var reports: [ImportReport] = []
    @State private var working = false
    @State private var showFileImporter = false

    private var api: API { API(baseURL: settings.apiBaseURL) }

    /// The pasted link, trimmed — the Import button stays off while empty.
    private var linkIsEmpty: Bool {
        link.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 16) {
                switch step {
                case .input:
                    inputStep
                case .resolving:
                    resolvingStep
                case .done:
                    doneStep
                }
                Spacer()
            }
            .padding()
            .navigationTitle("Import a Playlist")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                        .disabled(working)
                }
            }
            .fileImporter(
                isPresented: $showFileImporter,
                allowedContentTypes: [.json],
                allowsMultipleSelection: false
            ) { result in
                switch result {
                case .success(let urls):
                    guard let url = urls.first else { return }
                    Task { await importExport(from: url) }
                case .failure(let error):
                    errorMessage = error.localizedDescription
                }
            }
        }
    }

    // MARK: - Steps

    private var inputStep: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(
                "Paste a YouTube Music or Spotify playlist link, or pick a file from Spotify's “Download your data” export. Every track is matched to YouTube Music by title and artist, and anything that doesn't match is listed — never hidden."
            )
            .font(.subheadline)
            .foregroundStyle(.secondary)
            TextField("Playlist link", text: $link)
                .textFieldStyle(.roundedBorder)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            Button {
                Task { await importLink() }
            } label: {
                Label("Import link", systemImage: "link")
            }
            .buttonStyle(.borderedProminent)
            .disabled(linkIsEmpty || working)
            Button {
                showFileImporter = true
            } label: {
                Label("Choose a Spotify export file", systemImage: "doc")
            }
            .buttonStyle(.bordered)
            .disabled(working)
            if let errorMessage {
                Text(errorMessage)
                    .font(.subheadline)
                    .foregroundStyle(.red)
            }
        }
    }

    private var resolvingStep: some View {
        VStack(spacing: 12) {
            ProgressView()
            Text("Matching “\(progressName)”…")
                .font(.headline)
            Text("\(progressDone) of \(progressTotal) tracks")
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var doneStep: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                ForEach(reports) { report in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(report.name)
                            .font(.headline)
                        Text(reportSummary(report))
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                        if report.truncated {
                            Text("Only the first 100 tracks — Spotify's embed page lists no more.")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        }
                        if !report.notFound.isEmpty {
                            missingTracksList(report)
                        }
                        if let playlistId = report.playlistId {
                            Button("Open playlist") {
                                dismiss()
                                onOpenPlaylist(playlistId)
                            }
                            .font(.subheadline.weight(.semibold))
                        }
                    }
                }
                if reports.isEmpty {
                    Text("Nothing was imported.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func reportSummary(_ report: ImportReport) -> String {
        var parts = ["\(report.matched) of \(report.total) tracks matched"]
        if report.errors > 0 {
            parts.append("\(report.errors) failed to search")
        }
        if report.skipped > 0 {
            parts.append("\(report.skipped) rows were not songs")
        }
        if report.playlistId == nil {
            parts.append("no playlist created (nothing matched)")
        }
        return parts.joined(separator: " · ")
    }

    /// The tracks that did not resolve, by name — never silently dropped.
    private func missingTracksList(_ report: ImportReport) -> some View {
        DisclosureGroup("Not found (\(report.notFound.count))") {
            VStack(alignment: .leading, spacing: 2) {
                ForEach(report.notFound, id: \.self) { track in
                    Text(track.displayName)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            }
            .padding(.top, 4)
        }
        .font(.footnote)
    }

    // MARK: - Import flows

    private func importLink() async {
        let text = link.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !working else { return }
        errorMessage = nil
        working = true
        defer { working = false }
        do {
            if let listId = parseYouTubeMusicPlaylistLink(text) {
                let playlist = try await importYouTubePlaylist(
                    listId: listId, api: api, library: library)
                reports = [
                    ImportReport(
                        name: playlist.name,
                        playlistId: playlist.id,
                        matched: playlist.tracks.count,
                        total: playlist.tracks.count,
                        skipped: 0,
                        errors: 0,
                        notFound: [],
                        truncated: false
                    )
                ]
                step = .done
                return
            }
            guard let (kind, id) = parseSpotifyLink(text) else {
                throw SpotifyImportError.notLink
            }
            let source = try await fetchSpotifyPlaylist(kind: kind, id: id)
            step = .resolving
            let report = await resolveAndSave(source)
            reports = [report]
            step = .done
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func importExport(from url: URL) async {
        guard !working else { return }
        errorMessage = nil
        working = true
        defer { working = false }
        guard url.startAccessingSecurityScopedResource() else {
            errorMessage = "Could not read that file."
            return
        }
        defer { url.stopAccessingSecurityScopedResource() }
        guard let data = try? Data(contentsOf: url) else {
            errorMessage = "Could not read that file."
            return
        }
        do {
            let parsed = try parseSpotifyExport(data)
            guard !parsed.lists.isEmpty else {
                errorMessage = "That file has no playlists in it."
                return
            }
            step = .resolving
            var nextReports: [ImportReport] = []
            for list in parsed.lists {
                nextReports.append(await resolveAndSave(list))
            }
            reports = nextReports
            step = .done
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    /// Resolve one source list, save the matches as a local playlist, and
    /// answer the honest report. Called from a MainActor task, so the
    /// progress closure updates state on the main actor.
    private func resolveAndSave(_ list: SpotifySourceList) async -> ImportReport {
        progressName = list.name
        progressTotal = list.tracks.count
        progressDone = 0
        let outcome = await resolveSourceTracks(list, api: api) { done, total in
            progressDone = done
            progressTotal = total
        }
        let matched = outcome.results.compactMap { result in
            result.status == .matched ? result.track : nil
        }
        var playlistId: UUID?
        if !matched.isEmpty {
            let playlist = library.createPlaylist(named: list.name, tracks: matched)
            playlistId = playlist.id
        }
        return ImportReport(
            name: list.name,
            playlistId: playlistId,
            matched: outcome.matched,
            total: list.tracks.count,
            skipped: list.skipped,
            errors: outcome.errors,
            notFound: outcome.results
                .filter { $0.status == .notFound }
                .map(\.source),
            truncated: list.tracks.count >= 100
        )
    }
}
