//
//  SmartShuffle.swift
//  Carmen — Phase 6: smart shuffle + radio picks.
//
//  Swift port of the web client's `frontend/src/player/smartShuffle.ts`,
//  itself a port of Spotless's `crates/core/src/smart/shuffle.rs` (the LMS
//  `balancedShuffle` / Spotify-2014 artist-spread method): group by primary
//  artist, spread each group evenly over the list with a random offset and
//  a little jitter (members of one artist are themselves spread by album
//  the same way), try several such orders and keep the one with the fewest
//  same-artist neighbours and the fewest recently played songs near the
//  top. Weighting comes only from on-device data (favorites + recents);
//  an empty library weighs 1 everywhere, i.e. the unweighted spread.
//
//  Pure functions, deterministic given a generator — the same rules as the
//  web client, so a queue shuffled on one client feels the same on the
//  other.
//

import Foundation

/// Three-state shuffle: off → plain shuffle → smart shuffle → off.
enum ShuffleMode: String, Codable, Sendable {
    case off
    case normal
    case smart

    /// The next mode when the button is tapped.
    func next() -> ShuffleMode {
        switch self {
        case .off: return .normal
        case .normal: return .smart
        case .smart: return .off
        }
    }

    /// Human label for accessibility labels and queue buttons.
    var label: String {
        switch self {
        case .off: return "Off"
        case .normal: return "Shuffle"
        case .smart: return "Smart shuffle"
        }
    }
}

enum SmartShuffle {
    /// Candidate orders tried by the fewer-repeats pass (Spotless: 10).
    static let candidates = 10
    /// Jitter width as a share of a group's step (Spotless: 0.2).
    static let jitter = 0.2

    /// Primary artist, normalized for grouping (never the display string).
    /// The artist id is the key when the payload carries one — two
    /// same-named artists stay distinct; otherwise the normalized name.
    static func primaryArtist(of track: Track) -> String {
        if let id = track.artists.first?.id, !id.isEmpty {
            return "id:\(id)"
        }
        let name = track.artists.first?.name ?? ""
        let trimmed = name.trimmingCharacters(in: .whitespaces)
        return trimmed.isEmpty ? "unknown artist" : trimmed.lowercased()
    }

    /// Album, normalized for the within-artist sub-spread.
    static func album(of track: Track) -> String {
        track.albumName.trimmingCharacters(in: .whitespaces).lowercased()
    }

    /// Weight of one track: 1 by default, +2 for a favorite, +1 when it is
    /// among the 10 most recent plays, +0.5 when it is anywhere in recents.
    /// Weighting tilts the order — it never starves a song out of it.
    static func weight(of track: Track, favorites: Set<String>, recents: [String]) -> Double {
        var weight = 1.0
        if favorites.contains(track.videoId) { weight += 2 }
        if let index = recents.firstIndex(of: track.videoId) {
            weight += index < 10 ? 1 : 0.5
        }
        return weight
    }

    /// Smart-shuffle a list: the balanced spread, tried 10 times with the
    /// lowest-penalty order kept. Every input track appears exactly once.
    static func order(
        _ tracks: [Track], favorites: Set<String>, recents: [String]
    ) -> [Track] {
        var generator = SystemRandomNumberGenerator()
        return order(tracks, favorites: favorites, recents: recents, using: &generator)
    }

    static func order(
        _ tracks: [Track], favorites: Set<String>, recents: [String],
        using generator: inout some RandomNumberGenerator
    ) -> [Track] {
        guard tracks.count > 1 else { return tracks }
        var best: [Track]?
        var bestScore = Double.infinity
        for _ in 0..<candidates {
            var order = balanced(
                tracks, group: primaryArtist, sub: album, using: &generator)
            fixAdjacent(&order, key: primaryArtist)
            let score = penalty(order, favorites: favorites, recents: recents)
            if score < bestScore {
                bestScore = score
                best = order
            }
        }
        return best ?? tracks
    }

    /// Weighted next pick from a candidate pool (queue advance in smart
    /// mode, and the radio station's per-track pick): played songs are
    /// excluded while any fresh candidate exists, the last artist is
    /// skipped while any other artist exists, then the pick is a weighted
    /// draw — a favorite weighs 3–4× an unplayed song, so liked songs come
    /// up more often but every candidate can still be picked. Nil for an
    /// empty pool.
    static func pickNext(
        from candidates: [Track], playedIds: Set<String>, lastArtist: String?,
        favorites: Set<String>, recents: [String]
    ) -> Track? {
        var generator = SystemRandomNumberGenerator()
        return pickNext(
            from: candidates, playedIds: playedIds, lastArtist: lastArtist,
            favorites: favorites, recents: recents, using: &generator)
    }

    static func pickNext(
        from candidates: [Track], playedIds: Set<String>, lastArtist: String?,
        favorites: Set<String>, recents: [String],
        using generator: inout some RandomNumberGenerator
    ) -> Track? {
        guard !candidates.isEmpty else { return nil }
        var pool = candidates.filter { !playedIds.contains($0.videoId) }
        if pool.isEmpty { pool = candidates }
        if let lastArtist, !lastArtist.isEmpty {
            let otherArtist = pool.filter { primaryArtist(of: $0) != lastArtist }
            if !otherArtist.isEmpty { pool = otherArtist }
        }
        let total = pool.reduce(0.0) {
            $0 + weight(of: $1, favorites: favorites, recents: recents)
        }
        var draw = Double.random(in: 0..<total, using: &generator)
        for track in pool {
            draw -= weight(of: track, favorites: favorites, recents: recents)
            if draw <= 0 { return track }
        }
        return pool.last
    }

    /// The radio station's per-track pick — the same rule as a smart next
    /// pick. The station itself is just this pick repeated: each track's
    /// related songs are the next pool.
    static func pickRadioNext(
        from candidates: [Track], playedIds: Set<String>, lastArtist: String?,
        favorites: Set<String>, recents: [String]
    ) -> Track? {
        pickNext(
            from: candidates, playedIds: playedIds, lastArtist: lastArtist,
            favorites: favorites, recents: recents)
    }

    /// Restore the plain order after shuffle is turned off: the queue is
    /// re-sorted by the snapshot taken when shuffle was enabled. Tracks
    /// added while shuffled (not in the snapshot) keep their relative
    /// order at the end; tracks removed while shuffled are simply gone.
    static func restorePlainOrder(_ queue: [Track], snapshotIds: [String]) -> [Track] {
        let rank = Dictionary(
            uniqueKeysWithValues: snapshotIds.enumerated().map { ($1, $0) })
        let known = queue.filter { rank[$0.videoId] != nil }
            .sorted { (rank[$0.videoId] ?? 0) < (rank[$1.videoId] ?? 0) }
        let added = queue.filter { rank[$0.videoId] == nil }
        return known + added
    }

    // MARK: - Internals (the Spotless port)

    /// LMS `balancedShuffle`: spread each group evenly over the list — a
    /// group of `k` in a list of `n` lands at `offset + i * n/k + jitter`
    /// with a random offset in `[0, n/k)`. Inside a group the members are
    /// themselves spread by `sub` (albums).
    static func balanced(
        _ items: [Track], group: (Track) -> String, sub: ((Track) -> String)?,
        using generator: inout some RandomNumberGenerator
    ) -> [Track] {
        let n = items.count
        guard n > 1 else { return items }
        var groups: [String: [Track]] = [:]
        var groupOrder: [String] = []
        for item in items {
            let key = group(item)
            if groups[key] == nil {
                groups[key] = []
                groupOrder.append(key)
            }
            groups[key]?.append(item)
        }
        var positioned: [(item: Track, pos: Double)] = []
        for key in groupOrder {
            guard let members = groups[key] else { continue }
            let ordered: [Track]
            if let sub {
                ordered = balanced(members, group: sub, sub: nil, using: &generator)
            } else {
                ordered = members.shuffled(using: &generator)
            }
            let k = ordered.count
            let step = Double(n) / Double(k)
            let offset = Double.random(in: 0..<step, using: &generator)
            for (i, item) in ordered.enumerated() {
                let roll = Double.random(in: 0..<1, using: &generator)
                let jitterValue = (roll - 0.5) * step * jitter
                positioned.append(
                    (item: item, pos: offset + Double(i) * step + jitterValue))
            }
        }
        positioned.sort { $0.pos < $1.pos }
        return positioned.map(\.item)
    }

    /// Best-effort repair for a same-artist adjacency: swap the second
    /// song with the next later song by a different artist (or, failing
    /// that, an earlier one).
    static func fixAdjacent(_ order: inout [Track], key: (Track) -> String) {
        guard order.count > 1 else { return }
        for i in 0..<(order.count - 1) {
            guard key(order[i]) == key(order[i + 1]) else { continue }
            var swap = -1
            for j in (i + 2)..<order.count where key(order[j]) != key(order[i]) {
                swap = j
                break
            }
            if swap == -1 {
                for j in 0..<i where key(order[j]) != key(order[i]) {
                    swap = j
                    break
                }
            }
            if swap != -1 {
                order.swapAt(i + 1, swap)
            }
        }
    }

    /// Penalty of one candidate order (lower wins): same-artist neighbours
    /// cost 10 each, a recently played song in the first third costs 5,
    /// and every unit of weight in the first half *subtracts* 1, so
    /// favorites and recent plays drift toward the front.
    static func penalty(_ order: [Track], favorites: Set<String>, recents: [String]) -> Double {
        var score = 0.0
        let firstThird = max(1, order.count / 3)
        let firstHalf = (order.count + 1) / 2
        for (index, track) in order.enumerated() {
            if index + 1 < order.count, primaryArtist(of: track) == primaryArtist(of: order[index + 1]) {
                score += 10
            }
            if index < firstThird, recents.contains(track.videoId) { score += 5 }
            if index < firstHalf {
                let trackWeight = weight(
                    of: track, favorites: favorites, recents: recents)
                score -= trackWeight - 1
            }
        }
        return score
    }
}
