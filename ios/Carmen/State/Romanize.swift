//
//  Romanize.swift
//  Carmen — romanized lyrics, computed on device, fully offline.
//
//  Port of Spotless's `romanize.rs` (GPL-3.0) and of the web client's
//  `frontend/src/utils/romanize.ts`, so both apps read the same way:
//  Korean is Revised Romanization with the sound changes at syllable
//  boundaries (pure tables, ports exactly); Chinese is Hanyu Pinyin with
//  tone marks from the bundled phrase + per-character tables in
//  `RomanizeData`; Japanese is kana → romaji (Hepburn without macrons).
//
//  The native route was investigated first and rejected with evidence:
//  `StringTransform.toLatin` reads Japanese kanji with *Mandarin* readings
//  (`君の名は` → "jūnno míngha"), drops Korean liaison (`좋아해` → "joh-ahae",
//  `한국말` → "hangugmal") and misses Chinese phrase readings (`了解` → "le
//  jiě", `音乐` → "yīn lè") — verified against the Linux toolchain's ICU,
//  which backs the same transforms. Apple's `Mandarin-Latin` transform is
//  not even present in that ICU. The table port is deterministic on both
//  platforms instead of depending on the OS's transliterator.
//
//  Honest limits, same as the web client: a line holding kanji stays
//  exactly as written (a dictionary is the only way to read kanji, and
//  there is no shippable offline one), particles read as written (`は`
//  "ha", not "wa"), and Cyrillic / Greek / Georgian / Armenian stay as
//  written — this port does not ship Spotless's `any_ascii` tables.
//

import Foundation

/// Romanized readings for lyrics lines. Pure functions; the Chinese
/// tables parse once, lazily, on first use.
enum Romanize {
    /// True when the text holds any kana, hanzi/kanji or hangul.
    static func hasRomanizableScript(_ text: String) -> Bool {
        text.unicodeScalars.contains { scalar in
            switch scalar.value {
            case 0x3040...0x30FF, 0x31F0...0x31FF, 0x3400...0x4DBF,
                0x4E00...0x9FFF, 0xF900...0xFAFF, 0xAC00...0xD7A3:
                return true
            default:
                return false
            }
        }
    }

    /// Kanji alone cannot tell Japanese from Chinese, kana can, so the
    /// whole song decides and a kanji-only line in a Japanese song stays
    /// Japanese. Japanese prose runs well over half kana, so a tenth is a
    /// safe floor, and it keeps a Chinese song with one stylised の Chinese.
    static func isJapaneseSong(_ text: String) -> Bool {
        var kana = 0
        var han = 0
        for scalar in text.unicodeScalars {
            if isKana(scalar) {
                kana += 1
            } else if scriptClass(scalar) == .cjk {
                han += 1
            }
        }
        return kana > 0 && kana * 10 >= han
    }

    /// A whole song's lines, romanized — or `nil` per line when the line
    /// needs no reading (already Latin, or identical after romanization),
    /// so the UI can leave it exactly as it is. A Japanese line in a
    /// mostly Korean song (a J-version verse) is still Japanese.
    static func romanizeSongLines(_ lines: [String]) -> [String?] {
        let songJapanese = isJapaneseSong(lines.joined())
        return lines.map { line in
            let japanese = songJapanese || line.unicodeScalars.contains(where: isKana)
            let romanized = romanizeLine(line, japanese: japanese)
            return romanized == line ? nil : romanized
        }
    }

    /// One line, romanized — or the line itself when nothing in it changes.
    static func romanizeLine(_ line: String, japanese: Bool) -> String {
        let scalars = Array(line.unicodeScalars)
        var out = ""
        var i = 0
        while i < scalars.count {
            let cls = scriptClass(scalars[i])
            let start = i
            while i < scalars.count && scriptClass(scalars[i]) == cls {
                i += 1
            }
            let run = Array(scalars[start..<i])
            let piece: String
            switch cls {
            case .keep:
                piece = String(String.UnicodeScalarView(run))
            case .punct:
                piece = punct(run)
            case .hangul:
                piece = korean(run)
            case .cjk:
                piece = japanese ? japaneseRun(run) : chinese(run)
            }
            // A script change with no space in the source ("Baby愛してる",
            // "你好，世界") still needs one in Latin, or the words run together.
            if let last = out.last,
                last.isLetter || last.isNumber || ",.!?;:".contains(last),
                let first = piece.first, first.isLetter || first.isNumber
            {
                out += " "
            }
            out += piece
        }
        return out
    }

    // MARK: - Script classes

    private enum ScriptClass {
        /// Latin, digits, spaces, anything this does not touch.
        case keep
        /// Kana and Han. Japanese or Chinese depending on the song.
        case cjk
        case hangul
        /// CJK and full-width punctuation: `、` → `,`.
        case punct
    }

    private static func isKana(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.value {
        case 0x3040...0x30FF, 0x31F0...0x31FF: return true
        default: return false
        }
    }

    private static func isKanji(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.value {
        case 0x3400...0x4DBF, 0x4E00...0x9FFF, 0xF900...0xFAFF: return true
        default: return false
        }
    }

    private static func scriptClass(_ scalar: Unicode.Scalar) -> ScriptClass {
        switch scalar.value {
        case 0x3040...0x30FA, 0x30FC...0x30FF, 0x31F0...0x31FF, 0x3005...0x3006,
            0x3400...0x4DBF, 0x4E00...0x9FFF, 0xF900...0xFAFF:
            return .cjk
        case 0xAC00...0xD7A3:
            return .hangul
        case 0x3000...0x303F, 0x30FB, 0xFF00...0xFFEF:
            return .punct
        default:
            return .keep
        }
    }

    // MARK: - Chinese

    /// Phrase table (`RomanizeData.zhPhrases`) + per-character fallbacks.
    private struct ZhData {
        var phrases: [String: String]
        var chars: [String: String]
        var longest: Int
    }

    private static let zhData: ZhData = {
        var phrases: [String: String] = [:]
        var longest = 1
        for line in RomanizeData.zhPhrases.split(separator: "\n") {
            guard let tab = line.firstIndex(of: "\t") else { continue }
            let phrase = String(line[line.startIndex..<tab])
            phrases[phrase] = String(line[line.index(after: tab)...])
            longest = max(longest, phrase.count)
        }
        var chars: [String: String] = [:]
        for line in RomanizeData.zhChars.split(separator: "\n") {
            guard let tab = line.firstIndex(of: "\t") else { continue }
            let char = String(line[line.startIndex..<tab])
            chars[char] = String(line[line.index(after: tab)...])
        }
        return ZhData(phrases: phrases, chars: chars, longest: longest)
    }()

    /// Hanyu Pinyin with tone marks, one syllable per character: the
    /// longest phrase in the table that starts here, else the character's
    /// own reading.
    private static func chinese(_ run: [Unicode.Scalar]) -> String {
        let text = String(String.UnicodeScalarView(run))
        let chars = Array(text)
        var syllables: [String] = []
        var i = 0
        while i < chars.count {
            var hit: (n: Int, reading: String)?
            let maxN = min(zhData.longest, chars.count - i)
            if maxN >= 2 {
                for n in (2...maxN).reversed() {
                    let word = String(chars[i..<(i + n)])
                    if let reading = zhData.phrases[word] {
                        hit = (n, reading)
                        break
                    }
                }
            }
            if let hit {
                let words = hit.reading.split(separator: " ").map(String.init)
                syllables.append(contentsOf: words)
                i += hit.n
                continue
            }
            let ch = String(chars[i])
            syllables.append(zhData.chars[ch] ?? ch)
            i += 1
        }
        return syllables.joined(separator: " ")
    }

    // MARK: - Japanese

    /// Loanword kana Spotless spells out by hand — the plain kana table
    /// would read them letter by letter (`フォ` "fuo", `ティ` "tei",
    /// `ヴ` "vo"). Same 31 entries as Spotless's `EXTENDED`.
    private static let extended: [(String, String)] = [
        ("ファ", "fa"), ("フィ", "fi"), ("フェ", "fe"),
        ("フォ", "fo"), ("フュ", "fyu"),
        ("ティ", "ti"), ("ディ", "di"), ("トゥ", "tu"),
        ("ドゥ", "du"), ("テュ", "tyu"), ("デュ", "dyu"),
        ("ウィ", "wi"), ("ウェ", "we"), ("ウォ", "wo"),
        ("ヴァ", "va"), ("ヴィ", "vi"), ("ヴェ", "ve"),
        ("ヴォ", "vo"), ("ヴュ", "vyu"),
        ("ツァ", "tsa"), ("ツィ", "tsi"), ("ツェ", "tse"),
        ("ツォ", "tso"), ("クァ", "kwa"), ("グァ", "gwa"),
        ("イェ", "ye"), ("スィ", "si"), ("ズィ", "zi"),
        ("クォ", "kwo"), ("グォ", "gwo"),
        ("ヴ", "vu"),
    ]

    /// Plain hiragana → Hepburn (katakana is the same table, shifted +0x60).
    private static let kana: [String: String] = [
        "あ": "a", "い": "i", "う": "u", "え": "e", "お": "o",
        "か": "ka", "き": "ki", "く": "ku", "け": "ke", "こ": "ko",
        "さ": "sa", "し": "shi", "す": "su", "せ": "se", "そ": "so",
        "た": "ta", "ち": "chi", "つ": "tsu", "て": "te", "と": "to",
        "な": "na", "に": "ni", "ぬ": "nu", "ね": "ne", "の": "no",
        "は": "ha", "ひ": "hi", "ふ": "fu", "へ": "he", "ほ": "ho",
        "ま": "ma", "み": "mi", "む": "mu", "め": "me", "も": "mo",
        "や": "ya", "ゆ": "yu", "よ": "yo",
        "ら": "ra", "り": "ri", "る": "ru", "れ": "re", "ろ": "ro",
        "わ": "wa", "を": "wo", "ん": "n",
        "が": "ga", "ぎ": "gi", "ぐ": "gu", "げ": "ge", "ご": "go",
        "ざ": "za", "じ": "ji", "ず": "zu", "ぜ": "ze", "ぞ": "zo",
        "だ": "da", "ぢ": "ji", "づ": "zu", "で": "de", "ど": "do",
        "ば": "ba", "び": "bi", "ぶ": "bu", "べ": "be", "ぼ": "bo",
        "ぱ": "pa", "ぴ": "pi", "ぷ": "pu", "ぺ": "pe", "ぽ": "po",
        "ぁ": "a", "ぃ": "i", "ぅ": "u", "ぇ": "e", "ぉ": "o",
        "ゃ": "ya", "ゅ": "yu", "ょ": "yo", "ゎ": "wa",
    ]

    /// Digraph bases: base kana + small ゃ/ゅ/ょ → the y-row reading.
    private static let digraph: [String: String] = [
        "き": "ky", "し": "sh", "ち": "ch", "に": "ny", "ひ": "hy",
        "み": "my", "り": "ry", "ぎ": "gy", "じ": "j", "ぢ": "j",
        "び": "by", "ぴ": "py",
    ]

    /// The vowel a small ゃ/ゅ/ょ contributes to its digraph (`しょ` "sho").
    private static let smallVowel: [String: String] = [
        "ゃ": "a", "ゅ": "u", "ょ": "o",
    ]

    /// Hiragana view of a kana scalar (katakana − 0x60); ー/ッ pass through.
    private static func toHiragana(_ scalar: Unicode.Scalar) -> Unicode.Scalar {
        switch scalar.value {
        case 0x30A1...0x30F6:
            return Unicode.Scalar(scalar.value - 0x60)!
        default:
            return scalar
        }
    }

    /// A CJK run: kana-only runs romanize; any run holding kanji stays
    /// exactly as written — without a dictionary there is no honest
    /// reading for it.
    private static func japaneseRun(_ run: [Unicode.Scalar]) -> String {
        for scalar in run where isKanji(scalar) {
            return String(String.UnicodeScalarView(run))
        }
        return kanaToRomaji(run)
    }

    /// One kana run (no kanji — checked by the caller) → Hepburn romaji.
    /// The run is tokenised into morae first — an extended loanword combo,
    /// a y-digraph, or a single kana, with the small tsu and the long-vowel
    /// mark kept as markers — and then joined, so a small tsu doubles the
    /// next consonant (`がっこう` "gakkou", `まっちゃ` "matcha") and a long
    /// mark repeats the previous vowel (`パーティー` "paatii").
    private static func kanaToRomaji(_ run: [Unicode.Scalar]) -> String {
        // Morae in order; "" marks a small tsu, "\u{1}" a long-vowel mark.
        var morae: [String] = []
        var i = 0
        while i < run.count {
            let scalar = run[i]
            let ch = String(scalar)
            if ch == "っ" || ch == "ッ" {
                morae.append("")
                i += 1
                continue
            }
            if ch == "ー" {
                morae.append("\u{1}")
                i += 1
                continue
            }
            // Extended loanword combos match on the katakana form.
            let pair = String(String.UnicodeScalarView(run[i..<min(i + 2, run.count)]))
            if let match = extended.first(where: { pair.hasPrefix($0.0) }) {
                morae.append(match.1)
                i += match.0.count
                continue
            }
            let hira = String(toHiragana(scalar))
            if i + 1 < run.count {
                let small = String(toHiragana(run[i + 1]))
                if let base = digraph[hira], let vowel = smallVowel[small] {
                    morae.append(base + vowel)
                    i += 2
                    continue
                }
            }
            morae.append(kana[hira] ?? ch)
            i += 1
        }

        var out = ""
        for j in morae.indices {
            let mora = morae[j]
            if mora.isEmpty {
                // Small tsu: double the next mora's consonant — except `ch`,
                // which takes a `t` (`まっちゃ` "matcha", `いっち` "itchi").
                let next = morae.indices.contains(j + 1) ? morae[j + 1] : nil
                if let next, !next.isEmpty, next != "\u{1}" {
                    out += next.hasPrefix("ch") ? "t" : String(next.first!)
                }
                continue
            }
            if mora == "\u{1}" {
                // Long-vowel mark: repeat the last vowel written.
                for k in out.indices.reversed() where "aeiou".contains(out[k]) {
                    out.append(out[k])
                    break
                }
                continue
            }
            if mora == "n" {
                // ん before a vowel or a y-row mora is written `n'`
                // (`しんよう` "shin'you") so it cannot be read as the next
                // syllable's onset.
                let next = morae.indices.contains(j + 1) ? morae[j + 1] : nil
                let vowelOrY =
                    next.flatMap { $0.first }
                        .map { "aeiou".contains($0) || $0 == "y" } ?? false
                if vowelOrY {
                    out += "n'"
                    continue
                }
            }
            out += mora
        }
        return out
    }

    // MARK: - Korean

    private static let initial: [String] = [
        "g", "kk", "n", "d", "tt", "r", "m", "b", "pp", "s", "ss", "", "j", "jj", "ch", "k",
        "t", "p", "h",
    ]
    private static let medial: [String] = [
        "a", "ae", "ya", "yae", "eo", "e", "yeo", "ye", "o", "wa", "wae", "oe", "yo", "u",
        "wo", "we", "wi", "yu", "eu", "ui", "i",
    ]

    /// What a final sounds like before a consonant or at the end of a word.
    private static let coda: [String] = [
        "", "k", "k", "k", "n", "n", "n", "t", "l", "k", "m", "l", "l", "l", "p", "l", "m",
        "p", "p", "t", "t", "ng", "t", "t", "k", "t", "p", "t",
    ]

    /// A final carried over onto a following vowel: (what stays, what moves).
    private static let liaison: [(String, String)] = [
        ("", ""), ("", "g"), ("", "kk"), ("k", "s"), ("", "n"), ("n", "j"), ("", "n"),
        ("", "d"), ("", "r"), ("l", "g"), ("l", "m"), ("l", "b"), ("l", "s"), ("l", "t"),
        ("l", "p"), ("", "r"), ("", "m"), ("", "b"), ("p", "s"), ("", "s"), ("", "ss"),
        ("ng", ""), ("", "j"), ("", "ch"), ("", "k"), ("", "t"), ("", "p"), ("", ""),
    ]

    /// The sounds at one syllable boundary: the romanized final of the
    /// first syllable and the initial of the second, after liaison,
    /// aspiration, nasalisation and the ㄹ rules. Tensing is not written
    /// in Revised Romanization, so it is not modelled.
    private static func link(fin: Int, ini: Int, nextMedial: Int) -> (String, String) {
        // Final / initial indices — see Spotless's `romanize.rs`.
        let fG = 1
        let fNH = 6
        let fD = 7
        let fLG = 9
        let fLH = 15
        let fB = 17
        let fJ = 22
        let fT = 25
        let fH = 27
        let iG = 0
        let iN = 2
        let iD = 3
        let iR = 5
        let iM = 6
        let iSilent = 11
        let iJ = 12
        let iH = 18
        if ini == iSilent {
            // ㄷ/ㅌ before 이 palatalise: 같이 "gachi", 굳이 "guji".
            if fin == fD && nextMedial == 20 { return ("", "j") }
            if fin == fT && nextMedial == 20 { return ("", "ch") }
            return liaison[fin]
        }
        // ㅎ next to ㄱ/ㄷ/ㅈ/ㅂ aspirates it: 이렇게 "ireoke", 막혀 "makyeo".
        let aspiratedPair =
            (fin == fH || fin == fNH || fin == fLH)
                && (ini == iG || ini == iD || ini == iJ)
        if aspiratedPair {
            let rest = fin == fNH ? "n" : fin == fLH ? "l" : ""
            let aspirated = ini == iG ? "k" : ini == iD ? "t" : "ch"
            return (rest, aspirated)
        }
        if fin == fH && ini == iN { return ("n", "n") }
        if (fin == fG || fin == fLG) && ini == iH { return ("", "k") }
        if fin == fD && ini == iH { return ("", "t") }
        if fin == fB && ini == iH { return ("", "p") }
        if fin == fJ && ini == iH { return ("", "ch") }
        let codaSound = fin == fLG && ini == iG ? "l" : coda[fin]
        if codaSound == "k" && (ini == iN || ini == iM) { return ("ng", initial[ini]) }
        if codaSound == "t" && (ini == iN || ini == iM) { return ("n", initial[ini]) }
        if codaSound == "p" && (ini == iN || ini == iM) { return ("m", initial[ini]) }
        if (codaSound == "n" || codaSound == "l") && ini == iR { return ("l", "l") }
        if codaSound == "l" && ini == iN { return ("l", "l") }
        if (codaSound == "m" || codaSound == "ng") && ini == iR { return (codaSound, "n") }
        if codaSound == "k" && ini == iR { return ("ng", "n") }
        if codaSound == "p" && ini == iR { return ("m", "n") }
        if codaSound == "t" && ini == iR { return ("n", "n") }
        return (codaSound, initial[ini])
    }

    /// One run of Hangul syllables, which is one word: the source puts
    /// spaces between words, and Revised Romanization applies the sound
    /// changes inside a word only.
    private static func korean(_ run: [Unicode.Scalar]) -> String {
        let syl: [(Int, Int, Int)] = run.map { scalar in
            let s = Int(scalar.value) - 0xAC00
            return (s / 588, (s % 588) / 28, s % 28)
        }
        var out = ""
        var onset = initial[syl[0].0]
        for (index, syllable) in syl.enumerated() {
            let (_, med, fin) = syllable
            out += onset
            out += medial[med]
            let next = index + 1 < syl.count ? syl[index + 1] : nil
            let linked = next.map { link(fin: fin, ini: $0.0, nextMedial: $0.1) }
            let (codaSound, nextOnset) = linked ?? (coda[fin], "")
            out += codaSound
            onset = nextOnset
        }
        return out
    }

    // MARK: - Full-width punctuation

    /// Full-width punctuation → its ASCII self (`、` → `,`).
    private static func punct(_ run: [Unicode.Scalar]) -> String {
        var out = ""
        for scalar in run {
            let ch = String(scalar)
            if (0xFF01...0xFF5E).contains(scalar.value) {
                out += String(Unicode.Scalar(scalar.value - 0xFEE0)!)
            } else if ch == "、" {
                out += ","
            } else if ch == "。" {
                out += "."
            } else if ch == "・" {
                out += " "
            } else if ch == "「" || ch == "」" || ch == "『" || ch == "』" {
                out += "\""
            } else if ch == "〜" || ch == "～" {
                out += "~"
            } else if ch == "…" {
                out += "..."
            } else if ch == "　" {
                out += " "
            } else {
                out += ch
            }
        }
        return out
    }
}
