//
//  LyricsView.swift
//  Carmen — the lyrics panel shown inside the Now Playing screen.
//
//  Apple-Music-style karaoke: the current line is bold rounded white and
//  sharp, every other line sits blurred and dimmed around it, and the swap
//  rides a spring. Lines auto-scroll with the playhead and seek on tap
//  (same as the web client); `♪` instrumental rows stay quiet. Providers
//  that only gave plain text render as a scrollable paragraph with the
//  source credited underneath.
//

import SwiftUI

struct LyricsView: View {
    @Environment(Player.self) private var player
    @Environment(SettingsStore.self) private var settings

    /// Latin reading per synced line, parallel to `player.lyrics?.synced`
    /// — refreshed when the lyrics or the setting change, never per
    /// playhead tick (the romanization itself is cheap, but there is no
    /// reason to redo a whole song sixty times a second).
    @State private var romanizedLines: [String?] = []

    /// Whether this song has anything to romanize — the quick toggle's gate.
    private var hasRomanizable: Bool {
        guard let lyrics = player.lyrics else { return false }
        let synced = lyrics.synced?.map { $0.text }.joined(separator: "\n") ?? ""
        return Romanize.hasRomanizableScript(synced + (lyrics.plainText ?? ""))
    }

    var body: some View {
        VStack(spacing: 0) {
            if hasRomanizable {
                romanizedToggle
            }
            Group {
                if player.lyricsLoading {
                    ProgressView()
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let lyrics = player.lyrics {
                    if lyrics.hasSyncedLines, let lines = lyrics.synced {
                        syncedBody(lines)
                    } else if let plain = lyrics.plainText {
                        unsyncedBody(plain, source: lyrics.source)
                    } else {
                        unavailable
                    }
                } else {
                    unavailable
                }
            }
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 8)
        .onAppear {
            refreshRomanized(for: player.lyrics)
        }
        .onChange(of: player.lyrics) { _, newLyrics in
            refreshRomanized(for: newLyrics)
        }
        .onChange(of: settings.romanizedLyrics) { _, _ in
            refreshRomanized(for: player.lyrics)
        }
    }

    /// The quick toggle — the same setting as Settings → Lyrics →
    /// Romanized lyrics, here so it flips mid-song.
    private var romanizedToggle: some View {
        HStack {
            Spacer()
            Button {
                settings.romanizedLyrics.toggle()
            } label: {
                Text("Romanized")
                    .font(.caption.weight(.semibold))
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(
                        settings.romanizedLyrics
                            ? Color.carmen.opacity(0.25)
                            : Color.white.opacity(0.08)
                    )
                    .foregroundStyle(
                        settings.romanizedLyrics
                            ? Color.carmen
                            : Color.secondary
                    )
                    .clipShape(Capsule())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Romanized lyrics")
        }
        .padding(.bottom, 4)
    }

    private func refreshRomanized(for lyrics: Lyrics?) {
        guard settings.romanizedLyrics,
            let synced = lyrics?.synced
        else {
            romanizedLines = []
            return
        }
        romanizedLines = Romanize.romanizeSongLines(synced.map { $0.text })
    }

    private var unavailable: some View {
        VStack(spacing: 8) {
            Image(systemName: "quote.opening")
                .font(.title2)
                .foregroundStyle(.secondary)
            Text("No lyrics available")
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: Synced

    /// The spring the active line swaps on — one value so the call site
    /// stays short.
    private var rowSpring: Animation {
        .spring(response: 0.38, dampingFraction: 0.82)
    }

    /// Apple-Music-style karaoke: the current line is bold, rounded, pure
    /// white and sharp; every other line sits blurred and dimmed around it,
    /// and the swap between them rides a spring. Tap any line to seek there.
    private func syncedBody(_ lines: [Lyrics.Line]) -> some View {
        // The active *vocal* line — filler (`♪`) rows never get highlighted.
        let elapsedMs = Int(player.currentTime * 1000)
        let activeIndex = player.lyrics?.vocalLineIndex(atMs: elapsedMs)

        return ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 18) {
                    ForEach(Array(lines.enumerated()), id: \.offset) { index, line in
                        let isActive = index == activeIndex

                        Button {
                            player.seek(to: Double(line.timeMs) / 1000)
                        } label: {
                            syncedRowLabel(
                                line: line,
                                isActive: isActive,
                                reading: romanizedLine(at: index)
                            )
                            .id(index)
                            // The line in the spotlight is crisp; the rest
                            // fall out of focus, softly.
                            .blur(radius: isActive ? 0 : 1.6)
                            .scaleEffect(isActive ? 1 : 0.97, anchor: .leading)
                            .shadow(
                                color: .black.opacity(isActive ? 0.35 : 0),
                                radius: 8,
                                y: 2
                            )
                            .opacity(line.isFiller && !isActive ? 0.35 : 1)
                            .animation(rowSpring, value: isActive)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.vertical, 8)
            }
            .scrollDismissesKeyboard(.immediately)
            .onChange(of: activeIndex) { _, newIndex in
                guard let newIndex else { return }
                withAnimation(.spring(response: 0.4, dampingFraction: 0.85)) {
                    proxy.scrollTo(newIndex, anchor: .center)
                }
            }
            .onAppear {
                if let activeIndex {
                    proxy.scrollTo(activeIndex, anchor: .center)
                }
            }
        }
    }

    // MARK: Unsynced

    /// One synced row: the line, with its Latin reading under it when it
    /// has one (Spotless shows it the same way). With the setting off
    /// there is no second row — the VStack holds one child and lays out
    /// exactly as the old Text did.
    private func syncedRowLabel(
        line: Lyrics.Line,
        isActive: Bool,
        reading: String?
    ) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(line.text.isEmpty ? "♪" : line.text)
                .font(
                    .system(
                        size: isActive ? 28 : 20,
                        weight: isActive ? .bold : .semibold,
                        design: .rounded
                    )
                )
                .foregroundStyle(
                    isActive ? Color.white : Color.white.opacity(0.4)
                )
                .lineLimit(2)
                .multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, alignment: .leading)
            if let reading, !reading.isEmpty {
                Text(reading)
                    .font(
                        .system(
                            size: isActive ? 17 : 14,
                            weight: .semibold,
                            design: .rounded
                        )
                    )
                    .foregroundStyle(
                        isActive
                            ? Color.white.opacity(0.75)
                            : Color.white.opacity(0.3)
                    )
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    /// The cached reading for one synced line, or `nil` when the setting
    /// is off or the line needs none.
    private func romanizedLine(at index: Int) -> String? {
        guard romanizedLines.indices.contains(index) else { return nil }
        return romanizedLines[index]
    }

    /// The cached reading for one plain-text line, or `nil` when the line
    /// needs none.
    private func reading(at index: Int, in readings: [String?]) -> String? {
        guard readings.indices.contains(index) else { return nil }
        return readings[index]
    }

    /// One plain-text line with its Latin reading under it.
    private func plainLyricRow(line: String, reading: String?) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(line)
                .font(.title3)
                .lineSpacing(6)
                .frame(maxWidth: .infinity, alignment: .leading)
            if let reading, !reading.isEmpty {
                Text(reading)
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    private func unsyncedBody(_ plain: String, source: String?) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if settings.romanizedLyrics {
                    // Romanized on: each line keeps its original, with the
                    // reading under it. Off: the plain paragraph below,
                    // byte-for-byte the old render.
                    let lines = plain.components(separatedBy: "\n")
                    let readings = Romanize.romanizeSongLines(lines)
                    let enumerated = Array(lines.enumerated())
                    ForEach(enumerated, id: \.offset) { index, line in
                        plainLyricRow(
                            line: line,
                            reading: reading(at: index, in: readings)
                        )
                    }
                } else {
                    Text(plain)
                        .font(.title3)
                        .lineSpacing(6)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                if let source, !source.isEmpty {
                    Text("Lyrics: \(source)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            .padding(.vertical, 8)
        }
    }
}
