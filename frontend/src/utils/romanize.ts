/**
 * Romanized lyrics — a Latin-script reading under each line of a song in a
 * script the listener may not read. Port of Spotless's `romanize.rs`
 * (`crates/core/src/romanize.rs`, GPL-3.0 — Carmen's use of it is already
 * flagged to Rayyan), adapted to what can run offline in a browser with no
 * dictionary and no network call:
 *
 * - **Korean:** Revised Romanization, with the sound changes at syllable
 *   boundaries applied — the algorithm is pure tables, so it ports exactly
 *   (Spotless's `korean()`, `link()`, `CODA`, `LIAISON`).
 * - **Chinese:** Hanyu Pinyin with tone marks, one syllable per character,
 *   words read as words from Spotless's phrase table
 *   (`romanizeZhPhrases.txt`, ~230 KB, cut from pypinyin 0.55) with a
 *   longest match; a character with no phrase hit falls back to its own
 *   most-common reading from `romanizeZhChars.txt` (pypinyin 0.55
 *   `PINYIN_DICT`, the same source the Rust `pinyin` crate is built from).
 *   Both tables are bundled text, parsed once on first use — no network.
 * - **Japanese:** kana → romaji (Hepburn without macrons, the way Apple
 *   spells it: `shou`, `ijou`), including the loanword combos Spotless
 *   spells out (`フォ` "fo", `ティ` "ti", `ヴァ` "va"). **Kanji is the
 *   honest limit: a dictionary is the only way to read kanji, and there is
 *   no offline dictionary of a shippable size for the web — so a line that
 *   contains any kanji is left exactly as written, the same rule Spotless
 *   itself applies on iOS** (its `romanize-ja` feature is off there).
 *   Kana-only lines romanize; particles read as written (`は` "ha", not
 *   "wa") because telling the particle from the syllable needs a parser.
 * - **Cyrillic / Greek / Georgian / Armenian:** Spotless covers these with
 *   `any_ascii`; this port does not ship that table, so those lines stay as
 *   written rather than being guessed at.
 *
 * Deliberately not covered, for the same reason Spotless gives: the Indic
 * scripts, Thai and the abjads (Arabic, Hebrew) — a transliteration that
 * drops pronounced vowels reads nothing like the song, and a wrong reading
 * is worse than none.
 *
 * The data tables live in their own dynamic-import chunk: `LyricsView`
 * imports this module only when the "Romanized lyrics" setting is on and
 * the song has something to romanize, so a listener who never turns it on
 * never downloads the ~600 KB of tables.
 */
import phrasesRaw from './romanizeZhPhrases.txt?raw';
import charsRaw from './romanizeZhChars.txt?raw';

/** True when the text holds any kana, hanzi/kanji or hangul. */
export function hasRomanizableScript(text: string): boolean {
  return /[\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7a3]/.test(
    text,
  );
}

const ScriptClass = {
  /** Latin, digits, spaces, anything this does not touch. */
  Keep: 0,
  /** Kana and Han. Japanese or Chinese depending on the song. */
  Cjk: 1,
  Hangul: 2,
  /** CJK and full-width punctuation: `、` → `,`. */
  Punct: 3,
} as const;
type ScriptClass = (typeof ScriptClass)[keyof typeof ScriptClass];

function classOf(ch: string): ScriptClass {
  const code = ch.codePointAt(0) ?? 0;
  if (
    (code >= 0x3040 && code <= 0x30fa) ||
    (code >= 0x30fc && code <= 0x30ff) ||
    (code >= 0x31f0 && code <= 0x31ff) ||
    (code >= 0x3005 && code <= 0x3006)
  ) {
    return ScriptClass.Cjk;
  }
  if ((code >= 0x3400 && code <= 0x4dbf) || (code >= 0x4e00 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff)) {
    return ScriptClass.Cjk;
  }
  if (code >= 0xac00 && code <= 0xd7a3) return ScriptClass.Hangul;
  if ((code >= 0x3000 && code <= 0x303f) || code === 0x30fb || (code >= 0xff00 && code <= 0xffef)) {
    return ScriptClass.Punct;
  }
  return ScriptClass.Keep;
}

function isKana(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0;
  return (code >= 0x3040 && code <= 0x30ff) || (code >= 0x31f0 && code <= 0x31ff);
}

function isKanji(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0;
  return (code >= 0x3400 && code <= 0x4dbf) || (code >= 0x4e00 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff);
}

/**
 * Kanji alone cannot tell Japanese from Chinese, kana can, so the whole
 * song decides and a kanji-only line in a Japanese song stays Japanese.
 * Japanese prose runs well over half kana, so a tenth is a safe floor, and
 * it keeps a Chinese song with one stylised の Chinese.
 */
export function isJapaneseSong(text: string): boolean {
  let kana = 0;
  let han = 0;
  for (const ch of text) {
    if (isKana(ch)) kana += 1;
    else if (classOf(ch) === ScriptClass.Cjk && !isKana(ch)) han += 1;
  }
  return kana > 0 && kana * 10 >= han;
}

// --- Chinese ----------------------------------------------------------------

/** Phrase table (`romanizeZhPhrases.txt`) + per-character fallbacks. */
interface ZhData {
  phrases: Map<string, string>;
  chars: Map<string, string>;
  longest: number;
}

let zhData: ZhData | null = null;

function loadZhData(): ZhData {
  if (zhData) return zhData;
  const phrases = new Map<string, string>();
  let longest = 1;
  for (const line of phrasesRaw.split('\n')) {
    if (!line) continue;
    const tab = line.indexOf('\t');
    if (tab <= 0) continue;
    const phrase = line.slice(0, tab);
    phrases.set(phrase, line.slice(tab + 1));
    longest = Math.max(longest, [...phrase].length);
  }
  const chars = new Map<string, string>();
  for (const line of charsRaw.split('\n')) {
    if (!line) continue;
    const tab = line.indexOf('\t');
    if (tab <= 0) continue;
    chars.set(line.slice(0, tab), line.slice(tab + 1));
  }
  zhData = { phrases, chars, longest };
  return zhData;
}

/**
 * Hanyu Pinyin with tone marks, one syllable per character: the longest
 * phrase in the table that starts here, else the character's own reading.
 */
function chinese(run: string): string {
  const { phrases, chars, longest } = loadZhData();
  const runChars = [...run];
  const syllables: string[] = [];
  let i = 0;
  while (i < runChars.length) {
    let hit: { n: number; reading: string } | null = null;
    for (let n = Math.min(longest, runChars.length - i); n >= 2; n -= 1) {
      const word = runChars.slice(i, i + n).join('');
      const reading = phrases.get(word);
      if (reading !== undefined) {
        hit = { n, reading };
        break;
      }
    }
    if (hit) {
      syllables.push(...hit.reading.split(' '));
      i += hit.n;
      continue;
    }
    const ch = runChars[i];
    syllables.push(chars.get(ch) ?? ch);
    i += 1;
  }
  return syllables.join(' ');
}

// --- Japanese ---------------------------------------------------------------

/**
 * Loanword kana Spotless spells out by hand — the plain kana table below
 * would read them letter by letter (`フォ` "fuo", `ティ` "tei", `ヴ` "vo").
 * Same 31 entries as Spotless's `EXTENDED`.
 */
const EXTENDED: ReadonlyArray<readonly [string, string]> = [
  ['ファ', 'fa'],
  ['フィ', 'fi'],
  ['フェ', 'fe'],
  ['フォ', 'fo'],
  ['フュ', 'fyu'],
  ['ティ', 'ti'],
  ['ディ', 'di'],
  ['トゥ', 'tu'],
  ['ドゥ', 'du'],
  ['テュ', 'tyu'],
  ['デュ', 'dyu'],
  ['ウィ', 'wi'],
  ['ウェ', 'we'],
  ['ウォ', 'wo'],
  ['ヴァ', 'va'],
  ['ヴィ', 'vi'],
  ['ヴェ', 've'],
  ['ヴォ', 'vo'],
  ['ヴュ', 'vyu'],
  ['ツァ', 'tsa'],
  ['ツィ', 'tsi'],
  ['ツェ', 'tse'],
  ['ツォ', 'tso'],
  ['クァ', 'kwa'],
  ['グァ', 'gwa'],
  ['イェ', 'ye'],
  ['スィ', 'si'],
  ['ズィ', 'zi'],
  ['クォ', 'kwo'],
  ['グォ', 'gwo'],
  ['ヴ', 'vu'],
];

/** Plain hiragana → Hepburn (katakana is the same table, shifted +0x60). */
const KANA: Readonly<Record<string, string>> = {
  あ: 'a',
  い: 'i',
  う: 'u',
  え: 'e',
  お: 'o',
  か: 'ka',
  き: 'ki',
  く: 'ku',
  け: 'ke',
  こ: 'ko',
  さ: 'sa',
  し: 'shi',
  す: 'su',
  せ: 'se',
  そ: 'so',
  た: 'ta',
  ち: 'chi',
  つ: 'tsu',
  て: 'te',
  と: 'to',
  な: 'na',
  に: 'ni',
  ぬ: 'nu',
  ね: 'ne',
  の: 'no',
  は: 'ha',
  ひ: 'hi',
  ふ: 'fu',
  へ: 'he',
  ほ: 'ho',
  ま: 'ma',
  み: 'mi',
  む: 'mu',
  め: 'me',
  も: 'mo',
  や: 'ya',
  ゆ: 'yu',
  よ: 'yo',
  ら: 'ra',
  り: 'ri',
  る: 'ru',
  れ: 're',
  ろ: 'ro',
  わ: 'wa',
  を: 'wo',
  ん: 'n',
  が: 'ga',
  ぎ: 'gi',
  ぐ: 'gu',
  げ: 'ge',
  ご: 'go',
  ざ: 'za',
  じ: 'ji',
  ず: 'zu',
  ぜ: 'ze',
  ぞ: 'zo',
  だ: 'da',
  ぢ: 'ji',
  づ: 'zu',
  で: 'de',
  ど: 'do',
  ば: 'ba',
  び: 'bi',
  ぶ: 'bu',
  べ: 'be',
  ぼ: 'bo',
  ぱ: 'pa',
  ぴ: 'pi',
  ぷ: 'pu',
  ぺ: 'pe',
  ぽ: 'po',
  ぁ: 'a',
  ぃ: 'i',
  ぅ: 'u',
  ぇ: 'e',
  ぉ: 'o',
  ゃ: 'ya',
  ゅ: 'yu',
  ょ: 'yo',
  ゎ: 'wa',
};

/** Digraph bases: base kana + small ゃ/ゅ/ょ → the y-row reading. */
const DIGRAPH: Readonly<Record<string, string>> = {
  き: 'ky',
  し: 'sh',
  ち: 'ch',
  に: 'ny',
  ひ: 'hy',
  み: 'my',
  り: 'ry',
  ぎ: 'gy',
  じ: 'j',
  ぢ: 'j',
  び: 'by',
  ぴ: 'py',
};

/** The vowel a small ゃ/ゅ/ょ contributes to its digraph (`しょ` "sho"). */
const SMALL_VOWEL: Readonly<Record<string, string>> = {
  ゃ: 'a',
  ゅ: 'u',
  ょ: 'o',
};

/** Hiragana view of a kana char (katakana − 0x60); ー/ッ pass through. */
function toHiragana(ch: string): string {
  const code = ch.codePointAt(0) ?? 0;
  if (code >= 0x30a1 && code <= 0x30f6) {
    return String.fromCodePoint(code - 0x60);
  }
  return ch;
}

function isSmallTsu(ch: string): boolean {
  return ch === 'っ' || ch === 'ッ';
}

function isLongMark(ch: string): boolean {
  return ch === 'ー';
}

function isVowel(ch: string): boolean {
  return ch === 'a' || ch === 'e' || ch === 'i' || ch === 'o' || ch === 'u';
}

/**
 * One kana run (no kanji — checked by the caller) → Hepburn romaji.
 *
 * The run is tokenised into morae first: an extended loanword combo, a
 * y-digraph, or a single kana — with the small tsu and the long-vowel mark
 * kept as markers — and then joined, so a small tsu doubles the next
 * consonant (`がっこう` "gakkou", `まっちゃ` "matcha") and a long mark
 * repeats the previous vowel (`パーティー` "paatii").
 */
function kanaToRomaji(run: string): string {
  const chars = [...run];
  // Morae in order; '' marks a small tsu, '\u0001' a long-vowel mark.
  const morae: string[] = [];
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i];
    if (isSmallTsu(ch)) {
      morae.push('');
      i += 1;
      continue;
    }
    if (isLongMark(ch)) {
      morae.push('\u0001');
      i += 1;
      continue;
    }
    // Extended loanword combos match on the katakana form.
    const kata = chars.slice(i, i + 2).join('');
    const extended = EXTENDED.find(([k]) => kata.startsWith(k));
    if (extended) {
      morae.push(extended[1]);
      i += [...extended[0]].length;
      continue;
    }
    const hira = toHiragana(ch);
    const next = chars[i + 1];
    if (next !== undefined) {
      const small = toHiragana(next);
      const base = DIGRAPH[hira];
      const vowel = SMALL_VOWEL[small];
      if (base !== undefined && vowel !== undefined) {
        morae.push(base + vowel);
        i += 2;
        continue;
      }
    }
    morae.push(KANA[hira] ?? ch);
    i += 1;
  }

  let out = '';
  for (let j = 0; j < morae.length; j += 1) {
    const mora = morae[j];
    if (mora === '') {
      // Small tsu: double the next mora's consonant — except `ch`, which
      // takes a `t` (`まっちゃ` "matcha", `いっち` "itchi").
      const next = morae[j + 1];
      if (next !== undefined && next !== '' && next !== '\u0001') {
        out += next.startsWith('ch') ? 't' : next[0];
      }
      continue;
    }
    if (mora === '\u0001') {
      // Long-vowel mark: repeat the last vowel written.
      for (let k = out.length - 1; k >= 0; k -= 1) {
        if (isVowel(out[k])) {
          out += out[k];
          break;
        }
      }
      continue;
    }
    if (mora === 'n') {
      // ん before a vowel or a y-row mora is written `n'` (`しんよう`
      // "shin'you") so it cannot be read as the next syllable's onset.
      const next = morae[j + 1];
      if (next !== undefined && (isVowel(next[0]) || next[0] === 'y')) {
        out += "n'";
        continue;
      }
    }
    out += mora;
  }
  return out;
}

/**
 * A CJK run: kana-only runs romanize; any run holding kanji stays exactly
 * as written — without a dictionary there is no honest reading for it.
 */
function japaneseRun(run: string): string {
  for (const ch of run) {
    if (isKanji(ch)) return run;
  }
  return kanaToRomaji(run);
}

// --- Korean -----------------------------------------------------------------

const INITIAL: readonly string[] = [
  'g', 'kk', 'n', 'd', 'tt', 'r', 'm', 'b', 'pp', 's', 'ss', '', 'j', 'jj', 'ch', 'k', 't', 'p',
  'h',
];
const MEDIAL: readonly string[] = [
  'a', 'ae', 'ya', 'yae', 'eo', 'e', 'yeo', 'ye', 'o', 'wa', 'wae', 'oe', 'yo', 'u', 'wo', 'we',
  'wi', 'yu', 'eu', 'ui', 'i',
];

const F_G = 1;
const F_NH = 6;
const F_D = 7;
const F_LG = 9;
const F_LH = 15;
const F_B = 17;
const F_J = 22;
const F_T = 25;
const F_H = 27;
const I_G = 0;
const I_N = 2;
const I_D = 3;
const I_R = 5;
const I_M = 6;
const I_SILENT = 11;
const I_J = 12;
const I_H = 18;

/** What a final sounds like before a consonant or at the end of a word. */
const CODA: readonly string[] = [
  '', 'k', 'k', 'k', 'n', 'n', 'n', 't', 'l', 'k', 'm', 'l', 'l', 'l', 'p', 'l', 'm', 'p', 'p',
  't', 't', 'ng', 't', 't', 'k', 't', 'p', 't',
];

/** A final carried over onto a following vowel: (what stays, what moves). */
const LIAISON: ReadonlyArray<readonly [string, string]> = [
  ['', ''],
  ['', 'g'],
  ['', 'kk'],
  ['k', 's'],
  ['', 'n'],
  ['n', 'j'],
  ['', 'n'],
  ['', 'd'],
  ['', 'r'],
  ['l', 'g'],
  ['l', 'm'],
  ['l', 'b'],
  ['l', 's'],
  ['l', 't'],
  ['l', 'p'],
  ['', 'r'],
  ['', 'm'],
  ['', 'b'],
  ['p', 's'],
  ['', 's'],
  ['', 'ss'],
  ['ng', ''],
  ['', 'j'],
  ['', 'ch'],
  ['', 'k'],
  ['', 't'],
  ['', 'p'],
  ['', ''],
];

/**
 * The sounds at one syllable boundary: the romanized final of the first
 * syllable and the initial of the second, after liaison, aspiration,
 * nasalisation and the ㄹ rules. Tensing is not written in Revised
 * Romanization, so it is not modelled.
 */
function link(fin: number, ini: number, nextMedial: number): readonly [string, string] {
  if (ini === I_SILENT) {
    // ㄷ/ㅌ before 이 palatalise: 같이 "gachi", 굳이 "guji".
    if (fin === F_D && nextMedial === 20) return ['', 'j'];
    if (fin === F_T && nextMedial === 20) return ['', 'ch'];
    return LIAISON[fin];
  }
  // ㅎ next to ㄱ/ㄷ/ㅈ/ㅂ aspirates it: 이렇게 "ireoke", 막혀 "makyeo".
  if ((fin === F_H || fin === F_NH || fin === F_LH) && (ini === I_G || ini === I_D || ini === I_J)) {
    const rest = fin === F_NH ? 'n' : fin === F_LH ? 'l' : '';
    const aspirated = ini === I_G ? 'k' : ini === I_D ? 't' : 'ch';
    return [rest, aspirated];
  }
  if (fin === F_H && ini === I_N) return ['n', 'n'];
  if ((fin === F_G || fin === F_LG) && ini === I_H) return ['', 'k'];
  if (fin === F_D && ini === I_H) return ['', 't'];
  if (fin === F_B && ini === I_H) return ['', 'p'];
  if (fin === F_J && ini === I_H) return ['', 'ch'];
  const coda = fin === F_LG && ini === I_G ? 'l' : CODA[fin];
  if (coda === 'k' && (ini === I_N || ini === I_M)) return ['ng', INITIAL[ini]];
  if (coda === 't' && (ini === I_N || ini === I_M)) return ['n', INITIAL[ini]];
  if (coda === 'p' && (ini === I_N || ini === I_M)) return ['m', INITIAL[ini]];
  if ((coda === 'n' || coda === 'l') && ini === I_R) return ['l', 'l'];
  if (coda === 'l' && ini === I_N) return ['l', 'l'];
  if ((coda === 'm' || coda === 'ng') && ini === I_R) return [coda, 'n'];
  if (coda === 'k' && ini === I_R) return ['ng', 'n'];
  if (coda === 'p' && ini === I_R) return ['m', 'n'];
  if (coda === 't' && ini === I_R) return ['n', 'n'];
  return [coda, INITIAL[ini]];
}

/**
 * One run of Hangul syllables, which is one word: the source puts spaces
 * between words, and Revised Romanization applies the sound changes inside
 * a word only.
 */
function korean(run: string): string {
  const syl: Array<readonly [number, number, number]> = [...run].map((ch) => {
    const s = (ch.codePointAt(0) ?? 0) - 0xac00;
    return [Math.floor(s / 588), Math.floor((s % 588) / 28), s % 28] as const;
  });
  let out = '';
  let onset = INITIAL[syl[0][0]];
  for (let i = 0; i < syl.length; i += 1) {
    const [, medial, fin] = syl[i];
    out += onset;
    out += MEDIAL[medial];
    const next = syl[i + 1];
    const [coda, nextOnset] = next
      ? link(fin, next[0], next[1])
      : [CODA[fin], ''];
    out += coda;
    onset = nextOnset;
  }
  return out;
}

// --- Full-width punctuation -------------------------------------------------

/** Full-width punctuation → its ASCII self (`、` → `,`). */
function punct(run: string): string {
  let out = '';
  for (const ch of run) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0xff01 && code <= 0xff5e) {
      out += String.fromCodePoint(code - 0xfee0);
    } else if (ch === '、') {
      out += ',';
    } else if (ch === '。') {
      out += '.';
    } else if (ch === '・') {
      out += ' ';
    } else if (ch === '「' || ch === '」' || ch === '『' || ch === '』') {
      out += '"';
    } else if (ch === '〜' || ch === '～') {
      out += '~';
    } else if (ch === '…') {
      out += '...';
    } else if (ch === '　') {
      out += ' ';
    } else {
      out += ch;
    }
  }
  return out;
}

// --- Entry points -----------------------------------------------------------

/** One line, romanized — or the line itself when nothing in it changes. */
export function romanizeLine(line: string, japanese: boolean): string {
  let out = '';
  const chars = [...line];
  let i = 0;
  while (i < chars.length) {
    const cls = classOf(chars[i]);
    const start = i;
    while (i < chars.length && classOf(chars[i]) === cls) i += 1;
    const run = chars.slice(start, i).join('');
    let piece: string;
    if (cls === ScriptClass.Keep) piece = run;
    else if (cls === ScriptClass.Punct) piece = punct(run);
    else if (cls === ScriptClass.Hangul) piece = korean(run);
    else if (japanese) piece = japaneseRun(run);
    else piece = chinese(run);
    // A script change with no space in the source ("Baby愛してる",
    // "你好，世界") still needs one in Latin, or the words run together.
    const joins =
      out.length > 0 &&
      /[A-Za-z0-9,.!?;:]/.test(out[out.length - 1]) &&
      piece.length > 0 &&
      /[A-Za-z0-9]/.test(piece[0]);
    if (joins) out += ' ';
    out += piece;
  }
  return out;
}

/**
 * A whole song's lines, romanized — or `null` per line when the line needs
 * no reading (already Latin, or identical after romanization), so the UI
 * can leave it exactly as it is. Lines already in Latin script get nothing,
 * so an English chorus in a K-pop song is not printed twice. A Japanese
 * line in a mostly Korean song (a J-version verse) is still Japanese.
 */
export function romanizeSongLines(lines: readonly string[]): Array<string | null> {
  const all = lines.join('');
  const songJapanese = isJapaneseSong(all);
  return lines.map((line) => {
    const japanese = songJapanese || [...line].some(isKana);
    const romanized = romanizeLine(line, japanese);
    return romanized === line ? null : romanized;
  });
}
