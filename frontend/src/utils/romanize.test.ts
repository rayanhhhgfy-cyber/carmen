/**
 * Romanized lyrics — the offline engine in `utils/romanize`.
 *
 * Korean + Chinese vectors are Spotless's own (`romanize.rs` tests), ported
 * verbatim. Japanese vectors are kana-only lines — a line holding kanji
 * stays exactly as written (no offline dictionary can read kanji honestly),
 * so the kanji cases assert `null` (unchanged) instead of Spotless's
 * dictionary reading, and the particle cases assert the as-written reading
 * (`は` "ha", not "wa").
 */
import { describe, expect, it } from 'vitest';

import {
  hasRomanizableScript,
  isJapaneseSong,
  romanizeLine,
  romanizeSongLines,
} from './romanize';

describe('korean (Revised Romanization with sound changes)', () => {
  it.each([
    ['좋아해', 'joahae'],
    ['같이', 'gachi'],
    ['있고', 'itgo'],
    ['싶어', 'sipeo'],
    ['않아', 'ana'],
    ['읽다', 'ikda'],
    ['숨이', 'sumi'],
    ['막혀', 'makyeo'],
    ['이렇게', 'ireoke'],
    ['한국말', 'hangungmal'],
    ['몰라', 'molla'],
    ['신라', 'silla'],
    ['입니다', 'imnida'],
    ['있는', 'inneun'],
    ['없어', 'eopseo'],
    ['괜찮아', 'gwaenchana'],
    ['꽃이', 'kkochi'],
    ['밖에', 'bakke'],
    ['앉아', 'anja'],
    ['닭', 'dak'],
    ['사랑해요', 'saranghaeyo'],
    ['웃었지만', 'useotjiman'],
    ['라면', 'ramyeon'],
    ['심리', 'simni'],
  ])('%s → %s', (hangul, want) => {
    expect(romanizeLine(hangul, false)).toBe(want);
  });

  it('keeps the English around the Korean', () => {
    expect(romanizeLine('말해 줘 Say it back', false)).toBe('malhae jwo Say it back');
    expect(romanizeLine('Walk in this 미로', false)).toBe('Walk in this miro');
  });
});

describe('japanese (kana → romaji, Hepburn without macrons)', () => {
  it.each([
    ['パーティー', 'paatii'],
    ['ヴァイオリン', 'vaiorin'],
    ['ゆめならば', 'yumenaraba'],
    ['がっこう', 'gakkou'],
    ['まっちゃ', 'matcha'],
    ['いっしょ', 'issho'],
    ['にっぽん', 'nippon'],
    ['しんよう', "shin'you"],
    ['あしたへ', 'ashitahe'],
  ])('%s → %s', (kana, want) => {
    expect(romanizeLine(kana, true)).toBe(want);
  });

  it('leaves a line holding kanji exactly as written — no dictionary, no guess', () => {
    // Spotless reads these with lindera + IPADIC; this port has no
    // dictionary, so the honest answer is the line itself.
    expect(romanizeSongLines(['恋するフォーチュンクッキー'])).toEqual([null]);
    expect(romanizeSongLines(['君の名は'])).toEqual([null]);
    expect(romanizeSongLines(['明日へ'])).toEqual([null]);
  });

  it('romanizes the kana lines of a Japanese song and leaves the kanji ones', () => {
    expect(romanizeSongLines(['パーティー', '君の名は', 'ヴァイオリン'])).toEqual([
      'paatii',
      null,
      'vaiorin',
    ]);
  });
});

describe('chinese (Hanyu Pinyin with tone marks)', () => {
  it('reads words as words, not characters', () => {
    // Per-character tables read 了解 "le jiě" and 音乐 "yīn lè" — the
    // phrase table is what gets them right.
    expect(romanizeLine('了解音乐', false)).toBe('liǎo jiě yīn yuè');
    expect(romanizeLine('你好，世界', false)).toBe('nǐ hǎo, shì jiè');
    expect(romanizeLine('还记得你说家是唯一的城堡', false)).toBe(
      'hái jì dé nǐ shuō jiā shì wéi yī de chéng bǎo',
    );
  });

  it('keeps the English around the Chinese', () => {
    expect(romanizeLine('你好 Baby', false)).toBe('nǐ hǎo Baby');
  });
});

describe('song-level detection', () => {
  it('the whole song decides Japanese or Chinese', () => {
    expect(isJapaneseSong('東京の空\n東京')).toBe(true);
    expect(isJapaneseSong('还记得你说家是唯一的城堡の')).toBe(false);
    expect(isJapaneseSong('보고 싶다 Baby')).toBe(false);
  });

  it('a Japanese line in a mostly Korean song is still Japanese', () => {
    // Kana anywhere in the line marks it Japanese, even when the song is
    // not — and a Hangul line stays Korean whatever the song is.
    expect(romanizeSongLines(['보고 싶다', 'ゆめならば'])).toEqual([
      'bogo sipda',
      'yumenaraba',
    ]);
  });
});

describe('romanizeSongLines', () => {
  it('skips lines already in Latin — an English chorus is not printed twice', () => {
    expect(romanizeSongLines(['사랑해요', 'Hey', '한국말'])).toEqual([
      'saranghaeyo',
      null,
      'hangungmal',
    ]);
  });

  it('returns all null for an all-Latin song', () => {
    expect(romanizeSongLines(['Hello', 'darkness my old friend'])).toEqual([null, null]);
  });

  it('puts a space at a script seam with none in the source', () => {
    expect(romanizeLine('你好，世界', false)).toBe('nǐ hǎo, shì jiè');
  });
});

describe('hasRomanizableScript', () => {
  it('finds kana, hanzi and hangul, and nothing else', () => {
    expect(hasRomanizableScript('사랑해요')).toBe(true);
    expect(hasRomanizableScript('你好世界')).toBe(true);
    expect(hasRomanizableScript('パーティー')).toBe(true);
    expect(hasRomanizableScript('Hello darkness')).toBe(false);
    expect(hasRomanizableScript('Я тебя люблю')).toBe(false);
    expect(hasRomanizableScript('')).toBe(false);
  });
});
