/**
 * Internet Archive: URLs and response parsing (pure, fixture-tested) —
 * a TypeScript port of Spotless's `crates/core/src/audiobooks/ia.rs`
 * (same queries, same parsing rules, Carmen's own code).
 *
 * Discovery runs on `archive.org/advancedsearch.php` over the
 * `librivoxaudio` collection; a book page runs on
 * `archive.org/metadata/<id>`, whose MP3 derivatives are the chapters
 * in reading order. No key, no account.
 */

import type { Audiobook, AudiobookPage } from './types';
import type { PodcastEpisode } from '../podcasts/types';

const SEARCH = 'https://archive.org/advancedsearch.php';
const FIELDS = ['identifier', 'title', 'creator', 'runtime', 'language', 'subject'];

/** Genre shelves and tiles: (IA subject, label, tile colour). */
export const GENRES: ReadonlyArray<readonly [string, string, string]> = [
  ['mystery', 'Mystery', '#be123c'],
  ['romance', 'Romance', '#15803d'],
  ['adventure', 'Adventure', '#9d2bb0'],
  ['science fiction', 'Science fiction', '#0e6ba8'],
  ['fantasy', 'Fantasy', '#a16207'],
  ['horror', 'Horror', '#3f7d20'],
  ['children', 'Kids', '#b0279f'],
  ['humor', 'Comedy', '#d6246e'],
  ['history', 'History', '#0b7a75'],
  ['biography', 'Biography', '#6a2fd8'],
  ['philosophy', 'Philosophy', '#1f4fa8'],
  ['poetry', 'Poetry', '#c2410c'],
];

/** Browse languages: (IA language value, label). Arabic included — Rayyan reads Arabic. */
export const LANGUAGES: ReadonlyArray<readonly [string, string]> = [
  ['eng', 'English'],
  ['ara', 'العربية'],
  ['fre', 'French'],
  ['ger', 'German'],
  ['spa', 'Spanish'],
  ['ita', 'Italian'],
  ['dut', 'Dutch'],
  ['lat', 'Latin'],
];

export function genreLabel(subject: string): string | null {
  const found = GENRES.find((g) => g[0].toLowerCase() === subject.toLowerCase());
  return found ? found[1] : null;
}

/** Card art: the Archive's item tile (LibriVox uploads the cover as the tile). */
export function tileUrl(id: string): string {
  return `https://archive.org/services/img/${id}`;
}

/** Lucene-safe user text: letters, digits and spaces only (quotes and operators can't break out). */
export function cleanQuery(query: string): string {
  return query
    .split('')
    .map((c) => (/[\p{L}\p{N}']/u.test(c) ? c : ' '))
    .join('')
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
}

function searchUrl(q: string, rows: number, page: number): string {
  const base = `collection:librivoxaudio AND mediatype:audio AND NOT identifier:Librivox* AND (${q})`;
  const fl = FIELDS.map((f) => `&fl%5B%5D=${f}`).join('');
  return (
    `${SEARCH}?q=${encodeURIComponent(base)}${fl}` +
    `&sort%5B%5D=downloads+desc&rows=${rows}&page=${page}&output=json`
  );
}

/** Books whose title or author matches `query`. Null when the query has no searchable text. */
export function queryUrl(query: string, rows: number): string | null {
  const q = cleanQuery(query);
  if (!q) return null;
  return searchUrl(`title:(${q}) OR creator:(${q})`, rows, 1);
}

/**
 * English books, most downloaded first; with a subject for a genre shelf,
 * with a language code for the language filter. `page` from 1.
 */
export function popularUrl(
  subject: string | null,
  rows: number,
  page: number,
  language: string | null = null,
): string {
  const lang = language
    ? `language:(${language})`
    : 'language:(eng OR english)';
  if (subject) {
    return searchUrl(`${lang} AND subject:"${cleanQuery(subject)}"`, rows, page);
  }
  return searchUrl(lang, rows, page);
}

export function metadataUrl(id: string): string {
  return `https://archive.org/metadata/${encodeURIComponent(id)}`;
}

export function librivoxUrl(librivoxId: string): string {
  return `https://librivox.org/api/feed/audiobooks?id=${encodeURIComponent(librivoxId)}&extended=1&format=json`;
}

type Json = Record<string, unknown>;

function asRecord(value: unknown): Json | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Json)
    : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function s(value: Json, key: string): string | null {
  const raw = value[key];
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed ? trimmed : null;
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string' && item.trim()) return item.trim();
    }
    return null;
  }
  if (typeof raw === 'number') return String(raw);
  return null;
}

function list(value: Json, key: string): string[] {
  const raw = value[key];
  if (typeof raw === 'string') {
    return raw
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean);
  }
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === 'string');
  }
  return [];
}

/** `"13:06:44"` / `"18:52"` / `"1132.5"` → seconds. */
export function parseLength(text: string): number | null {
  const t = text.trim();
  if (t.includes(':')) {
    const parts = t.split(':').map((p) => Number(p));
    if (parts.some((p) => !Number.isFinite(p) || p < 0)) return null;
    let total = 0;
    for (const part of parts) total = total * 60 + part;
    return total > 0 ? total : null;
  }
  const num = Number(t);
  return Number.isFinite(num) && num > 0 ? Math.round(num) : null;
}

/** Our genre labels for a book's subjects (in GENRES order, the first three). */
export function genresOf(subjects: string[]): string[] {
  return GENRES.filter((g) =>
    subjects.some((subject) => subject.trim().toLowerCase() === g[0]),
  )
    .map((g) => g[1])
    .slice(0, 3);
}

export function languageName(code: string): string {
  switch (code.toLowerCase()) {
    case 'eng':
    case 'en':
    case 'english':
      return 'English';
    case 'ara':
    case 'ar':
    case 'arabic':
      return 'العربية';
    case 'ger':
    case 'deu':
    case 'de':
    case 'german':
      return 'German';
    case 'fre':
    case 'fra':
    case 'fr':
    case 'french':
      return 'French';
    case 'spa':
    case 'es':
    case 'spanish':
      return 'Spanish';
    case 'ita':
    case 'it':
    case 'italian':
      return 'Italian';
    case 'dut':
    case 'nld':
    case 'nl':
    case 'dutch':
      return 'Dutch';
    case 'lat':
    case 'la':
    case 'latin':
      return 'Latin';
    default:
      return code;
  }
}

/** advancedsearch docs → books (card fields only). */
export function parseSearch(payload: unknown): Audiobook[] {
  const root = asRecord(payload);
  const docs = asArray(asRecord(root?.response)?.docs);
  const books: Audiobook[] = [];
  for (const docRaw of docs) {
    const doc = asRecord(docRaw);
    if (!doc) continue;
    const id = s(doc, 'identifier');
    const title = s(doc, 'title');
    if (!id || !title) continue;
    books.push({
      id,
      title,
      author: s(doc, 'creator') ?? '',
      narrator: null,
      description: null,
      thumbnail: tileUrl(id),
      durationSecs: s(doc, 'runtime') ? parseLength(s(doc, 'runtime')!) : null,
      chapterCount: null,
      language: s(doc, 'language') ? languageName(s(doc, 'language')!) : null,
      genres: genresOf(list(doc, 'subject')),
      librivoxId: null,
      librivoxUrl: null,
      saved: false,
      progress: null,
    });
  }
  return books;
}

/** `"Pride and Prejudice (version 3)"` → `"pride and prejudice"`: one card per book on a shelf. */
export function titleKey(title: string): string {
  let t = title.toLowerCase();
  const versionAt = t.indexOf(' (version');
  if (versionAt >= 0) t = t.slice(0, versionAt);
  t = t.split(', by ')[0]!;
  return t
    .split('')
    .filter((c) => /[\p{L}\p{N}\s]/u.test(c))
    .join('')
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
}

/** Keep the most downloaded recording of each title (the list arrives most downloaded first). */
export function dedupe(books: Audiobook[]): Audiobook[] {
  const seen = new Set<string>();
  return books.filter((book) => {
    const key = `${titleKey(book.title)}|${book.author.toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** LibriVox boilerplate the Archive puts around the summary. */
function stripBoilerplate(text: string): string {
  const drop = (paragraph: string): boolean => {
    const lower = paragraph.toLowerCase();
    return (
      lower.includes('librivox recording of') ||
      lower.includes('for more information on our readers') ||
      lower.includes('for more free audiobooks') ||
      lower.includes('download m4b') ||
      lower.startsWith('http')
    );
  };
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !drop(line))
    .join('\n');
}

/** `<em>Pride and Prejudice</em> is…<br />(Summary from Wikipedia)` → plain text. */
export function plain(html: string): string {
  const withBreaks = html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/div>/gi, '\n')
    .replace(/<\/p>/gi, '\n');
  return withBreaks
    .split('\n')
    .map((line) => line.replace(/<[^>]*>/g, '').trim())
    .join('\n');
}

function formatOf(file: Json): string {
  const format = file.format;
  return typeof format === 'string' ? format : '';
}

/** The chapter files: one MP3 derivative per chapter, in reading order. */
function chapterFiles(files: Json[]): Json[] {
  const pick =
    (['64Kbps MP3', 'VBR MP3', '128Kbps MP3'] as const).find((want) =>
      files.some((f) => formatOf(f) === want),
    ) ?? '64Kbps MP3';
  const out = files.filter((f) => formatOf(f) === pick);
  const trackOf = (file: Json): number | null => {
    const direct = s(file, 'track');
    const raw = direct ?? null;
    const fromOriginal = (() => {
      const original = s(file, 'original');
      if (!original) return null;
      const orig = files.find((o) => s(o, 'name') === original);
      return orig ? s(orig, 'track') : null;
    })();
    const value = raw ?? fromOriginal;
    if (!value) return null;
    const num = Number(value.split('/')[0]!.trim());
    return Number.isFinite(num) ? num : null;
  };
  out.sort((a, b) => {
    const ta = trackOf(a) ?? Number.MAX_SAFE_INTEGER;
    const tb = trackOf(b) ?? Number.MAX_SAFE_INTEGER;
    if (ta !== tb) return ta - tb;
    return (s(a, 'name') ?? '').localeCompare(s(b, 'name') ?? '');
  });
  return out;
}

/** The cover image: the uploaded JPEG (not its thumb), else the item tile. */
function cover(id: string, files: Json[]): string {
  const jpeg = files
    .filter((f) => s(f, 'format') === 'JPEG')
    .map((f) => s(f, 'name'))
    .find((name) => name && !name.startsWith('__'));
  if (jpeg) return `https://archive.org/download/${id}/${encodeURIComponent(jpeg)}`;
  return tileUrl(id);
}

/**
 * `archive.org/metadata/<id>` → the book page (no narrator yet;
 * `applyLibrivox` adds it). Also returns the LibriVox project id
 * (`call_number`) for that lookup. Null when the item has no chapters.
 */
export function parseMetadata(payload: unknown): {
  page: AudiobookPage;
  librivoxId: string | null;
} | null {
  const root = asRecord(payload);
  const meta = asRecord(root?.metadata);
  if (!meta) return null;
  const id = s(meta, 'identifier');
  if (!id) return null;
  const files = asArray(root?.files)
    .map((f) => asRecord(f))
    .filter((f): f is Json => f !== null);
  const thumb = cover(id, files);
  const title = s(meta, 'title') ?? id;
  const showId = `abook:${id}`;
  const chapters: PodcastEpisode[] = [];
  chapterFiles(files).forEach((file, index) => {
    const name = s(file, 'name');
    if (!name) return;
    const url = `https://archive.org/download/${id}/${encodeURIComponent(name)}`;
    chapters.push({
      id: `ABOOK:${encodeURIComponent(url)}`,
      showId,
      showTitle: title,
      title: s(file, 'title') ?? `Chapter ${index + 1}`,
      description: null,
      publishedAt: null,
      durationSecs: s(file, 'length') ? parseLength(s(file, 'length')!) : null,
      enclosureUrl: url,
      isVideo: false,
      thumbnail: thumb,
      guid: null,
      chaptersUrl: null,
      youtubeVideoId: null,
    });
  });
  if (!chapters.length) return null;
  const total = chapters.reduce((sum, c) => sum + (c.durationSecs ?? 0), 0);
  const description = s(meta, 'description')
    ? stripBoilerplate(plain(s(meta, 'description')!))
    : null;
  const runtime = s(meta, 'runtime') ? parseLength(s(meta, 'runtime')!) : null;
  const book: Audiobook = {
    id,
    title,
    author: s(meta, 'creator') ?? '',
    narrator: null,
    description: description && description.length ? description : null,
    thumbnail: thumb,
    durationSecs: runtime ?? (total > 0 ? total : null),
    chapterCount: chapters.length,
    genres: genresOf(list(meta, 'subject')),
    language: s(meta, 'language') ? languageName(s(meta, 'language')!) : null,
    librivoxId: null,
    librivoxUrl: null,
    saved: false,
    progress: null,
  };
  const callNumber = s(meta, 'call_number');
  const librivoxId =
    callNumber && /^[0-9]+$/.test(callNumber) ? callNumber : null;
  return { page: { book, chapters, librivoxUrl: null, resume: null }, librivoxId };
}

/** "Kristen McQuillin" for a solo reading, "A and B" for two, else "Various narrators". */
export function narrator(readers: string[]): string | null {
  const uniq: string[] = [];
  for (const reader of readers) {
    if (!uniq.includes(reader)) uniq.push(reader);
  }
  if (uniq.length === 0) return null;
  if (uniq.length === 1) return uniq[0]!;
  if (uniq.length === 2) return `${uniq[0]} and ${uniq[1]}`;
  return 'Various narrators';
}

/** Reader names drop LibriVox's "(1969-2023)" life dates. */
export function readerName(name: string): string {
  const at = name.indexOf(' (');
  if (at >= 0 && name.endsWith(')')) return name.slice(0, at).trim();
  return name.trim();
}

/** Add LibriVox's narrator, genres and clean summary to a page built from the Archive. */
export function applyLibrivox(page: AudiobookPage, payload: unknown): void {
  const root = asRecord(payload);
  const book = asRecord(asArray(root?.books)[0]);
  if (!book) return;
  const readers: string[] = [];
  for (const section of asArray(book.sections)) {
    const sec = asRecord(section);
    if (!sec) continue;
    for (const reader of asArray(sec.readers)) {
      const rec = asRecord(reader);
      const display = rec ? s(rec, 'display_name') : null;
      if (display) readers.push(readerName(display));
    }
  }
  const name = narrator(readers);
  if (name) page.book.narrator = name;
  const genres = asArray(book.genres)
    .map((g) => {
      const rec = asRecord(g);
      return rec ? s(rec, 'name') : null;
    })
    .filter((g): g is string => !!g)
    .slice(0, 3);
  if (genres.length) page.book.genres = genres;
  const description = s(book, 'description');
  if (description) {
    const clean = plain(description).trim();
    if (clean) page.book.description = clean;
  }
  const url = s(book, 'url_librivox');
  if (url) {
    page.librivoxUrl = url;
    page.book.librivoxUrl = url;
  }
  const id = s(book, 'id');
  if (id) page.book.librivoxId = id;
}
